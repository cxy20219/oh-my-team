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
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-concurrency-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function gatedCtx() {
  let generateCalls = 0;
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let markStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const ctx = {
    session: {
      context: async () => [
        { id: "msg_1", type: "user", text: "The API uses v2." },
        { id: "msg_2", type: "assistant", content: [{ type: "text", text: "Noted." }] },
      ],
      get: async () => ({ model: undefined }),
      generate: async () => {
        generateCalls += 1;
        markStarted();
        await gate;
        return { text: '{"ops":[{"op":"add","text":"The API uses v2."}]}' };
      },
      prompt: async () => undefined,
    },
  } as unknown as Ctx;
  return {
    ctx,
    started,
    release: () => releaseGate(),
    generateCalls: () => generateCalls,
  };
}

describe("maintenance queue concurrency (P2-2)", () => {
  it("lets only one of two concurrent runs claim and generate the same item", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    await enqueue(project, scope, "review", 50);
    const owner = { role: "backend", scope };
    const run = gatedCtx();

    const first = runMaintenance(run.ctx, project, owner, "ses_backend");
    const second = runMaintenance(run.ctx, project, owner, "ses_backend");
    await run.started;
    // Give the old (unlocked) implementation time to let both runs reach the
    // generator before the gate is released.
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
    expect((await readReviewed(project)).backend).toBe("msg_2");
  });
});
