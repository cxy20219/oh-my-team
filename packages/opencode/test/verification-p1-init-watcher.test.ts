import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, readTeamState, writeTeamState } from "@oh-my-team/core";
import { initializeProject } from "../src/index.js";
import type { Ctx } from "../src/state-sync.js";
import { projectFile } from "../src/project-store.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-init-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function eventBus() {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let subscribeCount = 0;
  return {
    get subscribeCount() {
      return subscribeCount;
    },
    push(event: unknown) {
      queue.push(event);
      wake?.();
    },
    subscribe(input: { signal?: AbortSignal }) {
      subscribeCount += 1;
      input.signal?.addEventListener(
        "abort",
        () => {
          closed = true;
          wake?.();
        },
        { once: true },
      );
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          while (true) {
            if (queue.length > 0) return { value: queue.shift(), done: false };
            if (closed) return { value: undefined, done: true };
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = undefined;
          }
        },
      };
    },
  };
}

function harness(projectRoot: string) {
  const bus = eventBus();
  const tools = new Map<string, any>();
  const hooks: Record<string, Function> = {};
  let brokenToolTransform = false;

  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_verify" } },
    options: {},
    tool: {
      transform: async (callback: (editor: any) => void) => {
        if (brokenToolTransform) throw new Error("tool transform unavailable");
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    event: {
      subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input),
    },
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      context: async () => [],
      get: async () => ({
        projectID: "proj_verify",
        location: { directory: projectRoot },
        agent: "chief",
        time: {},
        model: undefined,
      }),
      prompt: async () => undefined,
      create: async () => ({ id: "ses_created" }),
      instructions: { entry: { put: async () => undefined } },
    },
    agent: {
      get: async () => {
        throw new Error("agent not found");
      },
      transform: async (callback: (editor: any) => void) => {
        callback({ update: () => undefined, get: () => undefined, remove: () => undefined });
      },
    },
  } as unknown as Ctx;

  return {
    ctx,
    tools,
    hooks,
    bus,
    breakToolTransform(value: boolean) {
      brokenToolTransform = value;
    },
  };
}

function stateWithBackend(projectRoot: string) {
  const state = createTeamState(projectRoot, "main");
  state.sessions.push({
    role: "backend",
    title: "Backend",
    agent: "agent-backend",
    branch: "team/backend",
    directory: projectRoot,
    sessionID: "ses_backend",
    status: "running",
    current: "work",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  return state;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

describe("P1-1 verification: runtime watcher lifecycle", () => {
  it("starts the watcher on initializeProject, applies events once, and never double-subscribes", async () => {
    const project = await root();
    await writeTeamState(project, stateWithBackend(project));
    const run = harness(project);

    await initializeProject(run.ctx, project, "chief", "ses_chief");
    expect(run.bus.subscribeCount).toBe(1);
    expect(run.tools.has("spawn")).toBe(true);
    expect(run.hooks.context).toBeTypeOf("function");
    expect(run.hooks["experimental.idle"]).toBeTypeOf("function");

    run.bus.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_backend" },
    });
    await waitFor(async () => {
      const saved = await readTeamState(project);
      return saved.sessions.find((entry) => entry.role === "backend")?.status === "review";
    });

    // Re-initializing an existing project must reuse the subscription.
    await initializeProject(run.ctx, project, "chief", "ses_chief");
    expect(run.bus.subscribeCount).toBe(1);
  });

  it("retries a partial assembly after failure and keeps the watcher alive", async () => {
    const project = await root();
    await writeTeamState(project, stateWithBackend(project));
    const run = harness(project);

    run.breakToolTransform(true);
    await expect(initializeProject(run.ctx, project, "chief", "ses_chief")).rejects.toThrow(
      "runtime setup incomplete",
    );
    // The watcher starts before the failing registrations and survives them.
    expect(run.bus.subscribeCount).toBe(1);
    expect(run.tools.size).toBe(0);
    expect(existsSync(projectFile(project))).toBe(true);

    run.breakToolTransform(false);
    await initializeProject(run.ctx, project, "chief", "ses_chief");
    expect(run.tools.has("spawn")).toBe(true);
    expect(run.tools.has("remember")).toBe(true);
    expect(run.bus.subscribeCount).toBe(1);

    // The recovered runtime still processes events.
    run.bus.push({
      type: "session.execution.failed",
      data: { sessionID: "ses_backend" },
    });
    await waitFor(async () => {
      const saved = await readTeamState(project);
      const entry = saved.sessions.find((item) => item.role === "backend");
      return entry?.status === "blocked" && entry.blocker === "execution failed";
    });
  });
});
