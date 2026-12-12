import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { injectMemory, syncMemoryScope } from "../src/memory-hooks.js";
import { ensureAgentWorkspace, ensureProjectWorkspace, mutateMemory } from "../src/memory-store.js";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-hooks-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function ctxWith(entries: Array<{ key: string; value: string }>): Ctx {
  return {
    session: {
      instructions: {
        entry: {
          put: async (input: { key: string; value: string }) => {
            entries.push({ key: input.key, value: input.value });
          },
        },
      },
    },
  } as unknown as Ctx;
}

describe("memory injection", () => {
  it("injects snapshots once, then only appends a delta", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const entries: Array<{ key: string; value: string }> = [];
    const ctx = ctxWith(entries);
    const role = { role: "chief", scope: { kind: "agent" as const, role: "chief" } };
    const system: Array<{ type: "text"; text: string }> = [];
    await injectMemory(ctx, project, "ses_chief", role, system);
    const initial = entries.length;
    expect(initial).toBeGreaterThanOrEqual(2);
    expect(entries[0]?.value).toContain('mode="snapshot"');
    expect(system[0]?.text).toContain("Team Memory");

    await mutateMemory(
      project,
      { kind: "team" },
      () => ({ ops: [{ op: "add", text: "team fact" }], reason: "remember" }),
      "backend",
    );
    await injectMemory(ctx, project, "ses_chief", role);
    expect(entries.length).toBeGreaterThan(initial);
    expect(entries.at(-1)?.value).toContain('mode="delta"');
    expect(entries.at(-1)?.value).toContain("team fact");
    // Earlier entries are never rewritten.
    expect(new Set(entries.map((entry) => entry.key)).size).toBe(entries.length);
  });

  it("injects resident entries only and leaves topics for recall", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await mutateMemory(
      project,
      { kind: "team" },
      () => ({
        ops: [
          { op: "add", text: "resident rule" },
          { op: "add", text: "topic detail", topic: "travel" },
        ],
        reason: "remember",
      }),
      "chief",
    );
    const entries: Array<{ key: string; value: string }> = [];
    const role = { role: "chief", scope: { kind: "agent" as const, role: "chief" } };
    await injectMemory(ctxWith(entries), project, "ses_chief", role);
    const injected = entries.map((entry) => entry.value).join("\n");
    expect(injected).toContain("resident rule");
    expect(injected).not.toContain("topic detail");
  });

  it("mounts team memory on every team session", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    await ensureAgentWorkspace(project, "frontend");
    const state = createTeamState(project, "main");
    state.sessions.push(
      {
        role: "backend",
        title: "后端开发",
        agent: "team-backend",
        sessionID: "ses_backend",
        branch: "team/backend",
        directory: project,
        status: "running",
        current: "",
        blocker: "",
        updatedAt: new Date().toISOString(),
      },
      {
        role: "frontend",
        title: "前端开发",
        agent: "team-frontend",
        sessionID: "ses_frontend",
        branch: "team/frontend",
        directory: project,
        status: "running",
        current: "",
        blocker: "",
        updatedAt: new Date().toISOString(),
      },
    );
    await writeTeamState(project, state);
    const entries: Array<{ key: string; value: string }> = [];
    const ctx = ctxWith(entries);
    await syncMemoryScope(
      ctx,
      project,
      { role: "chief", scope: { kind: "agent", role: "chief" } },
      { kind: "team" },
      "ses_chief",
    );
    expect(entries.filter((entry) => entry.value.includes('scope="team"')).length).toBe(3);
  });
});
