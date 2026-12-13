import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  readTeamState,
  roleAgentIDForProject,
  writeTeamState,
} from "@oh-my-team/core";
import plugin, { watcherRefCount } from "../src/index.js";
import { readUsage } from "../src/learning-usage.js";
import { createWork, readWorks } from "../src/works-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-init-"));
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
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const hooks: Record<string, Function> = {};
  const switched: string[] = [];
  const bus = eventBus();
  let brokenToolTransform = false;
  const agents = new Map<string, any>();

  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_test" } },
    options: {},
    command: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          add: (command: any) => commands.set(command.name, command),
        });
      },
    },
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
        projectID: "proj_test",
        location: { directory: projectRoot },
        agent: "chief",
        time: {},
        model: undefined,
      }),
      switchAgent: async ({ agent }: { sessionID: string; agent: string }) => {
        switched.push(agent);
      },
      prompt: async () => undefined,
      create: async () => ({ id: "ses_created" }),
      instructions: { entry: { put: async () => undefined } },
    },
    agent: {
      get: async ({ agentID }: { agentID: string }) => {
        const agent = agents.get(agentID);
        if (!agent) throw new Error("agent not found");
        return { data: agent };
      },
      transform: async (callback: (editor: any) => void) => {
        callback({
          get: (agentID: string) => agents.get(agentID),
          remove: (agentID: string) => agents.delete(agentID),
          update: (agentID: string, update: (agent: any) => void) => {
            const current = agents.get(agentID) ?? {
              name: agentID,
              description: "",
              mode: "primary",
              hidden: false,
              permissions: [],
            };
            const next = { ...current };
            update(next);
            agents.set(agentID, next);
          },
        });
      },
    },
  } as unknown as Ctx;

  return {
    ctx,
    commands,
    tools,
    hooks,
    switched,
    bus,
    breakToolTransform(value: boolean) {
      brokenToolTransform = value;
    },
  };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

describe("plugin init lifecycle", () => {
  it("starts the watcher on /team-init, applies events, and does not subscribe twice (P1-1)", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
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
    const roleDir = join(project, ".oh-my-team", "agents", "backend");
    await mkdir(roleDir, { recursive: true });
    await writeFile(
      join(roleDir, "skills.json"),
      JSON.stringify({
        skills: [
          { id: "skill-a", path: "skills/skill-a/SKILL.md" },
          { id: "skill-b", path: "skills/skill-b/SKILL.md" },
        ],
      }),
    );

    const run = harness(project);
    await plugin.setup(run.ctx);
    expect(run.bus.subscribeCount).toBe(0);

    const command = run.commands.get("team-init");
    expect(command).toBeTruthy();
    await command.execute({ sessionID: "ses_chief" });
    expect(run.bus.subscribeCount).toBe(1);
    const projectInfo = JSON.parse(
      await readFile(join(project, ".oh-my-team", "project.json"), "utf8"),
    ) as { projectID: string; chiefAgent?: string };
    const chiefAgentID = roleAgentIDForProject(projectInfo.projectID, "chief");
    expect(projectInfo.chiefAgent).toBe(chiefAgentID);
    expect(run.switched).toContain(chiefAgentID);

    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "verify watcher",
      background: "event bridge",
      acceptance: "review",
      status: "running",
      sessionID: "ses_worker",
    });
    run.bus.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_worker" },
    });
    await waitFor(async () => {
      const works = await readWorks(project);
      return works.works[0]?.status === "review";
    });
    const success = (await readUsage(project, "backend")).filter(
      (event) => event.event === "success",
    );
    expect(success).toEqual([]);

    // A repeated /team-init (partial init retry or reload) must reuse the
    // existing watcher rather than subscribing a second time.
    await command.execute({ sessionID: "ses_chief" });
    expect(run.bus.subscribeCount).toBe(1);
  });

  it("cleans snapshots when a session is deleted (P3-2)", async () => {
    const project = await root();
    const run = harness(project);
    await plugin.setup(run.ctx);
    const command = run.commands.get("team-init");
    await command.execute({ sessionID: "ses_chief" });

    const snapshot = join(
      project,
      ".oh-my-team",
      "memory",
      "meta",
      "snapshots",
      "ses_worker.json",
    );
    await mkdir(join(project, ".oh-my-team", "memory", "meta", "snapshots"), {
      recursive: true,
    });
    await writeFile(snapshot, "{}", "utf8");
    run.bus.push({ type: "session.deleted", data: { sessionID: "ses_worker" } });
    await waitFor(() => !existsSync(snapshot));
  });

  it("shares one watcher across locations and keeps it alive until the last cleanup (INC-01)", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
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

    const first = harness(project);
    const cleanupFirst = await plugin.setup(first.ctx);
    expect(first.bus.subscribeCount).toBe(0);

    const command = first.commands.get("team-init");
    await command.execute({ sessionID: "ses_chief" });
    expect(first.bus.subscribeCount).toBe(1);
    expect(watcherRefCount(project)).toBe(1);

    const second = harness(project);
    const cleanupSecond = await plugin.setup(second.ctx);
    expect(second.bus.subscribeCount).toBe(0);
    expect(watcherRefCount(project)).toBe(2);

    // Cleaning one location must not stop the shared subscription.
    cleanupFirst();
    expect(watcherRefCount(project)).toBe(1);
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "shared watcher",
      background: "refcount",
      acceptance: "review",
      status: "running",
      sessionID: "ses_worker",
    });
    first.bus.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_worker" },
    });
    await waitFor(async () => {
      const works = await readWorks(project);
      return works.works[0]?.status === "review";
    });

    // The last release stops the watcher; later events must not change state.
    cleanupSecond();
    expect(watcherRefCount(project)).toBe(0);
    first.bus.push({
      type: "session.execution.started",
      data: { sessionID: "ses_worker" },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const works = await readWorks(project);
    expect(works.works[0]?.status).toBe("review");
  });

  it("retries a partially completed initialization instead of returning early (P1-1)", async () => {
    const project = await root();
    const run = harness(project);
    await plugin.setup(run.ctx);
    const command = run.commands.get("team-init");

    run.breakToolTransform(true);
    await expect(command.execute({ sessionID: "ses_chief" })).rejects.toThrow(
      "runtime setup incomplete",
    );
    // project.json exists after the partial failure, and the watcher survived.
    expect(run.bus.subscribeCount).toBe(1);
    expect(run.tools.size).toBe(0);

    run.breakToolTransform(false);
    await command.execute({ sessionID: "ses_chief" });
    expect(run.tools.has("spawn")).toBe(true);
    expect(run.tools.has("remember")).toBe(true);
    expect(run.tools.has("review")).toBe(true);
    expect(run.tools.has("work_delegate")).toBe(true);
    expect(run.tools.has("work_status")).toBe(true);
    for (const removed of ["send", "collect", "mark", "publish", "report", "migrate"]) {
      expect(run.tools.has(removed)).toBe(false);
    }
    // Project-local vault tools are legacy and opt-in only.
    expect(run.tools.has("vault_request")).toBe(false);
    expect(run.tools.has("vault_unlock")).toBe(false);
    expect(run.bus.subscribeCount).toBe(1);
  });

  it("registers legacy vault tools only when OH_MY_TEAM_VAULT=1", async () => {
    const project = await root();
    const run = harness(project);
    const previous = process.env.OH_MY_TEAM_VAULT;
    process.env.OH_MY_TEAM_VAULT = "1";
    try {
      await plugin.setup(run.ctx);
      const command = run.commands.get("team-init");
      await command.execute({ sessionID: "ses_chief" });
      expect(run.tools.has("vault_request")).toBe(true);
      expect(run.tools.has("vault_unlock")).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.OH_MY_TEAM_VAULT;
      else process.env.OH_MY_TEAM_VAULT = previous;
    }
  });
});
