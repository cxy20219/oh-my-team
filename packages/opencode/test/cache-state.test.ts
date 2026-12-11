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
import { STATE_KEY, type Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-cache-state-"));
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

async function stateWith(project: string, sessions: TeamSession[]): Promise<void> {
  const state = createTeamState(project, "master");
  state.sessions.push(...sessions);
  await writeTeamState(project, state);
}

function harness(projectRoot: string) {
  const injected: Array<{ sessionID: string; key: string; value: string }> = [];
  const bus = eventBus();
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_cache" } },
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

async function start(project: string, run: ReturnType<typeof harness>) {
  const controller = new AbortController();
  const done = watchEvents(run.ctx, project, controller);
  return async () => {
    controller.abort();
    await done;
  };
}

describe("CACHE-STATE event injection", () => {
  it("skips worker execution.started but injects review and blocked once", async () => {
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend", { status: "review" })]);
    const run = harness(project);
    const stop = await start(project, run);
    try {
      run.bus.push({
        type: "session.execution.started",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return saved.sessions[0]?.status === "running";
      });
      expect(run.injected).toHaveLength(0);

      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return saved.sessions[0]?.status === "review" && run.injected.length === 1;
      });
      expect(run.injected).toHaveLength(1);
      expect(run.injected[0]?.sessionID).toBe("ses_backend");
      expect(run.injected[0]?.key).toBe(STATE_KEY);
      expect(run.injected[0]?.value).toContain("| backend | review |");
      expect(run.injected[0]?.value).not.toContain("sessionID");

      run.bus.push({
        type: "session.execution.started",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return saved.sessions[0]?.status === "running";
      });
      expect(run.injected).toHaveLength(1);

      run.bus.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_backend" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return saved.sessions[0]?.status === "blocked" && run.injected.length === 2;
      });
      expect(run.injected).toHaveLength(2);
      expect(run.injected[1]?.value).toContain("| backend | blocked |");
      expect(run.injected[1]?.value).toContain("execution failed");
    } finally {
      await stop();
    }
  });

  it("still injects worker permission and form blocked updates", async () => {
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend")]);
    const run = harness(project);
    const stop = await start(project, run);
    try {
      run.bus.push({ type: "permission.asked", data: { sessionID: "ses_backend" } });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return (
          saved.sessions[0]?.blocker === "permission pending" &&
          run.injected.length === 1
        );
      });
      expect(run.injected).toHaveLength(1);
      expect(run.injected[0]?.value).toContain("blocked");

      run.bus.push({ type: "form.created", data: { sessionID: "ses_backend" } });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return saved.sessions[0]?.blocker === "form pending" && run.injected.length === 2;
      });
      expect(run.injected).toHaveLength(2);
      expect(run.injected[1]?.value).toContain("blocked");
    } finally {
      await stop();
    }
  });

  it("keeps injecting a chief-role session on every status change", async () => {
    const project = await root();
    await stateWith(project, [
      session("chief", "ses_chief", { status: "review", current: "planning" }),
    ]);
    const run = harness(project);
    const stop = await start(project, run);
    try {
      run.bus.push({
        type: "session.execution.started",
        data: { sessionID: "ses_chief" },
      });
      await waitFor(async () => {
        const saved = await readTeamState(project);
        return (
          saved.sessions[0]?.status === "running" &&
          saved.sessions[0]?.role === "chief" &&
          run.injected.length === 1
        );
      });
      expect(run.injected).toHaveLength(1);
      expect(run.injected[0]?.value).toContain("| role | title | sessionID |");
      expect(run.injected[0]?.value).toContain("ses_chief");

      run.bus.push({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_chief" },
      });
      await waitFor(() => run.injected.length === 2);
      expect(run.injected[1]?.value).toContain("| role | title | sessionID |");
    } finally {
      await stop();
    }
  });
});
