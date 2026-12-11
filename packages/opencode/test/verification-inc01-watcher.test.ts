import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, readTeamState, writeTeamState } from "@oh-my-team/core";
import plugin, { watcherRefCount } from "../src/index.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const cleanups: Array<() => void> = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-inc01-"));
  roots.push(value);
  return value;
}

async function initializedProject(): Promise<string> {
  const project = await root();
  await mkdir(join(project, ".oh-my-team"), { recursive: true });
  await writeFile(
    join(project, ".oh-my-team", "project.json"),
    `${JSON.stringify(
      { version: 1, projectID: "inc01-project", base: "main", roles: {} },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "Backend",
    agent: "team-test-backend",
    branch: "team/backend",
    directory: join(project, ".oh-my-team", "worktrees", "backend"),
    sessionID: "ses_worker",
    status: "running",
    current: "work",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(project, state);
  return project;
}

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
            if (closed) return { value: undefined, done: true };
            if (queue.length > 0) return { value: queue.shift(), done: false };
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
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const hooks: Record<string, Function> = {};
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_verify" } },
    options: {},
    command: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: (command: any) => commands.set(command.name, command) });
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      context: async () => [],
      get: async () => ({
        projectID: "proj_verify",
        location: { directory: projectRoot },
        agent: "build",
        time: {},
        model: undefined,
      }),
      switchAgent: async () => undefined,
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
  return { ctx, bus, commands, tools, hooks };
}

async function setup(projectRoot: string) {
  const run = harness(projectRoot);
  cleanups.push(await plugin.setup(run.ctx));
  return run;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    ),
  );
});

describe("INC-01 verification: shared watcher refcount", () => {
  it("shares one subscription per root and survives partial location cleanup", async () => {
    const project = await initializedProject();

    const first = await setup(project);
    expect(first.bus.subscribeCount).toBe(1);
    expect(watcherRefCount(project)).toBe(1);

    const second = await setup(project);
    const third = await setup(project);
    expect(second.bus.subscribeCount).toBe(0);
    expect(third.bus.subscribeCount).toBe(0);
    expect(watcherRefCount(project)).toBe(3);

    // Cleaning one of the extra locations keeps the first subscription alive.
    cleanups.pop()!(); // third
    cleanups.pop()!(); // second
    expect(watcherRefCount(project)).toBe(1);

    first.bus.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_worker" },
    });
    await waitFor(async () => {
      const saved = await readTeamState(project);
      return saved.sessions[0]?.status === "review";
    });

    // The last release aborts the shared stream; later events are ignored.
    cleanups.pop()!(); // first
    expect(watcherRefCount(project)).toBe(0);
    first.bus.push({
      type: "session.execution.started",
      data: { sessionID: "ses_worker" },
    });
    await sleep(80);
    const saved = await readTeamState(project);
    expect(saved.sessions[0]?.status).toBe("review");
  });

  it("does not leak refs across repeated setup/cleanup cycles", async () => {
    const project = await initializedProject();

    for (let round = 0; round < 3; round += 1) {
      const run = await setup(project);
      expect(watcherRefCount(project)).toBe(1);
      expect(run.bus.subscribeCount).toBe(1);
      cleanups.pop()!();
      expect(watcherRefCount(project)).toBe(0);
    }

    // After a full release a new setup subscribes again (the old entry is gone).
    const last = await setup(project);
    expect(last.bus.subscribeCount).toBe(1);
    expect(watcherRefCount(project)).toBe(1);
  });

  it("keeps an uninitialized location cleanup from stopping a live watcher", async () => {
    const project = await initializedProject();
    const initialized = await setup(project);
    expect(watcherRefCount(project)).toBe(1);

    const uninitializedRoot = await root();
    const uninitialized = await setup(uninitializedRoot);
    cleanups.pop()!();
    expect(watcherRefCount(project)).toBe(1);

    initialized.bus.push({
      type: "session.execution.failed",
      data: { sessionID: "ses_worker" },
    });
    await waitFor(async () => {
      const saved = await readTeamState(project);
      return saved.sessions[0]?.status === "blocked";
    });
  });

  it("keeps a single ref for repeated /team-init commands", async () => {
    const project = await root();
    await mkdir(join(project, ".oh-my-team"), { recursive: true });
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "Backend",
      agent: "team-test-backend",
      branch: "team/backend",
      directory: project,
      sessionID: "ses_worker",
      status: "running",
      current: "work",
      blocker: "",
      promptedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);

    const run = await setup(project);
    expect(run.bus.subscribeCount).toBe(0);
    const command = run.commands.get("team-init");
    await command.execute({ sessionID: "ses_chief" });
    expect(run.bus.subscribeCount).toBe(1);
    expect(watcherRefCount(project)).toBe(1);
    await command.execute({ sessionID: "ses_chief" });
    expect(run.bus.subscribeCount).toBe(1);
    expect(watcherRefCount(project)).toBe(1);
  });
});
