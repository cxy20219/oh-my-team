import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runMaintenance } from "../src/memory-maintenance.js";
import {
  enqueue,
  ensureProjectWorkspace,
  readEntries,
  readQueue,
  readReviewed,
} from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-p22-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function gatedCtx() {
  let generateCalls = 0;
  let releaseContext: () => void = () => undefined;
  const contextGate = new Promise<void>((resolve) => {
    releaseContext = resolve;
  });
  let markStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let first = true;

  const ctx = {
    session: {
      context: async () => {
        if (first) {
          first = false;
          markStarted();
          await contextGate;
        }
        return [
          { id: "msg_1", type: "user", text: "The API uses v2." },
          { id: "msg_2", type: "assistant", content: [{ type: "text", text: "Noted." }] },
        ];
      },
      get: async () => ({ model: undefined }),
      generate: async () => {
        generateCalls += 1;
        return { text: '{"ops":[{"op":"add","text":"The API uses v2."}]}' };
      },
      prompt: async () => undefined,
    },
  } as unknown as Ctx;

  return {
    ctx,
    started,
    release: () => releaseContext(),
    generateCalls: () => generateCalls,
  };
}

describe("batch C verification: P2-2 maintenance concurrency", () => {
  it("lets only one of two interleaved runs generate and commit a queue item", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    await enqueue(project, scope, "review", 50);
    const owner = { role: "backend", scope };
    const run = gatedCtx();

    const first = runMaintenance(run.ctx, project, owner, "ses_backend");
    const second = runMaintenance(run.ctx, project, owner, "ses_backend");
    await run.started; // first run has claimed the item and is reviewing
    // Give the racing second run time to reach its own claim decision before
    // the first run is allowed to commit.
    await new Promise((resolve) => setTimeout(resolve, 25));
    run.release();
    const results = await Promise.all([first, second]);

    expect(run.generateCalls()).toBe(1);
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect(results.some((result) => result.message.includes("no maintenance due"))).toBe(true);

    const entries = await readEntries(project, scope);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.text).toBe("The API uses v2.");
    expect(await readQueue(project)).toHaveLength(0);
    expect(await readReviewed(project)).toEqual({ backend: "msg_2" });
  });

  it("keeps a single reviewed cursor and revision when a second run loses the race", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const owner = { role: "backend", scope };
    await enqueue(project, scope, "review", 50);
    const run = gatedCtx();

    const first = runMaintenance(run.ctx, project, owner, "ses_backend");
    const second = runMaintenance(run.ctx, project, owner, "ses_backend");
    await run.started;
    await new Promise((resolve) => setTimeout(resolve, 25));
    run.release();
    await Promise.all([first, second]);

    // Exactly one write reached memory: no duplicate entry, one revision.
    expect(await readEntries(project, scope)).toHaveLength(1);
    const revisions = JSON.parse(
      await (await import("node:fs/promises")).readFile(
        join(project, ".oh-my-team", "memory", "meta", "revisions.json"),
        "utf8",
      ),
    ) as Record<string, number>;
    expect(revisions["agent:backend"]).toBe(1);

    // Queue/reviewed metadata is consistent after the interleaving.
    expect(await readQueue(project)).toEqual([]);
    expect((await readReviewed(project)).backend).toBe("msg_2");
  });
});
