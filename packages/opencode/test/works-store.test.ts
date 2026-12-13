import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORK_LIMITS,
  activeWorkForSession,
  appendWorkNote,
  createWork,
  findWork,
  listQueuedWorks,
  readWorks,
  transitionWork,
  withWorksLock,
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
