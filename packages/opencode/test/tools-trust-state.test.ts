import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  readTeamState,
  writeTeamState,
  type TeamSession,
} from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", root, ...args], { encoding: "utf8" });
  return result.stdout.trim();
}

async function gitProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-trust-"));
  roots.push(root);
  await git(root, ["init", "-b", "master"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(join(root, "README.md"), "base\n", "utf8");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "init"]);
  return root;
}

async function tempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function session(
  role: string,
  directory: string,
  sessionID: string,
  overrides: Partial<TeamSession> = {},
): TeamSession {
  return {
    role,
    title: role,
    agent: `team-test-${role}`,
    branch: `team/${role}`,
    directory,
    sessionID,
    status: "review",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

interface Harness {
  ctx: Ctx;
  tools: Map<string, any>;
  sessions: Map<string, any>;
  calls: {
    move: Array<{ sessionID: string; directory: string }>;
    permissionList: string[];
    permissionReply: unknown[];
    context: string[];
  };
}

function harness(projectRoot: string): Harness {
  const tools = new Map<string, any>();
  const sessions = new Map<string, any>();
  const calls = {
    move: [] as Array<{ sessionID: string; directory: string }>,
    permissionList: [] as string[],
    permissionReply: [] as unknown[],
    context: [] as string[],
  };
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_test" } },
    options: {},
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = sessions.get(sessionID);
        if (!info) throw new Error(`session not found: ${sessionID}`);
        return info;
      },
      move: async (input: { sessionID: string; directory: string }) => {
        calls.move.push(input);
      },
      context: async ({ sessionID }: { sessionID: string }) => {
        calls.context.push(sessionID);
        return [];
      },
      instructions: { entry: { put: async () => undefined } },
      form: {
        list: async () => [],
        reply: async () => undefined,
        cancel: async () => undefined,
      },
    },
    permission: {
      assert: async () => undefined,
      list: async ({ sessionID }: { sessionID: string }) => {
        calls.permissionList.push(sessionID);
        return [];
      },
      reply: async (input: unknown) => {
        calls.permissionReply.push(input);
      },
    },
  } as unknown as Ctx;
  return { ctx, tools, sessions, calls };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("team state path/session trust (SEC-06)", () => {
  it("refuses to clean up a linked worktree outside worktrees/ and keeps it intact", async () => {
    const project = await gitProject();
    const victim = join(await tempDir("oh-my-team-victim-"), "linked");
    await git(project, ["worktree", "add", victim, "-b", "victim"]);
    await writeFile(join(victim, "precious.txt"), "keep me\n", "utf8");
    await git(victim, ["add", "precious.txt"]);
    await git(victim, ["commit", "-m", "victim work"]);

    const state = createTeamState(project, "master");
    state.sessions.push(
      session("backend", victim, "ses_backend", {
        branch: "victim",
        status: "done",
      }),
    );
    await writeTeamState(project, state);

    const run = harness(project);
    run.sessions.set("ses_backend", {
      projectID: "proj_test",
      location: { directory: project },
      time: {},
    });
    await registerTools(run.ctx, "chief");
    const result = await run.tools.get("cleanup").execute(
      { roles: ["backend"], force: true, deleteBranches: true },
      { sessionID: "ses_chief", agent: "chief" },
    );

    expect(result.metadata.issues).toHaveLength(1);
    expect(result.metadata.issues[0]).toMatch(/not a direct child/);
    expect(await readFile(join(victim, "precious.txt"), "utf8")).toBe("keep me\n");
    expect(await git(project, ["branch", "--list", "victim"])).toContain("victim");
    expect(await git(project, ["worktree", "list"])).toContain(victim);
    expect(run.calls.move).toHaveLength(0);
    const saved = await readTeamState(project);
    expect(saved.sessions[0]?.directory).toBe(victim);
  });

  it("rejects permission/form/collect operations on a foreign session", async () => {
    const project = await gitProject();
    const outside = await tempDir("oh-my-team-foreign-");
    const state = createTeamState(project, "master");
    state.sessions.push(session("backend", project, "ses_foreign"));
    await writeTeamState(project, state);

    const run = harness(project);
    run.sessions.set("ses_foreign", {
      projectID: "proj_other",
      location: { directory: outside },
      time: {},
    });
    await registerTools(run.ctx, "chief");
    const chief = { sessionID: "ses_chief", agent: "chief" };

    await expect(
      run.tools.get("permission").execute({ action: "list" }, chief),
    ).rejects.toThrow(/belongs to project/);
    await expect(
      run.tools.get("permission").execute(
        { action: "reply", role: "backend", requestID: "per_1", decision: "always" },
        chief,
      ),
    ).rejects.toThrow(/belongs to project/);
    await expect(
      run.tools.get("form").execute(
        { action: "reply", role: "backend", formID: "form_1", answer: {} },
        chief,
      ),
    ).rejects.toThrow(/belongs to project/);
    await expect(
      run.tools.get("collect").execute({ roles: ["backend"] }, chief),
    ).rejects.toThrow(/belongs to project/);

    expect(run.calls.permissionList).toHaveLength(0);
    expect(run.calls.permissionReply).toHaveLength(0);
    expect(run.calls.context).toHaveLength(0);
  });

  it("keeps the planned role behavior for sessions without a sessionID", async () => {
    const project = await gitProject();
    const state = createTeamState(project, "master");
    state.sessions.push({
      role: "backend",
      title: "backend",
      agent: "team-test-backend",
      branch: "team/backend",
      directory: join(project, ".oh-my-team", "worktrees", "backend"),
      status: "planned",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);

    const run = harness(project);
    await registerTools(run.ctx, "chief");
    const result = await run.tools.get("collect").execute(
      { roles: ["backend"] },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(result.content).toContain("no sessionID");
    expect(run.calls.context).toHaveLength(0);
  });
});
