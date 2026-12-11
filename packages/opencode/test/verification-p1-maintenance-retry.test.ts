import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerMemoryHooks } from "../src/memory-hooks.js";
import {
  MEMORY_MAINTENANCE_MAX_ATTEMPTS,
  MEMORY_MAINTENANCE_MAX_FALLBACK_PROMPTS,
  runMaintenance,
} from "../src/memory-maintenance.js";
import { registerMemoryTools } from "../src/memory-tools.js";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  enqueue,
  readQueue,
  writeQueue,
} from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-maint-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

interface MaintenanceHarness {
  ctx: Ctx;
  hooks: Record<string, Function>;
  tools: Map<string, any>;
  generateCalls: () => number;
  prompts: () => Array<Record<string, unknown>>;
}

function harness(projectRoot: string): MaintenanceHarness {
  const hooks: Record<string, Function> = {};
  const tools = new Map<string, any>();
  let generateCalls = 0;
  const prompts: Array<Record<string, unknown>> = [];
  const messages = [
    { id: "msg_1", type: "user", text: "Remember that the API uses v2." },
    { id: "msg_2", type: "assistant", content: [{ type: "text", text: "Noted." }] },
  ];

  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_verify" } },
    options: {},
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      get: async () => ({
        projectID: "proj_verify",
        location: { directory: projectRoot },
        agent: "agent-backend",
        time: {},
        model: undefined,
      }),
      context: async () => messages,
      generate: async () => {
        generateCalls += 1;
        throw new Error("provider unavailable");
      },
      prompt: async (input: Record<string, unknown>) => {
        prompts.push(input);
      },
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;

  return {
    ctx,
    hooks,
    tools,
    generateCalls: () => generateCalls,
    prompts: () => prompts,
  };
}

describe("P1-3 verification: maintenance retry loop", () => {
  it("keeps backoff across idle, caps prompts, stops at max attempts, and revives via tidy", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "Backend",
      agent: "agent-backend",
      branch: "team/backend",
      directory: project,
      sessionID: "ses_backend",
      status: "running",
      current: "work",
      blocker: "",
      promptedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);

    const run = harness(project);
    await registerMemoryHooks(run.ctx, "chief");
    const idle = run.hooks["experimental.idle"];
    expect(idle).toBeTypeOf("function");

    const owner = { role: "backend", scope: { kind: "agent" as const, role: "backend" } };

    // P1 no longer enqueues review on idle; enqueue explicitly and let the
    // idle maintenance pass handle the failure backoff.
    await enqueue(project, owner.scope, "review", 50);
    await idle({ sessionID: "ses_backend", background: [] });
    expect(run.generateCalls()).toBe(1);
    expect(run.prompts()).toHaveLength(1);
    const afterFirst = (await readQueue(project))[0]!;
    expect(afterFirst.status).toBe("pending");
    expect(afterFirst.attempts).toBe(1);
    const firstBackoff = afterFirst.nextRunAt;
    expect(Date.parse(firstBackoff)).toBeGreaterThan(Date.now());

    // The second idle must not reset nextRunAt or generate again immediately.
    await idle({ sessionID: "ses_backend", background: [] });
    expect(run.generateCalls()).toBe(1);
    expect(run.prompts()).toHaveLength(1);
    const afterSecondIdle = (await readQueue(project))[0]!;
    expect(afterSecondIdle.nextRunAt).toBe(firstBackoff);
    expect(afterSecondIdle.attempts).toBe(1);

    // Drive the item due repeatedly until the failure cap is reached.
    for (let guard = 0; guard < 20; guard += 1) {
      const item = (await readQueue(project))[0];
      if (!item || item.status === "failed") break;
      await writeQueue(project, [{ ...item, nextRunAt: new Date(0).toISOString() }]);
      await runMaintenance(run.ctx, project, owner, "ses_backend");
    }

    const failed = (await readQueue(project))[0]!;
    expect(failed.status).toBe("failed");
    expect(failed.attempts).toBe(MEMORY_MAINTENANCE_MAX_ATTEMPTS);
    expect(run.generateCalls()).toBe(MEMORY_MAINTENANCE_MAX_ATTEMPTS);
    expect(run.prompts().length).toBeLessThanOrEqual(
      MEMORY_MAINTENANCE_MAX_FALLBACK_PROMPTS,
    );

    // A failed item is not revived by more idle churn.
    await idle({ sessionID: "ses_backend", background: [] });
    expect((await readQueue(project))[0]?.status).toBe("failed");
    expect(run.generateCalls()).toBe(MEMORY_MAINTENANCE_MAX_ATTEMPTS);

    // Only an explicit memory_tidy revives the item with a fresh attempt budget.
    await registerMemoryTools(run.ctx, "chief");
    const tidy = run.tools.get("tidy");
    expect(tidy).toBeTruthy();
    await tidy.execute(
      { scope: "own" },
      { sessionID: "ses_backend", agent: "agent-backend" },
    );

    const revived = (await readQueue(project))[0]!;
    expect(revived.status).toBe("pending");
    expect(revived.attempts).toBe(0);
    expect(Date.parse(revived.nextRunAt)).toBeLessThanOrEqual(Date.now());
  });
});
