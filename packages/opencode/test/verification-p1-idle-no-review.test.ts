import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import {
  pendingDailyReviewFor,
  registerMemoryHooks,
  resetIdleHookState,
} from "../src/memory-hooks.js";
import { ensureAgentWorkspace, ensureProjectWorkspace, readQueue } from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-idle-p1-"));
  roots.push(value);
  return value;
}

function harness(projectRoot: string) {
  const hooks: Record<string, Function> = {};
  let generates = 0;
  let contexts = 0;
  const messages = [
    { id: "msg_1", type: "user", text: "Remember that the API uses v2." },
    { id: "msg_2", type: "assistant", content: [{ type: "text", text: "Noted." }] },
  ];
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_test" } },
    options: {},
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      get: async () => ({
        projectID: "proj_test",
        location: { directory: projectRoot },
        agent: "agent-backend",
        time: {},
        model: undefined,
      }),
      context: async () => {
        contexts += 1;
        return messages;
      },
      generate: async () => {
        generates += 1;
        return { text: "{}" };
      },
      prompt: async () => undefined,
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
  return {
    ctx,
    hooks,
    generates: () => generates,
    contexts: () => contexts,
  };
}

afterEach(async () => {
  resetIdleHookState();
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("P1 idle memory review", () => {
  it("marks pending daily work without enqueueing review or calling generate", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
      agent: "agent-backend",
      branch: "team/backend",
      directory: project,
      sessionID: "ses_backend",
      status: "running",
      current: "work",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
    resetIdleHookState();

    const run = harness(project);
    await registerMemoryHooks(run.ctx, "chief");
    const idle = run.hooks["experimental.idle"];
    expect(idle).toBeTypeOf("function");

    await idle({ sessionID: "ses_backend", background: [] });
    expect(run.generates()).toBe(0);
    expect(await readQueue(project)).toEqual([]);
    expect(pendingDailyReviewFor(project, "backend")?.messageID).toBe("msg_2");

    // 60s debounce: the same session does not read context again immediately.
    await idle({ sessionID: "ses_backend", background: [] });
    expect(run.contexts()).toBe(1);
    expect(run.generates()).toBe(0);
  });
});
