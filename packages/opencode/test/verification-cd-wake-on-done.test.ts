import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  readTeamState,
  writeTeamState,
  type TeamSession,
} from "@oh-my-team/core";
import { createWakeNotifier, watchEvents } from "../src/index.js";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";
import { WAKE_WINDOW_MS, wakeOnDoneEnabled } from "../src/wake.js";
import { makeGitProject, spawnHarness } from "./verification-support.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-wake-"));
  roots.push(value);
  return value;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error("timed out waiting for condition");
}

function eventBus() {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    push(event: unknown) {
      queue.push(event);
      wake?.();
    },
    subscribe(input: { signal?: AbortSignal }) {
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

interface PromptInput {
  sessionID: string;
  text: string;
  delivery?: string;
  metadata?: Record<string, unknown>;
}

function harness(projectRoot: string, options: Record<string, unknown> = {}) {
  const prompts: PromptInput[] = [];
  const bus = eventBus();
  let promptError: Error | undefined;
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_wake" } },
    options,
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      prompt: async (input: PromptInput) => {
        if (promptError) throw promptError;
        prompts.push(input);
      },
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
  return {
    ctx,
    prompts,
    bus,
    failPrompt(error: Error) {
      promptError = error;
    },
  };
}

async function startWatcher(
  project: string,
  run: ReturnType<typeof harness>,
  windowMs = 30,
): Promise<{ stop: () => Promise<void>; notifier: ReturnType<typeof createWakeNotifier> }> {
  const controller = new AbortController();
  const notifier = createWakeNotifier(run.ctx, project, windowMs);
  const done = watchEvents(run.ctx, project, controller, notifier);
  return {
    notifier,
    async stop() {
      controller.abort();
      await done;
    },
  };
}

function session(
  role: string,
  sessionID: string,
  overrides: Partial<TeamSession> = {},
): TeamSession {
  return {
    role,
    title: role,
    agent: `team-test-${role}`,
    branch: `team/${role}`,
    directory: `/tmp/${role}`,
    sessionID,
    status: "running",
    current: "work",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function stateWith(
  project: string,
  sessions: TeamSession[],
  manager?: string,
): Promise<void> {
  const state = createTeamState(project, "master");
  state.sessions.push(...sessions);
  if (manager) state.managerSessionID = manager;
  await writeTeamState(project, state);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("batch D verification: wake-on-done", () => {
  it("sends one queued wake to the manager for execution.succeeded and dedupes repeats", async () => {
    expect(WAKE_WINDOW_MS).toBe(15_000);
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend")], "ses_chief");
    const run = harness(project);
    const watch = await startWatcher(project, run);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(() => run.prompts.length === 1);
      expect(run.prompts[0]).toMatchObject({
        sessionID: "ses_chief",
        delivery: "steer",
        metadata: { "oh-my-team": { wake: true } },
      });
      expect(run.prompts[0]?.text).toContain("backend");
      expect(run.prompts[0]?.text).toContain("review");
      expect(run.prompts[0]?.text).toContain("team_status");

      const saved = await readTeamState(project);
      const worker = saved.sessions.find((entry) => entry.role === "backend")!;
      expect(worker.status).toBe("review");
      expect(worker.notifiedStatus).toBe("review");
      expect(worker.notifiedAt).toBeTruthy();

      // Repeats of the same state, including idle, must not wake again.
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      run.bus.push({ type: "session.idle", data: { sessionID: "ses_backend" } });
      await sleep(80);
      expect(run.prompts).toHaveLength(1);
    } finally {
      await watch.stop();
    }
  });

  it("merges two workers finishing inside the same window into one prompt", async () => {
    const project = await root();
    await stateWith(
      project,
      [session("backend", "ses_backend"), session("frontend", "ses_frontend")],
      "ses_chief",
    );
    const run = harness(project);
    const watch = await startWatcher(project, run, 300);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_frontend" },
      });
      await waitFor(() => run.prompts.length === 1);
      await sleep(100);

      expect(run.prompts).toHaveLength(1);
      const text = run.prompts[0]?.text ?? "";
      expect(text).toContain("backend");
      expect(text).toContain("frontend");
      expect(text.match(/\[oh-my-team\] Worker update:/g)).toHaveLength(1);
    } finally {
      await watch.stop();
    }
  });

  it("does nothing when wakeOnDone is explicitly false or 0", async () => {
    expect(wakeOnDoneEnabled({})).toBe(true);
    expect(wakeOnDoneEnabled({ wakeOnDone: "true" })).toBe(true);
    expect(wakeOnDoneEnabled({ wakeOnDone: "false" })).toBe(false);
    expect(wakeOnDoneEnabled({ wakeOnDone: "0" })).toBe(false);

    for (const value of ["false", "0"]) {
      const project = await root();
      await stateWith(project, [session("backend", "ses_backend")], "ses_chief");
      const run = harness(project, { wakeOnDone: value });
      const controller = new AbortController();
      const done = watchEvents(run.ctx, project, controller);
      try {
        run.bus.push({
          type: "session.execution.succeeded",
          data: { sessionID: "ses_backend" },
        });
        await waitFor(async () => {
          const saved = await readTeamState(project);
          return saved.sessions[0]?.status === "review";
        });
        await sleep(60);
        expect(run.prompts).toHaveLength(0);
      } finally {
        controller.abort();
        await done;
      }
    }
  });

  it("does not wake without managerSessionID or for the Chief's own session", async () => {
    const noManager = await root();
    await stateWith(noManager, [session("backend", "ses_backend")]);
    const noManagerRun = harness(noManager);
    const noManagerWatch = await startWatcher(noManager, noManagerRun);
    try {
      noManagerRun.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(noManager);
        return saved.sessions[0]?.status === "review";
      });
      await sleep(60);
      expect(noManagerRun.prompts).toHaveLength(0);
    } finally {
      await noManagerWatch.stop();
    }

    const self = await root();
    await stateWith(
      self,
      [session("chief", "ses_chief")],
      "ses_chief",
    );
    const selfRun = harness(self);
    const selfWatch = await startWatcher(self, selfRun);
    try {
      selfRun.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_chief" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(self);
        return saved.sessions[0]?.status === "review";
      });
      await sleep(60);
      expect(selfRun.prompts).toHaveLength(0);
    } finally {
      await selfWatch.stop();
    }
  });

  it("persists the state update when sending the wake prompt throws", async () => {
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend")], "ses_chief");
    const run = harness(project);
    run.failPrompt(new Error("chief unavailable"));
    const watch = await startWatcher(project, run);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return saved.sessions[0]?.status === "review";
      });
      await sleep(80);
      expect(run.prompts).toHaveLength(0);
      const saved = await readTeamState(project);
      expect(saved.sessions[0]?.status).toBe("review");
      expect(saved.sessions[0]?.notifiedStatus).toBe("review");
    } finally {
      await watch.stop();
    }
  });

  it("records the spawning Chief and wakes it when the spawned worker succeeds", async () => {
    const project = await makeGitProject();
    roots.push(project);
    await writeTeamState(project, createTeamState(project, "master"));
    const spawn = spawnHarness(project);
    await registerTools(spawn.ctx);
    const result = await spawn.tools.get("spawn").execute(
      {
        base: "master",
        forwardAttachments: false,
        sessions: [
          {
            role: "backend",
            title: "Backend",
            branch: "team/backend",
            prompt: "do the work",
          },
        ],
      },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(result.metadata.errors).toEqual([]);
    const saved = await readTeamState(project);
    expect(saved.managerSessionID).toBe("ses_chief");
    const worker = saved.sessions.find((entry) => entry.role === "backend")!;
    expect(worker.sessionID).toBeTruthy();

    const run = harness(project);
    const watch = await startWatcher(project, run);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: worker.sessionID },
      });
      await waitFor(() => run.prompts.length === 1);
      expect(run.prompts[0]?.sessionID).toBe("ses_chief");
      expect(run.prompts[0]?.text).toContain("backend");
    } finally {
      await watch.stop();
    }
  });

  it("has no automation/cron dependency in the implementation", async () => {
    const wake = await readFile(join(repo, "packages/opencode/src/wake.ts"), "utf8");
    const index = await readFile(join(repo, "packages/opencode/src/index.ts"), "utf8");
    const manifest = await readFile(join(repo, "packages/opencode/package.json"), "utf8");
    for (const source of [wake, index, manifest]) {
      expect(source).not.toMatch(/\bautomation\b/i);
      expect(source).not.toMatch(/\bcron\b/i);
    }
    // The wake path is event subscription -> notifier -> session.prompt only.
    expect(index).toContain("watchEvents");
    expect(index).toContain("ctx.session.prompt");
  });
});
