import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readTeamState,
  roleAgentIDForProject,
  writeTeamState,
  createTeamState,
} from "@oh-my-team/core";
import plugin, { runTeamInit } from "../src/index.js";
import { ensureRoleSessions } from "../src/cross-device.js";
import { ensureProjectWorkspace } from "../src/memory-store.js";
import { projectFile, upsertProjectRole } from "../src/project-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const cleanups: Array<() => void> = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-team-init-p3-"));
  roots.push(value);
  return value;
}

interface FakeSession {
  id: string;
  projectID: string;
  agent?: string;
  parentID?: string;
  location: { directory: string };
  model?: { id: string; providerID: string };
}

function harness(
  projectRoot: string,
  options: { projectID?: string; failRole?: string } = {},
) {
  const projectID = options.projectID ?? "proj_current";
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const agents = new Map<string, any>();
  const hooks: Record<string, Function> = {};
  const sessions = new Map<string, FakeSession>();
  const calls = {
    create: [] as Array<Record<string, any>>,
    switchAgent: [] as Array<{ sessionID: string; agent: string }>,
    entries: [] as Array<{ sessionID: string; key: string; value: string }>,
  };
  const bus = (() => {
    const queue: unknown[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    return {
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
              await new Promise<void>((resolveNext) => {
                wake = resolveNext;
              });
              wake = undefined;
            }
          },
        };
      },
    };
  })();
  sessions.set("ses_chief", {
    id: "ses_chief",
    projectID,
    agent: "build",
    location: { directory: projectRoot },
    model: { id: "deepseek-v4.1-flash", providerID: "opencode-go" },
  });
  let next = 0;

  const ctx = {
    location: { project: { canonical: projectRoot, id: projectID } },
    options: {},
    command: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: (command: any) => commands.set(command.name, command) });
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({ namespace: () => undefined, add: (tool: any) => tools.set(tool.name, tool) });
      },
    },
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      context: async () => [],
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = sessions.get(sessionID);
        if (!info) throw new Error(`session not found: ${sessionID}`);
        return info;
      },
      create: async (input: Record<string, any>) => {
        const role = (input.metadata as { "oh-my-team"?: { role?: string } })?.[
          "oh-my-team"
        ]?.role;
        calls.create.push(input);
        if (options.failRole && role === options.failRole) {
          throw new Error(`cannot create ${role}`);
        }
        const info: FakeSession = {
          id: `ses_created_${++next}`,
          projectID,
          agent: input.agent,
          location: input.location ?? { directory: projectRoot },
          model: input.model,
        };
        sessions.set(info.id, info);
        return info;
      },
      switchAgent: async ({ sessionID, agent }: { sessionID: string; agent: string }) => {
        calls.switchAgent.push({ sessionID, agent });
        const info = sessions.get(sessionID);
        if (!info) throw new Error(`session not found: ${sessionID}`);
        info.agent = agent;
      },
      prompt: async () => undefined,
      generate: async () => ({ text: "{}" }),
      instructions: {
        entry: {
          put: async (entry: { sessionID: string; key: string; value: string }) => {
            calls.entries.push(entry);
          },
        },
      },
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
            const nextValue = { ...current };
            update(nextValue);
            agents.set(agentID, nextValue);
          },
        });
      },
    },
  } as unknown as Ctx;

  return { ctx, commands, tools, hooks, sessions, calls };
}

async function initializedProject(roles: string[]): Promise<{
  project: string;
  projectID: string;
  agents: Record<string, string>;
  chief: string;
}> {
  const project = await root();
  await ensureProjectWorkspace(project, "main");
  for (const role of roles) await upsertProjectRole(project, role, `${role} title`);
  const info = JSON.parse(await readFile(projectFile(project), "utf8")) as {
    projectID: string;
    roles: Record<string, { agent: string }>;
  };
  const agents = Object.fromEntries(roles.map((role) => [role, info.roles[role]!.agent]));
  const chief = roleAgentIDForProject(info.projectID, "chief");
  await writeFile(
    join(project, ".oh-my-team", "memory", "team.md"),
    "# Team Memory\n\n- Portable team fact [id: pteam; source: user; added: 2026-12-11T00:00:00.000Z; pinned: false]\n",
  );
  await mkdir(join(project, ".oh-my-team", "agents", "backend"), { recursive: true });
  await writeFile(
    join(project, ".oh-my-team", "agents", "backend", "memory.md"),
    "# Agent Memory: backend\n\n- Portable backend fact [id: pback; source: user; added: 2026-12-11T00:00:00.000Z; pinned: false]\n",
  );
  const stateFile = join(project, ".oh-my-team", "state.json");
  await rm(stateFile, { force: true });
  return { project, projectID: info.projectID, agents, chief };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("P3 cross-device /team-init", () => {
  it("creates role sessions from project.json before switching Chief and injects portable memory", async () => {
    const { project, projectID, agents, chief } = await initializedProject([
      "backend",
      "frontend",
    ]);
    const run = harness(project, { projectID });
    cleanups.push(await plugin.setup(run.ctx));

    const command = run.commands.get("team-init");
    expect(command).toBeTruthy();
    await command.execute({ sessionID: "ses_chief" });

    expect(run.calls.create).toHaveLength(2);
    for (const input of run.calls.create) {
      expect(input.location?.directory).toBe(resolve(project));
      expect(input.metadata).toMatchObject({
        "oh-my-team": { projectID, role: expect.any(String) },
      });
    }
    const state = await readTeamState(project);
    expect(state.sessions).toHaveLength(2);
    for (const role of ["backend", "frontend"]) {
      const entry = state.sessions.find((item) => item.role === role)!;
      expect(entry.agent).toBe(agents[role]);
      expect(entry.sessionID).toBeTruthy();
    }
    expect(run.calls.switchAgent.at(-1)).toEqual({
      sessionID: "ses_chief",
      agent: chief,
    });

    // Existing memory hooks inject the portable files; no learning-specific copy.
    const backend = state.sessions.find((item) => item.role === "backend")!;
    await run.hooks.context({
      sessionID: backend.sessionID,
      agent: backend.agent,
      messages: [],
      system: [],
    });
    expect(run.calls.entries.some((entry) => entry.key.startsWith("oh-my-team.memory."))).toBe(
      true,
    );
    expect(
      run.calls.entries.some((entry) => entry.value.includes("Portable team fact")),
    ).toBe(true);
    expect(
      run.calls.entries.some((entry) => entry.value.includes("Portable backend fact")),
    ).toBe(true);

    const again = await runTeamInit(run.ctx, project);
    expect(again.roles.created).toBe(0);
    expect(again.roles.reused).toBe(2);
    await command.execute({ sessionID: "ses_chief" });
    expect(run.calls.create).toHaveLength(2);
    expect((await readTeamState(project)).sessions).toHaveLength(2);
  });

  it("initializes an uninitialized project and then creates its role sessions", async () => {
    const project = await root();
    await mkdir(join(project, ".oh-my-team", "agents", "backend"), { recursive: true });
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "prompt.md"),
      "# backend prompt\n",
    );
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "memory.md"),
      "# Agent Memory: backend\n\n- Ported role memory [id: port; source: user; added: 2026-12-11T00:00:00.000Z; pinned: false]\n",
    );
    const run = harness(project);
    cleanups.push(await plugin.setup(run.ctx));

    const command = run.commands.get("team-init");
    await command.execute({ sessionID: "ses_chief" });

    const info = JSON.parse(await readFile(projectFile(project), "utf8")) as {
      projectID: string;
    };
    const chief = roleAgentIDForProject(info.projectID, "chief");
    expect(run.calls.create).toHaveLength(1);
    expect(run.calls.switchAgent.at(-1)).toEqual({
      sessionID: "ses_chief",
      agent: chief,
    });
    const state = await readTeamState(project);
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]?.role).toBe("backend");
  });

  it("does not block other roles when one session create fails", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await upsertProjectRole(project, "backend", "后端开发");
    await upsertProjectRole(project, "frontend", "前端开发");
    const run = harness(project, { failRole: "backend" });

    const result = await ensureRoleSessions(run.ctx, project, {
      agent: "chief",
      chiefAgentID: "chief",
    });

    expect(result.created).toBe(1);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("backend");
    const state = await readTeamState(project);
    expect(state.sessions.map((entry) => entry.role)).toEqual(["frontend"]);
  });

  it("returns created/reused counts from the /team-init flow", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await upsertProjectRole(project, "backend", "后端开发");
    const run = harness(project);
    // No state yet: reuse the existing empty state file but no bindings.
    await writeTeamState(project, createTeamState(project, "main"));

    const first = await runTeamInit(run.ctx, project);
    expect(first.roles.created).toBe(1);
    expect(first.roles.reused).toBe(0);
    const second = await runTeamInit(run.ctx, project);
    expect(second.roles.created).toBe(0);
    expect(second.roles.reused).toBe(1);
  });
});
