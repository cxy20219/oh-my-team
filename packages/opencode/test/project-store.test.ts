import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  roleAgentID,
  roleAgentIDForProject,
  writeTeamState,
} from "@oh-my-team/core";
import {
  clearRoleRegistry,
  ensureRoleAgent,
  roleForAgent,
} from "../src/agents.js";
import { ensureAgentWorkspace, ensureProjectWorkspace } from "../src/memory-store.js";
import {
  ensureProjectInfo,
  isProjectInitialized,
  projectFile,
  upsertProjectRole,
} from "../src/project-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-project-"));
  roots.push(value);
  return value;
}

async function writeProject(root: string, projectID: string): Promise<void> {
  await mkdir(join(root, ".oh-my-team"), { recursive: true });
  await writeFile(
    projectFile(root),
    `${JSON.stringify({ version: 1, projectID, base: "main", roles: {} }, null, 2)}\n`,
    "utf8",
  );
}

function agentCtx(): Ctx {
  return {
    agent: {
      get: async () => {
        throw new Error("agent not found");
      },
      transform: async () => undefined,
    },
  } as unknown as Ctx;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("project identity", () => {
  it("derives the same role agent id from projectID at different absolute roots", async () => {
    const first = await root();
    const second = await root();
    await writeProject(first, "stable-project-id");
    await writeProject(second, "stable-project-id");
    await mkdir(join(first, ".oh-my-team", "agents", "backend"), { recursive: true });
    await mkdir(join(second, ".oh-my-team", "agents", "backend"), { recursive: true });

    const a = await ensureProjectInfo(first);
    const b = await ensureProjectInfo(second);
    const expected = roleAgentIDForProject("stable-project-id", "backend");

    expect(a.projectID).toBe("stable-project-id");
    expect(b.projectID).toBe("stable-project-id");
    expect(a.roles.backend?.agent).toBe(expected);
    expect(b.roles.backend?.agent).toBe(expected);
  });

  it("migrates path-derived role agents to project ids", async () => {
    const project = await root();
    const oldAgent = roleAgentID(project, "backend");
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
      agent: oldAgent,
      branch: "team/backend",
      directory: project,
      status: "planned",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);

    const info = await ensureProjectInfo(project, "main");
    expect(info.roles.backend?.agent).toBe(
      roleAgentIDForProject(info.projectID, "backend"),
    );
    expect(info.roles.backend?.agent).not.toBe(oldAgent);
  });

  it("keeps the existing projectID and falls back to the git remote", async () => {
    const manual = await root();
    await writeProject(manual, "manual-project-id");
    expect((await ensureProjectInfo(manual)).projectID).toBe("manual-project-id");

    const gitA = await root();
    const gitB = await root();
    const run = promisify(execFile);
    for (const directory of [gitA, gitB]) {
      await run("git", ["init"], { cwd: directory });
      await run("git", ["remote", "add", "origin", "git@example.com:acme/team.git"], {
        cwd: directory,
      });
    }
    const fromA = await ensureProjectInfo(gitA);
    const fromB = await ensureProjectInfo(gitB);
    expect(fromA.projectID).toBe(fromB.projectID);
    expect(fromA.projectID).toMatch(/^[0-9a-f]{32}$/);
  });

  it("creates project.json during workspace bootstrap and persists roles", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const created = await ensureProjectInfo(project, "main");
    expect(created.projectID).toBeTruthy();
    expect(created.base).toBe("main");
    expect(JSON.parse(await readFile(projectFile(project), "utf8"))).toMatchObject({
      version: 1,
      projectID: created.projectID,
      base: "main",
    });

    await upsertProjectRole(project, "backend", "后端开发", "custom-backend");
    await upsertProjectRole(project, "frontend", "前端开发");
    const saved = JSON.parse(await readFile(projectFile(project), "utf8")) as {
      projectID: string;
      roles: Record<string, { title: string; agent: string }>;
    };
    expect(saved.projectID).toBe(created.projectID);
    expect(saved.roles.backend).toEqual({ title: "后端开发", agent: "custom-backend" });
    expect(saved.roles.frontend?.agent).toBe(
      roleAgentIDForProject(created.projectID, "frontend"),
    );

    expect((await ensureProjectInfo(project)).roles.backend?.agent).toBe("custom-backend");
  });

  it("assigns project-derived agent ids and persists them when registering a role", async () => {
    const project = await root();
    const info = await ensureProjectInfo(project, "main");
    const ensured = await ensureRoleAgent(agentCtx(), project, {
      role: "backend",
      title: "后端开发",
    });
    expect(ensured.agentID).toBe(roleAgentIDForProject(info.projectID, "backend"));

    const saved = JSON.parse(await readFile(projectFile(project), "utf8")) as {
      roles: Record<string, { title: string; agent: string }>;
    };
    expect(saved.roles.backend).toEqual({
      title: "后端开发",
      agent: ensured.agentID,
    });

    const explicit = await ensureRoleAgent(agentCtx(), project, {
      role: "docs",
      title: "文档",
      agent: "custom-docs",
    });
    expect(explicit.agentID).toBe("custom-docs");
    expect((await ensureProjectInfo(project)).roles.docs?.agent).toBe("custom-docs");
  });

  it("rejects built-in agents for team roles", async () => {
    const project = await root();
    await expect(
      ensureRoleAgent(agentCtx(), project, {
        role: "backend",
        title: "后端开发",
        agent: "build",
      }),
    ).rejects.toThrow("reserved");
  });

  it("keeps reserved deny rules after team_spawn permission extras", async () => {
    const project = await root();
    let captured: { permissions?: unknown } | undefined;
    const ctx = {
      location: { directory: project },
      agent: {
        get: async () => {
          throw new Error("agent not found");
        },
        transform: async (callback: (editor: unknown) => void) => {
          callback({
            update: (_id: string, update: (agent: { permissions?: unknown }) => void) => {
              const agent: { permissions?: unknown } = {};
              update(agent);
              captured = agent;
            },
          });
        },
      },
    } as unknown as Ctx;

    await ensureRoleAgent(ctx, project, {
      role: "backend",
      title: "后端开发",
      permissions: [
        { action: "browser", resource: "*", effect: "allow" },
        { action: "subagent", resource: "*", effect: "allow" },
      ],
    });

    const permissions = captured?.permissions as Array<{
      action: string;
      resource: string;
      effect: string;
    }>;
    expect(permissions.slice(-3)).toEqual([
      { action: "browser", resource: "*", effect: "deny" },
      { action: "skill", resource: "browser", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
    ]);
  });

  it("keeps every role when 12 upserts run concurrently (P2-3)", async () => {
    const project = await root();
    await ensureProjectInfo(project, "main");
    const roles = Array.from({ length: 12 }, (_, index) => `role-${index}`);

    await Promise.all(
      roles.map((role) => upsertProjectRole(project, role, `Role ${role}`)),
    );

    const saved = JSON.parse(await readFile(projectFile(project), "utf8")) as {
      roles: Record<string, { title: string; agent: string }>;
    };
    expect(Object.keys(saved.roles).sort()).toEqual([...roles].sort());
    for (const role of roles) {
      expect(saved.roles[role]?.title).toBe(`Role ${role}`);
      expect(saved.roles[role]?.agent).toBeTruthy();
    }
  });

  it("does not rewrite project.json when role metadata is unchanged", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureRoleAgent(agentCtx(), project, {
      role: "backend",
      title: "后端开发",
    });
    const before = (await stat(projectFile(project))).mtimeMs;

    await new Promise((resolve) => setTimeout(resolve, 25));
    await ensureRoleAgent(agentCtx(), project, {
      role: "backend",
      title: "后端开发",
    });
    expect((await stat(projectFile(project))).mtimeMs).toBe(before);
  });

  it("skips agent transform when the live managed agent is unchanged", async () => {
    const project = await root();
    let transforms = 0;
    const data: Record<string, unknown> = {
      name: "后端开发",
      description: "[oh-my-team] 负责 API、服务、数据层和后端测试",
      mode: "primary",
      hidden: false,
      color: "#3b82f6",
      permissions: [],
    };
    const ctx = {
      location: { directory: project },
      agent: {
        get: async ({ agentID }: { agentID: string }) => {
          if (agentID === "build") throw new Error("agent not found");
          return { data };
        },
        transform: async (
          callback: (editor: {
            update: (id: string, update: (agent: Record<string, unknown>) => void) => void;
          }) => void,
        ) => {
          transforms += 1;
          callback({ update: (_id, update) => update(data) });
        },
      },
    } as unknown as Ctx;

    await ensureRoleAgent(ctx, project, { role: "backend", title: "后端开发" });
    expect(transforms).toBe(1);
    await ensureRoleAgent(ctx, project, { role: "backend", title: "后端开发" });
    expect(transforms).toBe(1);
  });

  it("uses agents/<role>/prompt.md as the role instructions", async () => {
    const project = await root();
    const info = await ensureProjectInfo(project, "main");
    const agentID = roleAgentIDForProject(info.projectID, "backend");
    await ensureAgentWorkspace(project, "backend");
    const prompt = join(project, ".oh-my-team", "agents", "backend", "prompt.md");
    await writeFile(prompt, "# custom role prompt\n", "utf8");

    clearRoleRegistry();
    const ensured = await ensureRoleAgent(agentCtx(), project, {
      role: "backend",
      title: "后端开发",
    });
    expect(ensured.agentID).toBe(agentID);
    expect(roleForAgent(agentID)?.instructions).toBe("# custom role prompt");
  });

  it("initializes project data without generating .opencode agent files", async () => {
    const project = await root();
    expect(isProjectInitialized(project)).toBe(false);

    await ensureProjectWorkspace(project, "main");
    expect(isProjectInitialized(project)).toBe(true);
    expect(existsSync(join(project, ".opencode"))).toBe(false);
    expect(
      await readFile(
        join(project, ".oh-my-team", "agents", "chief", "prompt.md"),
        "utf8",
      ),
    ).toContain("你是 Chief");
  });
});
