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
  it("reviews new conversation and advances the cursor", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await enqueue(project, { kind: "agent", role: "backend" }, "review", 50);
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
    expect((await readReviewed(project)).backend).toBe("msg_2");
  });

  it("reviews Chief conversation into team memory", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await enqueue(project, { kind: "team" }, "review", 45);
    const result = await runMaintenance(
      ctxWith(),
      project,
      { role: "chief", scope: { kind: "agent", role: "chief" } },
      "ses_chief",
    );
    expect(result.changed).toBe(true);
    expect(result.scope).toEqual({ kind: "team" });
    const entries = await readEntries(project, { kind: "team" });
    expect(entries.some((entry) => entry.text.includes("v2"))).toBe(true);
    expect((await readReviewed(project)).team).toBe("msg_2");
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
});
