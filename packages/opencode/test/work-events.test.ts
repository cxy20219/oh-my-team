import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { watchEvents } from "../src/index.js";
import { createWork, readWorks } from "../src/works-store.js";
import { resetWorkNoticeBuffers } from "../src/notice-queue.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

beforeEach(() => {
  process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
});

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-work-events-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  delete process.env.OH_MY_TEAM_WORK_NOTICE_MS;
  resetWorkNoticeBuffers();
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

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

async function seed(project: string): Promise<void> {
  const state = createTeamState(project, "main");
  state.managerSessionID = "ses_chief";
  // The real state has the Chief only as managerSessionID, not as a row.
  state.sessions.push(
    {
      role: "backend",
      title: "Backend",
      agent: "team-test-backend",
      branch: "team/backend",
      directory: project,
      sessionID: "ses_backend",
      status: "running",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    },
  );
  await writeTeamState(project, state);
}

function harness(project: string, outcome: string = "succeeded") {
  const bus = eventBus();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const ctx = {
    location: { project: { canonical: project, id: "proj_work_events" } },
    options: {},
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push(input);
      },
      get: async () => ({ outcome, time: { idle: Date.now() } }),
      context: async ({ sessionID }: { sessionID: string }) =>
        sessionID === "ses_backend"
          ? [
              {
                type: "assistant",
                text: "worker result",
                time: { completed: Date.now() + 1_000 },
              },
            ]
          : [],
      instructions: {
        entry: {
          put: async () => undefined,
          list: async () => [],
          remove: async () => undefined,
        },
      },
    },
  } as unknown as Ctx;
  return { ctx, bus, prompts };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

describe("work event bridge", () => {
  it("closes a running work once and notifies the caller", async () => {
    const project = await root();
    await seed(project);
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "finish the task",
      background: "context",
      acceptance: "done",
      status: "running",
      sessionID: "ses_backend",
    });
    const run = harness(project);
    const controller = new AbortController();
    const done = watchEvents(run.ctx, project, controller);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(() => run.prompts.length === 1);
      const works = await readWorks(project);
      expect(works.works[0]?.status).toBe("review");
      expect(works.works[0]?.result).toBe("worker result");
      expect(run.prompts[0]?.sessionID).toBe("ses_chief");
      expect(run.prompts[0]?.text).toContain("#W1");

      run.bus.push({ type: "session.idle", data: { sessionID: "ses_backend" } });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(run.prompts).toHaveLength(1);
    } finally {
      controller.abort();
      await done;
    }
  });

  it("pumps the next queued work after the active one finishes", async () => {
    const project = await root();
    await seed(project);
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "first task",
      background: "context",
      acceptance: "done",
      status: "running",
      sessionID: "ses_backend",
    });
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "queued task",
      background: "context",
      acceptance: "done",
      status: "queued",
      sessionID: "ses_backend",
    });
    const run = harness(project);
    const controller = new AbortController();
    const done = watchEvents(run.ctx, project, controller);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(() => run.prompts.length === 2);
      const works = await readWorks(project);
      expect(works.works[0]?.status).toBe("review");
      expect(works.works[1]?.status).toBe("running");
      expect(run.prompts[0]?.sessionID).toBe("ses_chief");
      expect(run.prompts[1]?.sessionID).toBe("ses_backend");
      expect(run.prompts[1]?.text).toContain("#W2");
    } finally {
      controller.abort();
      await done;
    }
  });

  it("fails a running work when execution fails", async () => {
    const project = await root();
    await seed(project);
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "fail the task",
      background: "context",
      acceptance: "done",
      status: "running",
      sessionID: "ses_backend",
    });
    const run = harness(project, "failed");
    const controller = new AbortController();
    const done = watchEvents(run.ctx, project, controller);
    try {
      run.bus.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(() => run.prompts.length === 1);
      const works = await readWorks(project);
      expect(works.works[0]?.status).toBe("failed");
      expect(run.prompts[0]?.text).toContain("failed");
    } finally {
      controller.abort();
      await done;
    }
  });
});
