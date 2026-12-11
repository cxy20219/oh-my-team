import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Ctx } from "../src/state-sync.js";
import {
  deleteSnapshot,
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  memoryLockCount,
  memoryPaths,
  mutateMemory,
  pruneSnapshots,
  writeSnapshot,
} from "../src/memory-store.js";
import { injectMemory, injectionLockCount } from "../src/memory-hooks.js";
import { logQueueDepth, writeLog } from "../src/logger.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-resources-"));
  roots.push(value);
  return value;
}

function ctxWith(): Ctx {
  return {
    session: {
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("bounded runtime resources (P3-2)", () => {
  it("cleans lock and injection maps after work completes", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    await mutateMemory(
      project,
      { kind: "agent", role: "backend" },
      () => ({ ops: [{ op: "add", text: "fact" }], reason: "remember" }),
      "backend",
    );
    expect(memoryLockCount()).toBe(0);

    const ctx = ctxWith();
    await Promise.all([
      injectMemory(ctx, project, "ses_backend", {
        role: "backend",
        scope: { kind: "agent", role: "backend" },
      }),
      injectMemory(ctx, project, "ses_backend", {
        role: "backend",
        scope: { kind: "agent", role: "backend" },
      }),
    ]);
    expect(injectionLockCount()).toBe(0);
  });

  it("cleans the logger write queue after flushing", async () => {
    const project = await root();
    await writeLog(project, "INFO", "first");
    expect(logQueueDepth()).toBe(0);
    await writeLog(project, "INFO", "second");
    expect(logQueueDepth()).toBe(0);
  });

  it("prunes old snapshots and deletes snapshots on demand", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    for (let index = 0; index < 5; index += 1) {
      await writeSnapshot(project, `ses_${index}`, {
        teamRevision: index,
        nextSeq: index,
        updatedAt: new Date().toISOString(),
      });
    }
    expect((await readdir(memoryPaths(project).snapshots)).length).toBe(5);
    expect(await pruneSnapshots(project, 2)).toBe(3);
    expect((await readdir(memoryPaths(project).snapshots)).length).toBe(2);

    await deleteSnapshot(project, "ses_4");
    expect((await readdir(memoryPaths(project).snapshots)).length).toBeLessThanOrEqual(2);
  });
});
