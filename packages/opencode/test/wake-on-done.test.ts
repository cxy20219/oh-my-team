import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-wake-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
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

function harness(
  projectRoot: string,
  options: Record<string, unknown> = {},
  info: { outcome?: string; time?: { idle?: number; busy?: number } } = {
    outcome: "succeeded",
    time: { idle: 1 },
  },
) {
  const prompts: Array<{
    sessionID: string;
    text: string;
    delivery?: string;
    metadata?: Record<string, unknown>;
  }> = [];
  const bus = eventBus();
  let promptError: Error | undefined;
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_wake" } },
    options,
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      prompt: async (input: {
        sessionID: string;
        text: string;
        delivery?: string;
        metadata?: Record<string, unknown>;
      }) => {
        if (promptError) throw promptError;
        prompts.push(input);
      },
      get: async () => info,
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

function startWatcher(
  project: string,
  run: ReturnType<typeof harness>,
  windowMs: number,
): () => Promise<void> {
  const controller = new AbortController();
  const notifier = createWakeNotifier(run.ctx, project, windowMs);
  expect(notifier).toBeTruthy();
  const done = watchEvents(run.ctx, project, controller, notifier);
  return async () => {
    controller.abort();
    await done;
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

describe("batch D: wake Chief when workers finish", () => {
  it("sends one short prompt to the manager after execution.succeeded", async () => {
    expect(WAKE_WINDOW_MS).toBe(15_000);
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend")], "ses_chief");
    const run = harness(project);
    const stop = startWatcher(project, run, 10);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(() => run.prompts.length === 1);

      expect(run.prompts[0]?.sessionID).toBe("ses_chief");
      expect(run.prompts[0]?.delivery).toBe("steer");
      expect(run.prompts[0]?.text).toContain("backend");
      expect(run.prompts[0]?.text).toContain("review");
      expect(run.prompts[0]?.text).toContain("team_status");
      expect(run.prompts[0]?.text).not.toContain("| role |");

      const saved = await readTeamState(project);
      expect(saved.sessions[0]?.status).toBe("review");
      expect(saved.sessions[0]?.notifiedStatus).toBe("review");
      expect(saved.sessions[0]?.notifiedAt).toBeTruthy();
    } finally {
      await stop();
    }
  });

  it("does not repeat the notification for repeated succeeded/idle, but wakes after a new run", async () => {
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend")], "ses_chief");
    const run = harness(project);
    const stop = startWatcher(project, run, 10);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(() => run.prompts.length === 1);

      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      run.bus.push({ type: "session.idle", data: { sessionID: "ses_backend" } });
      await sleep(60);
      expect(run.prompts).toHaveLength(1);

      run.bus.push({
        type: "session.execution.started",
        data: { sessionID: "ses_backend" },
      });
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(() => run.prompts.length === 2);
      expect(run.prompts[1]?.text).toContain("backend");
      expect(run.prompts[1]?.text).toContain("review");
    } finally {
      await stop();
    }
  });

  it("reopens review workers on step/text/tool activity and wakes again on the next idle", async () => {
    const project = await root();
    const types = [
      ["backend", "ses_backend", "session.step.started"],
      ["frontend", "ses_frontend", "session.text.started"],
      ["test", "ses_test", "session.tool.input.started"],
      ["review", "ses_review", "session.tool.called"],
    ] as const;
    await stateWith(
      project,
      types.map(([role, sessionID]) =>
        session(role, sessionID, {
          status: "review",
          notifiedStatus: "review",
          notifiedAt: new Date(Date.now() - 10_000).toISOString(),
        }),
      ),
      "ses_chief",
    );
    const run = harness(project);
    const stop = startWatcher(project, run, 10);
    try {
      for (const [, sessionID, type] of types) {
        run.bus.push({ type, data: { sessionID } });
      }
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return saved.sessions.every((entry) => entry.status === "running");
      });
      const saved = await readTeamState(project);
      for (const entry of saved.sessions) {
        expect(entry.status).toBe("running");
        expect(entry.notifiedAt).toBeUndefined();
        expect(entry.notifiedStatus).toBeUndefined();
        expect(entry.lastActivityAt).toBeTruthy();
      }
      await sleep(40);
      expect(run.prompts).toHaveLength(0);

      // The next idle is a real completion, not a repeat of the first wake.
      run.bus.push({ type: "session.idle", data: { sessionID: "ses_backend" } });
      await waitFor(() => run.prompts.length === 1);
      expect(run.prompts[0]?.text).toContain("backend");
      expect(run.prompts[0]?.text).toContain("review");

      // The same completion's succeeded+idle pair must not wake again.
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      run.bus.push({ type: "session.idle", data: { sessionID: "ses_backend" } });
      await sleep(80);
      expect(run.prompts).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  it("wakes for a review worker whose activity is newer than the last notification", async () => {
    const project = await root();
    const notifiedAt = new Date(Date.now() - 10_000).toISOString();
    const lastActivityAt = new Date(Date.now() - 5_000).toISOString();
    await stateWith(
      project,
      [
        session("backend", "ses_backend", {
          status: "review",
          notifiedStatus: "review",
          notifiedAt,
          lastActivityAt,
        }),
        session("frontend", "ses_frontend", {
          status: "review",
          notifiedStatus: "review",
          notifiedAt,
          lastActivityAt,
        }),
      ],
      "ses_chief",
    );
    const run = harness(project);
    const stop = startWatcher(project, run, 300);
    try {
      run.bus.push({ type: "session.execution.succeeded", data: { sessionID: "ses_backend" } });
      run.bus.push({ type: "session.idle", data: { sessionID: "ses_frontend" } });
      await waitFor(() => run.prompts.length === 1);
      expect(run.prompts[0]?.text).toContain("backend");
      expect(run.prompts[0]?.text).toContain("frontend");
    } finally {
      await stop();
    }
  });

  it("lets the completion fallback run for a review worker with newer activity", async () => {
    const previous = process.env.OH_MY_TEAM_COMPLETION_DELAY_MS;
    process.env.OH_MY_TEAM_COMPLETION_DELAY_MS = "0";
    try {
      const project = await root();
      await stateWith(
        project,
        [
          session("backend", "ses_backend", {
            status: "review",
            notifiedStatus: "review",
            notifiedAt: new Date(Date.now() - 10_000).toISOString(),
            lastActivityAt: new Date(Date.now() - 5_000).toISOString(),
          }),
        ],
        "ses_chief",
      );
      const run = harness(project);
      const stop = startWatcher(project, run, 10);
      try {
        run.bus.push({ type: "session.text.ended", data: { sessionID: "ses_backend" } });
        await waitFor(() => run.prompts.length === 1);
        expect(run.prompts[0]?.text).toContain("backend");

        // A second fallback check for the same completion stays deduped.
        run.bus.push({ type: "session.text.ended", data: { sessionID: "ses_backend" } });
        await sleep(80);
        expect(run.prompts).toHaveLength(1);
      } finally {
        await stop();
      }
    } finally {
      if (previous === undefined) delete process.env.OH_MY_TEAM_COMPLETION_DELAY_MS;
      else process.env.OH_MY_TEAM_COMPLETION_DELAY_MS = previous;
    }
  });

  it("does not complete a busy worker with a stale outcome", async () => {
    const previous = process.env.OH_MY_TEAM_COMPLETION_DELAY_MS;
    process.env.OH_MY_TEAM_COMPLETION_DELAY_MS = "0";
    try {
      const project = await root();
      await stateWith(project, [session("backend", "ses_backend")], "ses_chief");
      const run = harness(project, {}, {
        outcome: "succeeded",
        time: { busy: 2, idle: 1 },
      });
      const stop = startWatcher(project, run, 10);
      try {
        run.bus.push({ type: "session.text.ended", data: { sessionID: "ses_backend" } });
        await sleep(80);
        expect(run.prompts).toHaveLength(0);
        const saved = await readTeamState(project);
        expect(saved.sessions[0]?.status).toBe("running");
      } finally {
        await stop();
      }
    } finally {
      if (previous === undefined) delete process.env.OH_MY_TEAM_COMPLETION_DELAY_MS;
      else process.env.OH_MY_TEAM_COMPLETION_DELAY_MS = previous;
    }
  });

  it("does not reopen chief sessions or workers without promptedAt", async () => {
    const project = await root();
    const worker = session("backend", "ses_backend", {
      status: "review",
      notifiedStatus: "review",
      notifiedAt: new Date(Date.now() - 10_000).toISOString(),
    });
    delete worker.promptedAt;
    await stateWith(
      project,
      [
        session("chief", "ses_chief", {
          status: "review",
          notifiedStatus: "review",
          notifiedAt: new Date(Date.now() - 10_000).toISOString(),
        }),
        worker,
      ],
      "ses_chief",
    );
    const run = harness(project);
    const stop = startWatcher(project, run, 10);
    try {
      run.bus.push({ type: "session.step.started", data: { sessionID: "ses_chief" } });
      run.bus.push({ type: "session.step.started", data: { sessionID: "ses_backend" } });
      await sleep(80);
      const saved = await readTeamState(project);
      expect(saved.sessions.find((entry) => entry.role === "chief")?.status).toBe("review");
      expect(saved.sessions.find((entry) => entry.role === "backend")?.status).toBe("review");
      expect(run.prompts).toHaveLength(0);
    } finally {
      await stop();
    }
  });

  it("merges two workers that finish inside the aggregation window", async () => {
    const project = await root();
    await stateWith(
      project,
      [session("backend", "ses_backend"), session("frontend", "ses_frontend")],
      "ses_chief",
    );
    const run = harness(project);
    // Leave enough headroom for the first event's fs/RPC work under a loaded
    // test runner; 25ms occasionally split the batch into two prompts.
    const stop = startWatcher(project, run, 300);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      run.bus.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_frontend" },
      });
      await waitFor(() => run.prompts.length === 1);
      await sleep(400);

      expect(run.prompts).toHaveLength(1);
      expect(run.prompts[0]?.text).toContain("backend");
      expect(run.prompts[0]?.text).toContain("review");
      expect(run.prompts[0]?.text).toContain("frontend");
      expect(run.prompts[0]?.text).toContain("blocked");
      expect(run.prompts[0]?.text).toContain("execution failed");
    } finally {
      await stop();
    }
  });

  it("sends nothing when wakeOnDone is explicitly false or 0", async () => {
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
        await sleep(50);
        expect(run.prompts).toHaveLength(0);
      } finally {
        controller.abort();
        await done;
      }
    }
  });

  it("sends nothing when the state has no managerSessionID", async () => {
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend")]);
    const run = harness(project);
    const stop = startWatcher(project, run, 10);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return saved.sessions[0]?.status === "review";
      });
      await sleep(50);
      expect(run.prompts).toHaveLength(0);
    } finally {
      await stop();
    }
  });

  it("swallows send failures after persisting the state update", async () => {
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend")], "ses_chief");
    const run = harness(project);
    run.failPrompt(new Error("chief is unavailable"));
    const stop = startWatcher(project, run, 10);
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
      const saved = await readTeamState(project);
      expect(saved.sessions[0]?.status).toBe("review");
      expect(saved.sessions[0]?.notifiedStatus).toBe("review");
    } finally {
      await stop();
    }
  });

  it("records the spawning session as managerSessionID", async () => {
    const project = await makeGitProject();
    roots.push(project);
    await writeTeamState(project, createTeamState(project, "master"));
    const run = spawnHarness(project);
    await registerTools(run.ctx);
    const result = await run.tools.get("spawn").execute(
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
  });
});
