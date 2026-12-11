import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { injectMemory, injectionLockCount } from "../src/memory-hooks.js";
import { logQueueDepth, writeLog } from "../src/logger.js";
import {
  deleteSnapshot,
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  memoryLockCount,
  memoryPaths,
  mutateMemory,
  writeSnapshot,
} from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-p3-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("line A verification: P3-2 resource cleanup", () => {
  it("releases lock-map entries when a memory write fails", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await expect(
      mutateMemory(
        project,
        { kind: "agent", role: "backend" },
        () => ({ ops: [{ op: "add", text: "x".repeat(2_001) }], reason: "remember" }),
        "backend",
      ),
    ).rejects.toThrow(/memory entry exceeds/);
    expect(memoryLockCount()).toBe(0);
  });

  it("releases the injection lock when session injection fails", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    const ctx = {
      session: {
        instructions: {
          entry: {
            put: async () => {
              throw new Error("session unavailable");
            },
          },
        },
      },
    } as unknown as Ctx;

    await injectMemory(
      ctx,
      project,
      "ses_backend",
      { role: "backend", scope: { kind: "agent", role: "backend" } },
    );
    expect(injectionLockCount()).toBe(0);
  });

  it("releases logger queues after a failed append and recovers afterwards", async () => {
    const project = await root();
    const logPath = join(project, ".oh-my-team", "logs", "oh-my-team.log");
    await mkdir(logPath, { recursive: true });
    await writeLog(project, "INFO", "first");
    expect(logQueueDepth()).toBe(0);

    await rm(logPath, { recursive: true, force: true });
    await writeLog(project, "INFO", "second");
    expect(logQueueDepth()).toBe(0);
    expect((await readdir(join(project, ".oh-my-team", "logs"))).includes("oh-my-team.log")).toBe(
      true,
    );
  });

  it("automatically keeps the snapshot directory bounded and deletes on demand", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    for (let index = 0; index < 205; index += 1) {
      await writeSnapshot(project, `ses_${index}`, {
        teamRevision: index,
        nextSeq: index,
        updatedAt: new Date().toISOString(),
      });
    }
    const snapshots = join(memoryPaths(project).root, "memory", "meta", "snapshots");
    expect((await readdir(snapshots)).filter((file) => file.endsWith(".json"))).toHaveLength(200);

    const remaining = (await readdir(snapshots)).filter((file) => file.endsWith(".json"));
    await deleteSnapshot(project, remaining[0]!.replace(/\.json$/, ""));
    expect((await readdir(snapshots)).filter((file) => file.endsWith(".json"))).toHaveLength(199);
  });
});
