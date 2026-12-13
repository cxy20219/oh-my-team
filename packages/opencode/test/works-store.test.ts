import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORK_ARCHIVE_KEEP_TERMINAL,
  WORK_LIMITS,
  activeWorkForSession,
  appendWorkNote,
  createWork,
  findArchivedWork,
  findWork,
  listQueuedWorks,
  readWorks,
  transitionWork,
  withWorksLock,
  worksArchiveFile,
  worksFile,
} from "../src/works-store.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-works-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function input(overrides: Record<string, unknown> = {}) {
  return {
    fromRole: "chief",
    toRole: "backend",
    goal: "Implement the API",
    background: "The contract is agreed.",
    acceptance: "Tests pass",
    ...overrides,
  } as Parameters<typeof createWork>[1];
}

function lockPath(project: string): string {
  return join(project, ".oh-my-team", "works.lock");
}

function now(): string {
  return new Date().toISOString();
}

describe("works store", () => {
  it("creates refs, dedupes requestId and writes atomically", async () => {
    const project = await root();
    const first = await createWork(project, input({ requestId: "req-1", status: "running" }));
    expect(first.ref).toBe("W1");
    expect(first.status).toBe("running");
    expect(first.startedAt).toBeTruthy();
    const second = await createWork(project, input({ requestId: "req-1" }));
    expect(second.id).toBe(first.id);
    let state = await readWorks(project);
    expect(state.works).toHaveLength(1);

    const third = await createWork(project, input({ toRole: "frontend" }));
    expect(third.ref).toBe("W2");
    state = await readWorks(project);
    expect(state.works.map((work) => work.ref)).toEqual(["W1", "W2"]);
    const files = await readdir(join(project, ".oh-my-team"));
    expect(files.filter((file) => file.includes(".tmp"))).toEqual([]);
    expect(await findWork(project, "#W2")).toMatchObject({ id: third.id });
  });

  it("keeps queued work while the role has one active work, then claims it", async () => {
    const project = await root();
    const running = await createWork(
      project,
      input({ status: "running", sessionID: "ses_backend" }),
    );
    const queued = await createWork(
      project,
      input({ status: "queued", sessionID: "ses_backend" }),
    );
    expect((await activeWorkForSession(project, "ses_backend"))?.id).toBe(running.id);
    expect((await listQueuedWorks(project, "backend")).map((work) => work.id)).toEqual([
      queued.id,
    ]);
    expect(
      await transitionWork(project, queued.ref, { status: "running" }, { expectedStatus: "queued" }),
    ).toBeUndefined();
    await transitionWork(project, running.ref, { status: "review" });
    const started = await transitionWork(
      project,
      queued.ref,
      { status: "running" },
      { expectedStatus: "queued" },
    );
    expect(started?.status).toBe("running");
    expect(
      await transitionWork(project, queued.ref, { status: "running" }, { expectedStatus: "queued" }),
    ).toBeUndefined();
  });

  it("allows only one running work per role under concurrent creation", async () => {
    const project = await root();
    const results = await Promise.allSettled([
      createWork(project, input({ status: "running", goal: "first" })),
      createWork(project, input({ status: "running", goal: "second" })),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const state = await readWorks(project);
    expect(state.works).toHaveLength(1);
    expect(state.works[0]?.status).toBe("running");
  });

  it("lets only one queued claim win for the same role", async () => {
    const project = await root();
    const first = await createWork(project, input({ status: "queued", goal: "first" }));
    const second = await createWork(project, input({ status: "queued", goal: "second" }));
    const claimed = await Promise.all([
      transitionWork(project, first.ref, { status: "running" }, { expectedStatus: "queued" }),
      transitionWork(project, second.ref, { status: "running" }, { expectedStatus: "queued" }),
    ]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    const state = await readWorks(project);
    expect(state.works.filter((work) => work.status === "running")).toHaveLength(1);
  });

  it("enforces status transitions and terminal timestamps", async () => {
    const project = await root();
    const work = await createWork(project, input({ status: "running" }));
    const done = await transitionWork(project, work.id, { status: "done", result: "ok" });
    expect(done?.status).toBe("done");
    expect(done?.endedAt).toBeTruthy();
    await expect(transitionWork(project, work.id, { status: "running" })).rejects.toThrow(
      /invalid work transition/,
    );
    await expect(transitionWork(project, "W404", { status: "done" })).rejects.toThrow(
      /work not found/,
    );
  });

  it("records notes without changing status and keeps only the latest 50", async () => {
    const project = await root();
    const work = await createWork(project, input({ status: "running" }));
    const noted = await appendWorkNote(project, work.ref, {
      fromRole: "chief",
      text: "remember the migration",
      at: new Date().toISOString(),
    });
    expect(noted?.status).toBe("running");
    expect(noted?.notes?.[0]?.text).toBe("remember the migration");

    for (let index = 0; index < 55; index += 1) {
      await appendWorkNote(project, work.ref, {
        fromRole: "chief",
        text: `${index}:${"x".repeat(WORK_LIMITS.note + 10)}`,
        at: new Date().toISOString(),
      });
    }
    const latest = await findWork(project, work.ref);
    expect(latest?.notes).toHaveLength(WORK_LIMITS.notes);
    expect(latest?.notes?.[0]?.text.startsWith("5:")).toBe(true);
    expect(Array.from(latest?.notes?.[0]?.text ?? "")).toHaveLength(WORK_LIMITS.note);
  });

  it("truncates question and answer and rejects an oversized requestId", async () => {
    const project = await root();
    const work = await createWork(project, input({ status: "running" }));
    await transitionWork(project, work.ref, {
      status: "waiting_input",
      question: "q".repeat(WORK_LIMITS.question + 100),
    });
    let saved = await findWork(project, work.ref);
    expect(Array.from(saved?.question ?? "")).toHaveLength(WORK_LIMITS.question);

    await transitionWork(project, work.ref, {
      status: "running",
      answer: "a".repeat(WORK_LIMITS.answer + 100),
    });
    saved = await findWork(project, work.ref);
    expect(Array.from(saved?.answer ?? "")).toHaveLength(WORK_LIMITS.answer);
    expect(saved?.status).toBe("running");

    await expect(
      createWork(project, input({ requestId: "r".repeat(WORK_LIMITS.requestId + 1) })),
    ).rejects.toThrow(new RegExp(`requestId exceeds ${WORK_LIMITS.requestId}`));
  });

  it("quarantines corrupt works.json and keeps reading and writing", async () => {
    const project = await root();
    await mkdir(join(project, ".oh-my-team"), { recursive: true });
    await writeFile(worksFile(project), "{broken json", "utf8");
    const recovered = await readWorks(project);
    expect(recovered.works).toEqual([]);
    const files = await readdir(join(project, ".oh-my-team"));
    const backup = files.find((file) => file.startsWith("works.json.corrupt-"));
    expect(backup).toBeTruthy();
    expect(((await stat(join(project, ".oh-my-team", backup!))).mode & 0o777).toString(8)).toBe(
      "600",
    );
    const created = await createWork(project, input({ status: "running" }));
    expect((await readWorks(project)).works.map((work) => work.id)).toEqual([created.id]);
  });

  it("drops invalid work entries without discarding the valid snapshot", async () => {
    const project = await root();
    const valid = await createWork(project, input({ status: "running" }));
    const state = await readWorks(project);
    const bad = [
      { ...state.works[0], id: "bad id", ref: "W90", status: "running" },
      { ...state.works[0], id: "w-bad-status", ref: "W91", status: "unknown" },
      { ...state.works[0], id: "w-bad-role", ref: "W92", fromRole: 42 },
      { ...state.works[0], id: "w-bad-goal", ref: "W93", goal: null },
    ];
    await writeFile(
      worksFile(project),
      JSON.stringify({ ...state, works: [...state.works, ...bad] }),
      "utf8",
    );
    const loaded = await readWorks(project);
    expect(loaded.works.map((work) => work.id)).toEqual([valid.id]);
  });

  it("archives the oldest terminal works and deletes their attachment dirs", async () => {
    const project = await root();
    await mkdir(join(project, ".oh-my-team"), { recursive: true });
    const statuses = ["done", "failed", "cancelled"] as const;
    const works = Array.from({ length: 205 }, (_, index) => {
      const status = statuses[index % statuses.length];
      const time = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
      return {
        id: `w-${index}`,
        ref: `W${index + 1}`,
        fromRole: "chief",
        toRole: "backend",
        goal: `task ${index}`,
        background: "b",
        acceptance: "a",
        attachments: [],
        status,
        endedAt: time,
        createdAt: time,
        updatedAt: time,
      };
    });
    const active = {
      id: "w-active",
      ref: "W900",
      fromRole: "chief",
      toRole: "frontend",
      goal: "active",
      background: "b",
      acceptance: "a",
      attachments: [],
      status: "running",
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    };
    await writeFile(
      worksFile(project),
      JSON.stringify({ version: 1, nextRef: 901, works: [active, ...works], updatedAt: now() }),
      "utf8",
    );
    for (const index of [0, 1, 2, 3, 4, 5]) {
      const dir = join(project, ".oh-my-team", "works", `w-${index}`, "attachments");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "note.txt"), `file ${index}`, "utf8");
    }

    await createWork(project, input({ toRole: "frontend", status: "queued", goal: "next" }));
    const state = await readWorks(project);
    const terminal = state.works.filter((work) => work.status !== "running" && work.status !== "queued");
    expect(WORK_ARCHIVE_KEEP_TERMINAL).toBe(200);
    expect(terminal).toHaveLength(200);
    expect(state.works.some((work) => work.id === "w-active")).toBe(true);
    expect(state.works.some((work) => work.id === "w-0")).toBe(false);

    const archive = (await readFile(worksArchiveFile(project), "utf8")).trim().split("\n");
    expect(archive).toHaveLength(5);
    expect(JSON.parse(archive[0]!).id).toBe("w-0");
    expect(await findArchivedWork(project, "#W1")).toMatchObject({ id: "w-0" });
    expect(await findArchivedWork(project, "w-4")).toMatchObject({ ref: "W5" });
    expect(await findArchivedWork(project, "W999")).toBeUndefined();
    await expect(stat(join(project, ".oh-my-team", "works", "w-0"))).rejects.toThrow();
    await expect(
      stat(join(project, ".oh-my-team", "works", "w-5", "attachments", "note.txt")),
    ).resolves.toBeTruthy();
  });

  it("honors OH_MY_TEAM_ARCHIVE_KEEP", async () => {
    const project = await root();
    await mkdir(join(project, ".oh-my-team"), { recursive: true });
    const works = Array.from({ length: 5 }, (_, index) => ({
      id: `w-${index}`,
      ref: `W${index + 1}`,
      fromRole: "chief",
      toRole: "backend",
      goal: `task ${index}`,
      background: "b",
      acceptance: "a",
      attachments: [],
      status: "done" as const,
      endedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    }));
    await writeFile(
      worksFile(project),
      JSON.stringify({ version: 1, nextRef: 6, works, updatedAt: now() }),
      "utf8",
    );
    const previous = process.env.OH_MY_TEAM_ARCHIVE_KEEP;
    process.env.OH_MY_TEAM_ARCHIVE_KEEP = "2";
    try {
      await createWork(project, input({ toRole: "frontend", status: "queued" }));
      const state = await readWorks(project);
      expect(state.works.filter((work) => work.status === "done")).toHaveLength(2);
      expect((await readFile(worksArchiveFile(project), "utf8")).trim().split("\n")).toHaveLength(
        3,
      );
    } finally {
      if (previous === undefined) delete process.env.OH_MY_TEAM_ARCHIVE_KEEP;
      else process.env.OH_MY_TEAM_ARCHIVE_KEEP = previous;
    }
  });

  it("does not delete a lock another owner replaced", async () => {
    const project = await root();
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = withWorksLock(project, async () => {
      entered();
      await hold;
    });
    await enteredPromise;
    await writeFile(
      lockPath(project),
      JSON.stringify({ pid: 1, time: Date.now(), token: "someone-else" }),
    );
    release();
    await held;
    expect((await stat(lockPath(project))).isFile()).toBe(true);
  });

  it("atomically takes over a stale lock", async () => {
    const project = await root();
    await mkdir(join(project, ".oh-my-team"), { recursive: true });
    const path = lockPath(project);
    await writeFile(path, JSON.stringify({ pid: 999, time: 0, token: "stale" }));
    const old = new Date(Date.now() - 31_000);
    await utimes(path, old, old);

    let ran = false;
    await withWorksLock(project, async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    await expect(stat(path)).rejects.toThrow();
  });

  it("reads works without waiting for the write lock", async () => {
    const project = await root();
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = withWorksLock(project, async () => {
      entered();
      await hold;
    });
    await enteredPromise;
    const started = Date.now();
    const state = await readWorks(project);
    expect(Date.now() - started).toBeLessThan(500);
    expect(state.works).toEqual([]);
    release();
    await held;
  });

  it("refuses a symlinked .oh-my-team", async () => {
    const project = await root();
    const outside = await root();
    await symlink(outside, join(project, ".oh-my-team"), "dir");
    await expect(readWorks(project)).rejects.toThrow(/symbolic link|escapes/);
    await mkdir(join(project, "safe"), { recursive: true });
    expect(worksFile(project)).toContain(".oh-my-team/works.json");
  });
});
