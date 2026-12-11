import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readTeamState,
  updateTeamState,
  writeTeamState,
  type TeamSession,
} from "@oh-my-team/core";
import { ensureRoleSessions } from "../src/cross-device.js";
import { ensureProjectWorkspace } from "../src/memory-store.js";
import { ensureProjectInfo, upsertProjectRole } from "../src/project-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-cross-device-"));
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

interface CreateInput {
  title?: string;
  agent?: string;
  location?: { directory: string };
  model?: { id: string; providerID: string };
  metadata?: Record<string, unknown>;
}

function fakeCtx(
  projectRoot: string,
  projectID = "proj_current",
  options: { onGet?: (sessionID: string) => Promise<void> } = {},
) {
  const sessions = new Map<string, FakeSession>();
  const calls = {
    create: [] as CreateInput[],
    get: [] as string[],
    agentGet: [] as string[],
    switchAgent: [] as Array<{ sessionID: string; agent: string }>,
    prompt: [] as unknown[],
  };
  let next = 0;
  const ctx = {
    location: { project: { canonical: projectRoot, id: projectID } },
    agent: {
      get: async ({ agentID }: { agentID: string }) => {
        calls.agentGet.push(agentID);
        throw new Error("agent not found");
      },
      transform: async (callback: (editor: any) => void) => {
        callback({ update: () => undefined });
      },
    },
    session: {
      create: async (input: CreateInput) => {
        calls.create.push(input);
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
      get: async ({ sessionID }: { sessionID: string }) => {
        calls.get.push(sessionID);
        await options.onGet?.(sessionID);
        const info = sessions.get(sessionID);
        if (!info) throw new Error(`session not found: ${sessionID}`);
        return info;
      },
      switchAgent: async ({ sessionID, agent }: { sessionID: string; agent: string }) => {
        calls.switchAgent.push({ sessionID, agent });
        const info = sessions.get(sessionID);
        if (!info) throw new Error(`session not found: ${sessionID}`);
        info.agent = agent;
      },
      prompt: async (input: unknown) => {
        calls.prompt.push(input);
      },
    },
  } as unknown as Ctx;
  return { ctx, calls, sessions };
}

function session(role: string, sessionID: string, directory: string): TeamSession {
  return {
    role,
    title: role,
    agent: `old-${role}`,
    sessionID,
    branch: "old-branch",
    directory,
    status: "running",
    current: "old work",
    blocker: "",
    updatedAt: new Date().toISOString(),
  };
}

async function projectWithRoles(
  roles: string[],
): Promise<{ project: string; projectID: string; agents: Record<string, string> }> {
  const project = await root();
  await ensureProjectWorkspace(project, "main");
  for (const role of roles) await upsertProjectRole(project, role, `${role} title`);
  const info = await ensureProjectInfo(project);
  const agents = Object.fromEntries(
    roles.map((role) => [role, info.roles[role]!.agent]),
  );
  return { project, projectID: info.projectID, agents };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("cross-device role bootstrap", () => {
  it("creates root sessions for project roles without prompting", async () => {
    const { project, projectID, agents } = await projectWithRoles(["backend", "frontend"]);
    const { ctx, calls } = fakeCtx(project);

    await ensureRoleSessions(ctx, project, { agent: "chief", chiefAgentID: "chief" });

    expect(calls.create).toHaveLength(2);
    expect(calls.prompt).toHaveLength(0);
    for (const input of calls.create) {
      expect(input.location?.directory).toBe(resolve(project));
      expect(input.metadata).toMatchObject({
        "oh-my-team": {
          projectID,
          role: expect.any(String),
          deviceID: expect.any(String),
        },
      });
    }
    const state = await readTeamState(project);
    expect(state.sessions).toHaveLength(2);
    for (const entry of state.sessions) {
      expect(entry.status).toBe("planned");
      expect(entry.branch).toBe("main");
      expect(entry.directory).toBe(resolve(project));
      expect(entry.agent).toBe(agents[entry.role]);
      expect(entry.sessionID).toBeTruthy();
    }
  });

  it("reuses a valid root or worktree session and switches a stale agent", async () => {
    const { project, agents } = await projectWithRoles(["backend", "frontend"]);
    const { ctx, calls, sessions } = fakeCtx(project);
    await ensureRoleSessions(ctx, project, "chief");
    expect(calls.create).toHaveLength(2);
    calls.create.length = 0;

    const first = await readTeamState(project);
    const backend = first.sessions.find((entry) => entry.role === "backend")!;
    const frontend = first.sessions.find((entry) => entry.role === "frontend")!;
    const worktree = resolve(project, ".oh-my-team", "worktrees", "backend");
    backend.directory = worktree;
    sessions.get(backend.sessionID!)!.location = { directory: worktree };
    await writeTeamState(project, first);

    await ensureRoleSessions(ctx, project, "chief");
    expect(calls.create).toHaveLength(0);
    const reused = await readTeamState(project);
    expect(reused.sessions.find((entry) => entry.role === "backend")?.directory).toBe(worktree);
    expect(reused.sessions.find((entry) => entry.role === "frontend")?.directory).toBe(
      resolve(project),
    );

    sessions.get(frontend.sessionID!)!.agent = "old-agent";
    await ensureRoleSessions(ctx, project, "chief");
    expect(calls.switchAgent).toContainEqual({
      sessionID: frontend.sessionID,
      agent: agents.frontend,
    });
    expect(calls.create).toHaveLength(0);
  });

  it("replaces missing and foreign sessions with fresh root sessions", async () => {
    const { project, projectID, agents } = await projectWithRoles(["backend", "frontend"]);
    const state = await readTeamState(project);
    state.sessions.push(
      session("backend", "ses_missing", "/old/device/project"),
      session("frontend", "ses_foreign", resolve(project)),
    );
    await writeTeamState(project, state);

    const { ctx, calls, sessions } = fakeCtx(project);
    sessions.set("ses_foreign", {
      id: "ses_foreign",
      projectID: "proj_other",
      agent: "old-agent",
      location: { directory: resolve(project) },
    });

    await ensureRoleSessions(ctx, project);

    expect(calls.create).toHaveLength(2);
    expect(calls.get).toEqual(expect.arrayContaining(["ses_missing", "ses_foreign"]));
    const saved = await readTeamState(project);
    expect(saved.sessions).toHaveLength(2);
    for (const role of ["backend", "frontend"]) {
      const entry = saved.sessions.find((item) => item.role === role)!;
      expect(entry.sessionID).not.toBe(`ses_${role === "backend" ? "missing" : "foreign"}`);
      expect(entry.agent).toBe(agents[role]);
      expect(entry.status).toBe("planned");
      expect(entry.branch).toBe("main");
      expect(entry.directory).toBe(resolve(project));
    }
    expect(saved.sessions.some((entry) => entry.sessionID === "ses_missing")).toBe(false);
    expect(saved.sessions.some((entry) => entry.sessionID === "ses_foreign")).toBe(false);

    const metadata = calls.create.map(
      (input) => input.metadata as { "oh-my-team": { projectID: string } },
    );
    expect(metadata.every((value) => value["oh-my-team"].projectID === projectID)).toBe(true);
  });

  it("does nothing for build, plan, general, or an unknown agent", async () => {
    const { project } = await projectWithRoles(["backend"]);
    const { ctx, calls } = fakeCtx(project);

    for (const agent of ["build", "plan", "general", "something-else"]) {
      await ensureRoleSessions(ctx, project, agent);
    }
    await ensureRoleSessions(ctx, project, { agent: "build", chiefAgentID: "chief" });

    expect(calls.create).toHaveLength(0);
    expect(calls.get).toHaveLength(0);
    expect(calls.switchAgent).toHaveLength(0);
    expect(calls.prompt).toHaveLength(0);
    expect((await readTeamState(project)).sessions).toHaveLength(0);
  });

  it("inherits the triggering session model for created role sessions", async () => {
    const { project } = await projectWithRoles(["backend"]);
    const { ctx, calls, sessions } = fakeCtx(project);
    const chiefID = "ses_chief";
    const model = { id: "deepseek-v4.1-flash", providerID: "opencode-go" };
    sessions.set(chiefID, {
      id: chiefID,
      projectID: "proj_current",
      agent: "chief",
      location: { directory: resolve(project) },
      model,
    });

    await ensureRoleSessions(ctx, project, {
      agent: "chief",
      chiefAgentID: "chief",
      sessionID: chiefID,
    });

    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]?.model).toEqual(model);
  });

  it("does not pass a model when the triggering session is unknown", async () => {
    const { project } = await projectWithRoles(["backend"]);
    const { ctx, calls } = fakeCtx(project);

    await ensureRoleSessions(ctx, project, "chief");

    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]).not.toHaveProperty("model");
  });

  it("serializes concurrent Chief bootstraps per project", async () => {
    const { project } = await projectWithRoles(["backend", "frontend"]);
    const { ctx, calls } = fakeCtx(project);

    await Promise.all([
      ensureRoleSessions(ctx, project, "chief"),
      ensureRoleSessions(ctx, project, "chief"),
    ]);

    expect(calls.create).toHaveLength(2);
    expect((await readTeamState(project)).sessions).toHaveLength(2);
  });

  it("caches role session bootstrap until project or state bindings change (PERF-01)", async () => {
    const { project } = await projectWithRoles(["backend", "frontend"]);
    const { ctx, calls } = fakeCtx(project);

    await ensureRoleSessions(ctx, project, "chief");
    const afterFirst = calls.agentGet.length;
    expect(afterFirst).toBeGreaterThan(0);

    await ensureRoleSessions(ctx, project, "chief");
    expect(calls.agentGet.length).toBe(afterFirst);

    // A role/project change invalidates the cached bootstrap signature.
    await upsertProjectRole(project, "docs", "文档维护");
    await ensureRoleSessions(ctx, project, "chief");
    expect(calls.agentGet.length).toBeGreaterThan(afterFirst);
  });

  it("writes project.json only when bootstrap role metadata changes (P2-3)", async () => {
    const { project } = await projectWithRoles(["backend", "frontend"]);
    const { ctx } = fakeCtx(project);
    await ensureRoleSessions(ctx, project, "chief");

    const file = join(project, ".oh-my-team", "project.json");
    const before = (await stat(file)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 25));
    await ensureRoleSessions(ctx, project, "chief");
    expect((await stat(file)).mtimeMs).toBe(before);
  });

  it("does not replace a corrupt state during bootstrap (P2-1)", async () => {
    const { project } = await projectWithRoles(["backend"]);
    const state = await readTeamState(project);
    const saved = session("backend", "ses_old_binding", resolve(project));
    state.sessions.push(saved);
    await writeTeamState(project, state);

    const file = join(project, ".oh-my-team", "state.json");
    const corrupt = '{"version":1,"sessions":[{"sessionID":"ses_old_binding"}';
    await writeFile(file, corrupt, "utf8");

    const { ctx, calls } = fakeCtx(project);
    await expect(ensureRoleSessions(ctx, project, "chief")).rejects.toThrow();
    expect(calls.create).toHaveLength(0);
    const raw = await readFile(file, "utf8");
    expect(raw).toBe(corrupt);
    expect(raw).toContain("ses_old_binding");
  });

  it("does not overwrite event updates while bootstrapping (P1-2)", async () => {
    const { project, agents } = await projectWithRoles(["backend"]);
    const projectRoot = resolve(project);
    const state = await readTeamState(project);
    state.sessions.push(
      session("backend", "ses_backend", projectRoot),
    );
    state.sessions[0]!.agent = agents.backend!;
    state.sessions[0]!.title = "old title";
    state.sessions[0]!.status = "running";
    state.sessions[0]!.promptedAt = new Date().toISOString();
    await writeTeamState(project, state);

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    let started: () => void = () => undefined;
    const began = new Promise<void>((resolveStarted) => {
      started = resolveStarted;
    });
    const { ctx, sessions } = fakeCtx(project, "proj_current", {
      onGet: async (sessionID) => {
        if (sessionID !== "ses_backend") return;
        started();
        await gate;
      },
    });
    sessions.set("ses_backend", {
      id: "ses_backend",
      projectID: "proj_current",
      agent: agents.backend,
      location: { directory: projectRoot },
    });

    const bootstrap = ensureRoleSessions(ctx, project, "chief");
    await began;
    await updateTeamState(project, (latest) => {
      const entry = latest.sessions.find((item) => item.role === "backend")!;
      entry.status = "review";
      entry.blocker = "event";
      return true;
    });
    release();
    await bootstrap;

    const saved = await readTeamState(project);
    const entry = saved.sessions.find((item) => item.role === "backend")!;
    expect(entry.status).toBe("review");
    expect(entry.blocker).toBe("event");
    expect(entry.title).toBe("backend title");
  });
});
