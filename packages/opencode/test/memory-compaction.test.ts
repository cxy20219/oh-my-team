import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  mutateMemory,
  readSnapshot,
} from "../src/memory-store.js";
import {
  CHIEF_MEMORY_COMPACTION_MAX_CHARS,
  MEMORY_COMPACTION_MAX_CHARS,
  injectMemory,
  legacyMemoryCompactionKeys,
  maybeCompactMemory,
  memoryCompactionKeys,
  syncMemoryScope,
  type TeamRole,
} from "../src/memory-hooks.js";
import { STATE_KEY } from "../src/state-sync.js";
import type { Ctx } from "../src/state-sync.js";
import { createTeamState, writeTeamState } from "@oh-my-team/core";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-compact-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

interface Harness {
  ctx: Ctx;
  values: Map<string, string>;
  puts: string[];
  removes: string[];
}

function ctxWith(options: {
  remove?: "ok" | "throw" | "missing";
  idle?: boolean;
} = {}): Harness {
  const values = new Map<string, string>();
  const puts: string[] = [];
  const removes: string[] = [];
  const entry: Record<string, unknown> = {
    put: async (input: { key: string; value: string }) => {
      puts.push(input.key);
      values.set(input.key, input.value);
    },
    list: async () => [...values.entries()].map(([key, value]) => ({ key, value })),
  };
  if (options.remove !== "missing") {
    entry.remove = async (input: { key: string }) => {
      removes.push(input.key);
      if (options.remove === "throw") throw new Error("remove unavailable");
      values.delete(input.key);
    };
  }
  const ctx = {
    location: { project: { canonical: "/tmp/project" } },
    session: {
      get: async () => ({ time: options.idle === false ? { busy: 1, idle: 0 } : { idle: 1 } }),
      instructions: { entry },
    },
  } as unknown as Ctx;
  return { ctx, values, puts, removes };
}

async function seed(project: string, role: TeamRole): Promise<void> {
  await ensureProjectWorkspace(project, "main");
  await mutateMemory(
    project,
    { kind: "team" },
    () => ({ ops: [{ op: "add", text: "team durable fact" }], reason: "test" }),
    "test",
  );
  await mutateMemory(
    project,
    role.scope,
    () => ({ ops: [{ op: "add", text: "agent durable fact" }], reason: "test" }),
    "test",
  );
}

function addSimpleEntries(harness: Harness, role: TeamRole, teamChars: number, agentChars: number): void {
  harness.values.set(STATE_KEY, "# Team State\n\n| role | status |\n|---|---|\n| worker | running |");
  harness.values.set(`oh-my-team.memory.0000000002.skills.${role.role}.snapshot`, "<skills />");
  harness.values.set(`oh-my-team.memory.0000000005.skills.${role.role}.delta`, "<skills delta />");
  harness.values.set("oh-my-team.memory.0000000003.team.delta", "t".repeat(teamChars));
  harness.values.set("oh-my-team.memory.0000000004.agent.test.delta", "a".repeat(agentChars));
  const legacy = legacyMemoryCompactionKeys(role.role);
  harness.values.set(legacy.team, "<legacy team snapshot />");
  harness.values.set(legacy.agent, "<legacy agent snapshot />");
}

describe("memory instruction compaction", () => {
  it("orders snapshot keys before future delta keys", () => {
    const keys = memoryCompactionKeys("backend");
    expect(keys.team).toBe("oh-my-team.memory.0000000000.team.snapshot");
    expect(keys.agent).toBe("oh-my-team.memory.0000000000.agent.backend.snapshot");
    expect(keys.skills).toBe("oh-my-team.memory.0000000000.skills.backend.snapshot");
    expect(keys.team < "oh-my-team.memory.0000000003.team.delta").toBe(true);
    expect(keys.agent < "oh-my-team.memory.0000000004.agent.test.delta").toBe(true);
    expect(keys.skills < "oh-my-team.memory.0000000005.skills.backend.delta").toBe(true);
    expect(legacyMemoryCompactionKeys("backend").team > keys.team).toBe(true);
  });

  it("compacts team, agent and skills deltas to snapshots and keeps state/recall", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    const h = ctxWith();
    await injectMemory(h.ctx, project, "ses_worker", role);
    addSimpleEntries(h, role, MEMORY_COMPACTION_MAX_CHARS + 100, 500);
    h.values.set(
      "oh-my-team.memory.0000000006.skills.zzz.delta",
      "<other role skills delta />",
    );
    h.values.set(
      "oh-my-team.zz.recall",
      '<oh-my-team-recall trust="data">fixed key</oh-my-team-recall>',
    );
    h.puts.length = 0;

    const result = await maybeCompactMemory(h.ctx, project, "ses_worker", role);
    expect(result.compacted).toBe(true);
    expect(result.mode).toBe("remove");
    expect(result.beforeChars).toBeGreaterThan(MEMORY_COMPACTION_MAX_CHARS);
    expect(h.values.has(STATE_KEY)).toBe(true);
    expect(h.values.has(`oh-my-team.memory.0000000002.skills.${role.role}.snapshot`)).toBe(false);
    expect(h.values.has(`oh-my-team.memory.0000000005.skills.${role.role}.delta`)).toBe(false);
    expect(h.values.get("oh-my-team.zz.recall")).toContain("fixed key");
    const keys = memoryCompactionKeys(role.role);
    expect(h.values.has(keys.team)).toBe(true);
    expect(h.values.has(keys.agent)).toBe(true);
    expect(h.values.has(keys.skills)).toBe(true);
    expect(h.values.get(keys.team)).toContain("team durable fact");
    expect(h.values.get(keys.agent)).toContain("agent durable fact");
    expect(h.values.get(keys.skills)).toContain('mode="snapshot"');
    const legacy = legacyMemoryCompactionKeys(role.role);
    expect(h.values.has(legacy.team)).toBe(false);
    expect(h.values.has(legacy.agent)).toBe(false);
    expect(h.removes).toContain(legacy.team);
    expect(h.removes).toContain(legacy.agent);
    expect(h.removes).toContain(`oh-my-team.memory.0000000005.skills.${role.role}.delta`);
    expect(h.removes).not.toContain(STATE_KEY);
    expect(h.removes).not.toContain(keys.skills);
    const snapshot = await readSnapshot(project, "ses_worker");
    expect(snapshot?.compaction?.mode).toBe("remove");
    expect(snapshot?.compaction?.afterEntries).toBe(3);
    expect((snapshot as { skills?: unknown[] } | undefined)?.skills).toEqual([]);
  });

  it("force rebuilds snapshots below the threshold, including skills", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    await ensureAgentWorkspace(project, "backend");
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      `${JSON.stringify({
        version: 1,
        skills: [{ id: "alpha", title: "Alpha", path: "skills/alpha/SKILL.md" }],
      })}\n`,
      "utf8",
    );
    const h = ctxWith();
    await injectMemory(h.ctx, project, "ses_worker", role);
    h.values.set(`oh-my-team.memory.0000000005.skills.${role.role}.delta`, "<skills delta />");
    h.puts.length = 0;
    h.removes.length = 0;

    const result = await maybeCompactMemory(h.ctx, project, "ses_worker", role, {
      force: true,
    });
    expect(result.compacted).toBe(true);
    expect(result.mode).toBe("remove");
    const keys = memoryCompactionKeys(role.role);
    expect(h.values.has(keys.team)).toBe(true);
    expect(h.values.has(keys.agent)).toBe(true);
    expect(h.values.has(keys.skills)).toBe(true);
    expect(h.values.get(keys.skills)).toContain("alpha: Alpha");
    expect(h.removes).toContain(`oh-my-team.memory.0000000005.skills.${role.role}.delta`);
    const snapshot = await readSnapshot(project, "ses_worker");
    expect((snapshot as { skills?: Array<{ id: string }> }).skills?.[0]?.id).toBe("alpha");
  });

  it("force still respects the busy guard and missing remove capability", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    const busy = ctxWith({ idle: false });
    await injectMemory(busy.ctx, project, "ses_worker", role);
    expect(
      (await maybeCompactMemory(busy.ctx, project, "ses_worker", role, { force: true }))
        .reason,
    ).toBe("session-busy");

    const noRemove = ctxWith({ remove: "missing" });
    await injectMemory(noRemove.ctx, project, "ses_worker", role);
    expect(
      (
        await maybeCompactMemory(noRemove.ctx, project, "ses_worker", role, {
          force: true,
        })
      ).reason,
    ).toBe("instruction-remove-unavailable");
  });

  it("is below threshold for a small session and does not compact twice", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    const h = ctxWith();
    await injectMemory(h.ctx, project, "ses_worker", role);
    addSimpleEntries(h, role, MEMORY_COMPACTION_MAX_CHARS + 100, 500);
    h.puts.length = 0;
    h.removes.length = 0;

    expect((await maybeCompactMemory(h.ctx, project, "ses_worker", role)).compacted).toBe(true);
    const puts = h.puts.length;
    const removes = h.removes.length;
    const again = await maybeCompactMemory(h.ctx, project, "ses_worker", role);
    expect(again.compacted).toBe(false);
    expect(again.reason).toBe("below-threshold");
    expect(h.puts.length).toBe(puts);
    expect(h.removes.length).toBe(removes);
  });

  it("does not compact while the session is running", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    const h = ctxWith({ idle: false });
    await injectMemory(h.ctx, project, "ses_worker", role);
    addSimpleEntries(h, role, MEMORY_COMPACTION_MAX_CHARS + 100, 500);
    h.puts.length = 0;
    const result = await maybeCompactMemory(h.ctx, project, "ses_worker", role);
    expect(result.compacted).toBe(false);
    expect(result.reason).toBe("session-busy");
    expect(h.puts).toHaveLength(0);
  });

  it("falls back to snapshot overwrite when remove throws", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    const h = ctxWith({ remove: "throw" });
    await injectMemory(h.ctx, project, "ses_worker", role);
    addSimpleEntries(h, role, MEMORY_COMPACTION_MAX_CHARS + 100, 500);
    h.puts.length = 0;
    h.removes.length = 0;

    const result = await maybeCompactMemory(h.ctx, project, "ses_worker", role);
    expect(result.compacted).toBe(true);
    expect(result.mode).toBe("overwrite");
    expect(h.removes.length).toBe(1);
    expect(h.values.has(memoryCompactionKeys(role.role).team)).toBe(true);
    const snapshot = await readSnapshot(project, "ses_worker");
    expect(snapshot?.compaction?.mode).toBe("overwrite");
    // Immediate retry is throttled; it must not flood put/remove.
    const puts = h.puts.length;
    const retry = await maybeCompactMemory(h.ctx, project, "ses_worker", role);
    expect(retry.compacted).toBe(false);
    expect(retry.reason).toBe("retry-cooldown");
    expect(h.puts.length).toBe(puts);
  });

  it("skips cleanly when the host has no remove capability", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    const h = ctxWith({ remove: "missing" });
    await injectMemory(h.ctx, project, "ses_worker", role);
    addSimpleEntries(h, role, MEMORY_COMPACTION_MAX_CHARS + 100, 500);
    h.puts.length = 0;
    const result = await maybeCompactMemory(h.ctx, project, "ses_worker", role);
    expect(result.compacted).toBe(false);
    expect(result.reason).toBe("instruction-remove-unavailable");
    expect(h.puts).toHaveLength(0);
    expect(h.values.has(STATE_KEY)).toBe(true);
  });

  it("preserves full memory in the next injection after compaction", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    const h = ctxWith();
    await injectMemory(h.ctx, project, "ses_worker", role);
    addSimpleEntries(h, role, MEMORY_COMPACTION_MAX_CHARS + 100, 500);
    await maybeCompactMemory(h.ctx, project, "ses_worker", role);
    await mutateMemory(
      project,
      { kind: "team" },
      () => ({ ops: [{ op: "add", text: "late durable fact" }], reason: "test" }),
      "test",
    );
    await injectMemory(h.ctx, project, "ses_worker", role);
    const values = [...h.values.values()].join("\n");
    expect(values).toContain("team durable fact");
    expect(values).toContain("agent durable fact");
    expect(values).toContain("late durable fact");
  });

  it("compacts after a memory write through syncMemoryScope", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await seed(project, role);
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "backend",
      agent: "team-test-backend",
      branch: "team/backend",
      directory: "/tmp/backend",
      sessionID: "ses_worker",
      status: "done",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
    const h = ctxWith();
    await injectMemory(h.ctx, project, "ses_worker", role);
    addSimpleEntries(h, role, MEMORY_COMPACTION_MAX_CHARS + 100, 500);
    h.puts.length = 0;
    await syncMemoryScope(h.ctx, project, role, { kind: "agent", role: "backend" }, "ses_worker");
    expect(h.values.has(memoryCompactionKeys(role.role).team)).toBe(true);
    expect(h.values.has(memoryCompactionKeys(role.role).agent)).toBe(true);
  });

  it("uses the higher Chief threshold", async () => {
    const project = await root();
    const role: TeamRole = { role: "chief", scope: { kind: "agent", role: "chief" } };
    await seed(project, role);
    const h = ctxWith();
    await injectMemory(h.ctx, project, "ses_chief", role);
    addSimpleEntries(h, role, MEMORY_COMPACTION_MAX_CHARS + 1_000, 0);
    expect((await maybeCompactMemory(h.ctx, project, "ses_chief", role)).reason).toBe(
      "below-threshold",
    );
    h.values.set(
      "oh-my-team.memory.0000000003.team.delta",
      "t".repeat(CHIEF_MEMORY_COMPACTION_MAX_CHARS + 1_000),
    );
    expect((await maybeCompactMemory(h.ctx, project, "ses_chief", role)).compacted).toBe(true);
  });
});
