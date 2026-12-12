import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MEMORY_MAINTENANCE_MAX_ATTEMPTS,
  MEMORY_MAINTENANCE_MAX_FALLBACK_PROMPTS,
  runMaintenance,
} from "../src/memory-maintenance.js";
import {
  enqueue,
  ensureProjectWorkspace,
  readEntries,
  readQueue,
  writeQueue,
} from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-maint-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function ctxWith(): Ctx {
  return {
    session: {
      context: async () => [
        { id: "msg_1", type: "user", text: "The API uses v2." },
        { id: "msg_2", type: "assistant", content: [{ type: "text", text: "Noted." }] },
      ],
      generate: async () => ({
        text: '{"ops":[{"op":"add","text":"The API uses v2."}]}',
      }),
    },
  } as unknown as Ctx;
}

describe("memory maintenance", () => {
  it("runs tidy maintenance and clears the queue", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await enqueue(project, { kind: "agent", role: "backend" }, "tidy", 50);
    const result = await runMaintenance(
      ctxWith(),
      project,
      { role: "backend", scope: { kind: "agent", role: "backend" } },
      "ses_backend",
    );
    expect(result.changed).toBe(true);
    const entries = await readEntries(project, { kind: "agent", role: "backend" });
    expect(entries.some((entry) => entry.text.includes("v2"))).toBe(true);
    expect(await readQueue(project)).toHaveLength(0);
  });

  it("keeps skill entries and removes one-off state in tidy prompt", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await enqueue(project, { kind: "agent", role: "backend" }, "tidy", 50);
    let prompt = "";
    const ctx = {
      session: {
        context: async () => [],
        generate: async (input: { prompt: string }) => {
          prompt = input.prompt;
          return { text: '{"ops":[]}' };
        },
      },
    } as unknown as Ctx;
    await runMaintenance(
      ctx,
      project,
      { role: "backend", scope: { kind: "agent", role: "backend" } },
      "ses_backend",
    );
    expect(prompt).toContain("Preserve `[skill]` entries");
    expect(prompt).toContain("Do not merge different rules");
    expect(prompt).toContain("Remove one-off task status");
  });

  it("drops legacy review queue items without calling the model", async () => {    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await enqueue(project, { kind: "team" }, "review", 45);
    let generates = 0;
    const ctx = {
      session: {
        context: async () => [],
        generate: async () => {
          generates += 1;
          return { text: "{}" };
        },
      },
    } as unknown as Ctx;
    const result = await runMaintenance(
      ctx,
      project,
      { role: "chief", scope: { kind: "agent", role: "chief" } },
      "ses_chief",
    );
    expect(result.changed).toBe(false);
    expect(generates).toBe(0);
    expect(await readQueue(project)).toHaveLength(0);
    expect(await readEntries(project, { kind: "team" })).toHaveLength(0);
  });

  it("does not remove pinned entries during tidy", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await enqueue(project, { kind: "agent", role: "backend" }, "tidy", 30);
    const ctx = {
      session: {
        context: async () => [],
        generate: async () => ({
          text: '{"ops":[{"op":"remove","id":"pin"},{"op":"add","text":"tidy fact"}]}',
        }),
      },
    } as unknown as Ctx;
    // Seed a pinned entry directly through the public write path.
    const { mutateMemory } = await import("../src/memory-store.js");
    await mutateMemory(
      project,
      { kind: "agent", role: "backend" },
      () => ({ ops: [{ op: "add", text: "pinned rule", pinned: true }], reason: "remember" }),
      "backend",
    );
    const seeded = await readEntries(project, { kind: "agent", role: "backend" });
    const pinned = seeded.find((entry) => entry.pinned)!;
    const original = ctx.session.generate;
    ctx.session.generate = async () => ({
      text: JSON.stringify({ ops: [{ op: "remove", id: pinned.id }] }),
    });
    const result = await runMaintenance(
      ctx,
      project,
      { role: "backend", scope: { kind: "agent", role: "backend" } },
      "ses_backend",
    );
    expect(result.changed).toBe(false);
    expect(await readEntries(project, { kind: "agent", role: "backend" })).toHaveLength(1);
    void original;
  });

  it("moves details into a topic during tidy and keeps the prompt aware of topics", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await enqueue(project, { kind: "agent", role: "backend" }, "tidy", 30);
    const { mutateMemory } = await import("../src/memory-store.js");
    const seeded = await mutateMemory(
      project,
      { kind: "agent", role: "backend" },
      () => ({
        ops: [{ op: "add", text: "The travel booking flow uses cursor pagination." }],
        reason: "remember",
      }),
      "backend",
    );
    const id = seeded.entries[0]!.id;
    let prompt = "";
    const ctx = {
      session: {
        context: async () => [],
        generate: async (input: { prompt: string }) => {
          prompt = input.prompt;
          return {
            text: JSON.stringify({
              ops: [{ op: "update", id, topic: "travel" }],
            }),
          };
        },
      },
    } as unknown as Ctx;
    const result = await runMaintenance(
      ctx,
      project,
      { role: "backend", scope: { kind: "agent", role: "backend" } },
      "ses_backend",
    );
    expect(result.changed).toBe(true);
    expect(prompt).toContain('topic: "name"');
    const entries = await readEntries(project, { kind: "agent", role: "backend" });
    expect(entries[0]?.topic).toBe("travel");
    expect(entries[0]?.text).toContain("cursor pagination");
  });

  it("keeps failure backoff and caps fallback prompts (P1-3)", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const owner = { role: "backend", scope };
    await enqueue(project, scope, "tidy", 50);

    let generateCalls = 0;
    const prompts: unknown[] = [];
    const ctx = {
      session: {
        context: async () => [
          { id: "msg_1", type: "user", text: "The API uses v2." },
          { id: "msg_2", type: "assistant", content: [{ type: "text", text: "Noted." }] },
        ],
        get: async () => ({ model: undefined }),
        generate: async () => {
          generateCalls += 1;
          throw new Error("provider down");
        },
        prompt: async (input: unknown) => {
          prompts.push(input);
        },
      },
    } as unknown as Ctx;

    const first = await runMaintenance(ctx, project, owner, "ses_backend");
    expect(first.changed).toBe(false);
    expect(generateCalls).toBe(1);
    const afterFirst = (await readQueue(project))[0]!;
    expect(afterFirst.status).toBe("pending");
    expect(Date.parse(afterFirst.nextRunAt)).toBeGreaterThan(Date.now());
    const backoffAt = afterFirst.nextRunAt;

    // The idle hook enqueues again on every idle. That must not reset the
    // backoff or trigger a second immediate generation.
    await enqueue(project, scope, "tidy", 50);
    expect((await readQueue(project))[0]?.nextRunAt).toBe(backoffAt);
    await runMaintenance(ctx, project, owner, "ses_backend");
    expect(generateCalls).toBe(1);

    // Force the item due repeatedly to exercise the failure cap.
    while (true) {
      const item = (await readQueue(project))[0];
      if (!item || item.status === "failed") break;
      await writeQueue(project, [
        { ...item, nextRunAt: new Date(0).toISOString() },
      ]);
      await runMaintenance(ctx, project, owner, "ses_backend");
    }
    const failed = (await readQueue(project))[0]!;
    expect(failed.status).toBe("failed");
    expect(failed.attempts).toBeGreaterThanOrEqual(MEMORY_MAINTENANCE_MAX_ATTEMPTS);
    expect(generateCalls).toBe(MEMORY_MAINTENANCE_MAX_ATTEMPTS);
    expect(prompts.length).toBeLessThanOrEqual(
      MEMORY_MAINTENANCE_MAX_FALLBACK_PROMPTS,
    );

    // An explicit tidy revives the stopped item for a user-requested retry.
    const revived = await enqueue(project, scope, "tidy", 30, {
      resetNextRunAt: true,
    });
    expect(revived.status).toBe("pending");
    expect(revived.attempts).toBe(0);
    expect(Date.parse(revived.nextRunAt)).toBeLessThanOrEqual(Date.now());
  });
});
