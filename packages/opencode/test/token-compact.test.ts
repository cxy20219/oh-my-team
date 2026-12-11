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
import { watchEvents } from "../src/index.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-compact-"));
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
    current: "",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function harness(projectRoot: string) {
  const injected: Array<{ sessionID: string; key: string; value: string }> = [];
  const bus = eventBus();
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_compact" } },
    options: {},
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      prompt: async () => undefined,
      instructions: {
        entry: {
          put: async (input: { sessionID: string; key: string; value: string }) => {
            injected.push(input);
          },
        },
      },
    },
  } as unknown as Ctx;
  return { ctx, injected, bus };
}

describe("worker compact state injection", () => {
  it("injects only the worker's own row plus active roles on event updates", async () => {
    const project = await root();
    const state = createTeamState(project, "master");
    state.sessions.push(
      session("backend", "ses_backend", { current: "API work" }),
      session("frontend", "ses_frontend", { status: "review", current: "UI ready" }),
      session("test", "ses_test", { status: "done", current: "old task" }),
    );
    await writeTeamState(project, state);

    const run = harness(project);
    const controller = new AbortController();
    const done = watchEvents(run.ctx, project, controller);
    try {
      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return (
          saved.sessions.find((entry) => entry.role === "backend")?.status === "review" &&
          run.injected.length > 0
        );
      });

      const injected = run.injected.find((entry) => entry.sessionID === "ses_backend");
      expect(injected?.value).toContain("| backend | review | API work |");
      expect(injected?.value).toContain("| frontend | review | UI ready |");
      expect(injected?.value).not.toContain("| test | done |");
      expect(injected?.value).not.toContain("sessionID");
      expect(injected?.value).not.toContain("worktree");
      expect(injected?.value).not.toContain("team-test-backend");
    } finally {
      controller.abort();
      await done;
    }
  });
});
