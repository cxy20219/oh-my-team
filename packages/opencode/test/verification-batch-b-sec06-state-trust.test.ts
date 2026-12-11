import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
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
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-verify-sec06-"));
  roots.push(root);
  await git(root, ["init", "-b", "master"]);
  await git(root, ["config", "user.email", "verify@example.com"]);
  await git(root, ["config", "user.name", "Verify"]);
  await writeFile(join(root, "README.md"), "base\n", "utf8");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "init"]);
  return root;
}

async function tempDir(prefix: string): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix));
  roots.push(value);
  return value;
}

function session(
  role: string,
  directory: string,
  sessionID: string | undefined,
  overrides: Partial<TeamSession> = {},
): TeamSession {
  return {
    role,
    title: role,
    agent: `team-test-${role}`,
    branch: `team/${role}`,
    directory,
    ...(sessionID ? { sessionID } : {}),
    status: "done",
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
    context: string[];
    permissionList: string[];
    permissionReply: unknown[];
    formList: string[];
    formReply: unknown[];
  };
}

function harness(projectRoot: string): Harness {
  const tools = new Map<string, any>();
  const sessions = new Map<string, any>();
  const calls = {
    move: [] as Array<{ sessionID: string; directory: string }>,
    context: [] as string[],
    permissionList: [] as string[],
    permissionReply: [] as unknown[],
    formList: [] as string[],
    formReply: [] as unknown[],
  };
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_verify" } },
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
        list: async ({ sessionID }: { sessionID: string }) => {
          calls.formList.push(sessionID);
          return [];
        },
        reply: async (input: unknown) => {
          calls.formReply.push(input);
        },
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

const CHIEF = {
  sessionID: "ses_chief",
  agent: "chief",
  signal: new AbortController().signal,
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("batch B verification: SEC-06 state path/session trust", () => {
  it("refuses cleanup of an external linked worktree and keeps worktree/branch/state", async () => {
    const project = await gitProject();
    const victimRoot = await tempDir("oh-my-team-verify-victim-");
    const victim = join(victimRoot, "linked");
    await git(project, ["worktree", "add", victim, "-b", "victim"]);
    await writeFile(join(victim, "precious.txt"), "keep me\n", "utf8");
    await git(victim, ["add", "precious.txt"]);
    await git(victim, ["commit", "-m", "victim work"]);

    const state = createTeamState(project, "master");
    state.sessions.push(
      session("backend", victim, "ses_backend", { branch: "victim", status: "done" }),
    );
    await writeTeamState(project, state);
    const stateFile = join(project, ".oh-my-team", "state.json");
    const stateBefore = await readFile(stateFile, "utf8");

    const run = harness(project);
    // The session itself belongs to this project; only the state directory is
    // hostile. This isolates the worktree containment check.
    run.sessions.set("ses_backend", {
      projectID: "proj_verify",
      location: { directory: project },
      time: {},
    });
    await registerTools(run.ctx, "chief");

    const result = await run.tools.get("cleanup").execute(
      { roles: ["backend"], force: true, deleteBranches: true },
      CHIEF,
    );

    expect(result.metadata.issues).toHaveLength(1);
    expect(result.metadata.issues[0]).toMatch(/not a direct child/);
    expect(run.calls.move).toHaveLength(0);
    expect(await readFile(join(victim, "precious.txt"), "utf8")).toBe("keep me\n");
    expect(await git(project, ["branch", "--list", "victim"])).toContain("victim");
    expect(await git(project, ["worktree", "list"])).toContain(victim);
    expect(await readFile(stateFile, "utf8")).toBe(stateBefore);
    expect((await readTeamState(project)).sessions[0]?.directory).toBe(victim);
  });

  it("refuses a symlinked worktrees/<role> without touching its target", async () => {
    const project = await gitProject();
    const victimRoot = await tempDir("oh-my-team-verify-symlink-victim-");
    await writeFile(join(victimRoot, "precious.txt"), "keep me\n", "utf8");
    const worktrees = join(project, ".oh-my-team", "worktrees");
    await mkdir(worktrees, { recursive: true });
    const link = join(worktrees, "backend");
    await symlink(victimRoot, link, "dir");

    const state = createTeamState(project, "master");
    state.sessions.push(
      session("backend", link, "ses_backend", { branch: "team/backend", status: "done" }),
    );
    await writeTeamState(project, state);

    const run = harness(project);
    run.sessions.set("ses_backend", {
      projectID: "proj_verify",
      location: { directory: project },
      time: {},
    });
    await registerTools(run.ctx, "chief");

    const result = await run.tools.get("cleanup").execute(
      { roles: ["backend"], force: true, deleteBranches: true },
      CHIEF,
    );
    expect(result.metadata.issues[0]).toMatch(/symlink/);
    expect(run.calls.move).toHaveLength(0);
    expect(await readFile(join(victimRoot, "precious.txt"), "utf8")).toBe("keep me\n");
    expect(existsSync(link)).toBe(true);
  });

  it("rejects permission/collect/form on a foreign session before calling APIs", async () => {
    const project = await gitProject();
    const outside = await tempDir("oh-my-team-verify-foreign-");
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

    await expect(
      run.tools.get("permission").execute({ action: "list" }, CHIEF),
    ).rejects.toThrow(/belongs to project/);
    await expect(
      run.tools.get("permission").execute(
        { action: "reply", role: "backend", requestID: "per_self", decision: "always" },
        CHIEF,
      ),
    ).rejects.toThrow(/belongs to project/);
    await expect(
      run.tools.get("collect").execute({ roles: ["backend"] }, CHIEF),
    ).rejects.toThrow(/belongs to project/);
    await expect(
      run.tools.get("form").execute(
        { action: "reply", role: "backend", formID: "form_1", answer: {} },
        CHIEF,
      ),
    ).rejects.toThrow(/belongs to project/);

    expect(run.calls.permissionList).toHaveLength(0);
    expect(run.calls.permissionReply).toHaveLength(0);
    expect(run.calls.context).toHaveLength(0);
    expect(run.calls.formList).toHaveLength(0);
    expect(run.calls.formReply).toHaveLength(0);

    // status reports the rejection instead of touching the foreign session.
    const status = await run.tools.get("status").execute({}, CHIEF);
    expect(status.content).toContain("session error");
    expect(status.content).toContain("belongs to project");

    // wait validates IDs up front and rejects.
    await expect(
      run.tools.get("wait").execute(
        { roles: ["backend"], timeoutMs: 1_000, pollMs: 250 },
        CHIEF,
      ),
    ).rejects.toThrow(/belongs to project/);
  });

  it("keeps planned roles without a sessionID working in status/wait", async () => {
    const project = await gitProject();
    const state = createTeamState(project, "master");
    state.sessions.push(
      session("backend", join(project, ".oh-my-team", "worktrees", "backend"), undefined, {
        status: "planned",
      }),
    );
    await writeTeamState(project, state);

    const run = harness(project);
    await registerTools(run.ctx, "chief");

    const status = await run.tools.get("status").execute({}, CHIEF);
    expect(status.content).toContain("backend: no sessionID");

    const waited = await run.tools.get("wait").execute(
      { roles: ["backend"], timeoutMs: 1_000, pollMs: 250 },
      CHIEF,
    );
    expect(waited.content).toContain("backend: no sessionID");
    expect(waited.metadata.timedOut).toBe(true);
    expect(run.calls.move).toHaveLength(0);
  });
});
