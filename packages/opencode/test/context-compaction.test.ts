import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import {
  RECALL_INSTRUCTION_KEY,
  memoryCompactionKeys,
} from "../src/memory-hooks.js";
import {
  ensureProjectWorkspace,
  readSnapshot,
} from "../src/memory-store.js";
import {
  STATE_DELTA_RE,
  STATE_KEY,
  type Ctx,
} from "../src/state-sync.js";
import { watchEvents } from "../src/index.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-context-compaction-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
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

function harness(projectRoot: string, options: { busy?: boolean } = {}) {
  const bus = eventBus();
  const values = new Map<string, string>();
  const storage = (sessionID: string, key: string) => `${sessionID}\u0000${key}`;
  const entry = {
    put: async (input: { sessionID: string; key: string; value: string }) => {
      values.set(storage(input.sessionID, input.key), input.value);
    },
    list: async (input: { sessionID: string }) =>
      [...values.entries()]
        .filter(([key]) => key.startsWith(`${input.sessionID}\u0000`))
        .map(([key, value]) => ({ key: key.slice(input.sessionID.length + 1), value })),
    remove: async (input: { sessionID: string; key: string }) => {
      values.delete(storage(input.sessionID, input.key));
    },
  };
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_compaction" } },
    options: {},
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      get: async () => ({
        agent: "chief",
        time: options.busy ? { busy: Date.now() } : { idle: 1 },
      }),
      instructions: { entry },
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
    bus,
    values,
    get(sessionID: string, key: string) {
      return values.get(storage(sessionID, key));
    },
    keys(sessionID: string) {
      return [...values.keys()]
        .filter((key) => key.startsWith(`${sessionID}\u0000`))
        .map((key) => key.slice(sessionID.length + 1));
    },
  };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

describe("host compaction context rebuild", () => {
  it("rebuilds even when the host still reports the session busy", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const state = createTeamState(project, "main");
    state.managerSessionID = "ses_chief";
    state.sessions.push({
      role: "chief",
      title: "Chief",
      sessionID: "ses_chief",
      branch: "main",
      directory: project,
      status: "running",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);

    const run = harness(project, { busy: true });
    const controller = new AbortController();
    const done = watchEvents(run.ctx, project, controller);
    try {
      run.bus.push({
        type: "session.compaction.ended",
        data: { sessionID: "ses_chief" },
      });
      await waitFor(() => run.keys("ses_chief").includes(memoryCompactionKeys("chief").skills));
      expect(run.keys("ses_chief")).toContain(memoryCompactionKeys("chief").team);
    } finally {
      controller.abort();
      await done;
    }
  });

  it("force-rebuilds memory/skills/state baselines and removes recall", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const state = createTeamState(project, "main");
    state.managerSessionID = "ses_chief";
    await writeTeamState(project, state);

    const run = harness(project);
    run.values.set(
      `ses_chief\u0000${RECALL_INSTRUCTION_KEY}`,
      '<oh-my-team-recall trust="data">stale</oh-my-team-recall>',
    );
    run.values.set(
      `ses_chief\u0000${STATE_KEY}.0000000001.delta`,
      "# Team State (delta)\n\nstale",
    );

    const controller = new AbortController();
    const done = watchEvents(run.ctx, project, controller);
    try {
      run.bus.push({
        type: "session.compaction.ended",
        data: { sessionID: "ses_chief" },
      });
      await waitFor(() => {
        const keys = run.keys("ses_chief");
        return (
          keys.includes(memoryCompactionKeys("chief").skills) &&
          !keys.includes(RECALL_INSTRUCTION_KEY)
        );
      });

      const keys = run.keys("ses_chief");
      expect(keys).toContain(memoryCompactionKeys("chief").team);
      expect(keys).toContain(memoryCompactionKeys("chief").agent);
      expect(keys).toContain(memoryCompactionKeys("chief").skills);
      expect(keys.includes(RECALL_INSTRUCTION_KEY)).toBe(false);
      expect(keys.filter((key) => STATE_DELTA_RE.test(key))).toEqual([]);
      expect(run.get("ses_chief", STATE_KEY)).toContain("# Team State");
      const snapshot = await readSnapshot(project, "ses_chief");
      expect(snapshot?.recallMessageID).toBeUndefined();
      expect((snapshot as { skills?: unknown[] } | undefined)?.skills).toEqual([]);
    } finally {
      controller.abort();
      await done;
    }
  });
});
