import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeWorkForSession,
  appendWorkNote,
  createWork,
  findWork,
  listQueuedWorks,
  readWorks,
  transitionWork,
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

  it("tracks active and queued work", async () => {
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

  it("rejects delegating back to a waiting ancestor", async () => {
    const project = await root();
    const parent = await createWork(
      project,
      input({
        fromRole: "chief",
        toRole: "backend",
        status: "waiting_input",
        sessionID: "ses_backend",
      }),
    );
    await expect(
      createWork(
        project,
        input({
          fromRole: "backend",
          toRole: "backend",
          parentId: parent.id,
          goal: "child",
        }),
      ),
    ).rejects.toThrow(/waiting ancestor/);
    await expect(
      createWork(project, input({ parentId: "missing", goal: "orphan" })),
    ).rejects.toThrow(/parent work not found/);
  });

  it("records notes without changing status", async () => {
    const project = await root();
    const work = await createWork(project, input({ status: "running" }));
    const noted = await appendWorkNote(project, work.ref, {
      fromRole: "chief",
      text: "remember the migration",
      at: new Date().toISOString(),
    });
    expect(noted?.status).toBe("running");
    expect(noted?.notes?.[0]?.text).toBe("remember the migration");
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
