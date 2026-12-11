import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProjectWorktree,
  createTeamState,
  publishSessionState,
  stateFile,
  writeTeamState,
} from "@oh-my-team/core";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  memoryPaths,
} from "../src/memory-store.js";
import { writeLog } from "../src/logger.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function root(prefix = "oh-my-team-perms-"): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix));
  roots.push(value);
  return value;
}

async function git(root: string, args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", root, ...args], { encoding: "utf8" });
}

async function gitProject(): Promise<string> {
  const project = await root("oh-my-team-perms-git-");
  await git(project, ["init", "-b", "master"]);
  await git(project, ["config", "user.email", "test@example.com"]);
  await git(project, ["config", "user.name", "Test"]);
  await writeFile(join(project, "README.md"), "x\n", "utf8");
  await git(project, ["add", "README.md"]);
  await git(project, ["commit", "-m", "init"]);
  return project;
}

async function mode(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("runtime permissions (SEC-10)", () => {
  it("creates 0700 runtime directories and 0600 files even with umask 000", async () => {
    const project = await root();
    const previous = process.umask(0o000);
    try {
      await ensureProjectWorkspace(project, "main");
      await ensureAgentWorkspace(project, "backend");
      const state = createTeamState(project, "main");
      await writeTeamState(project, state);
      await publishSessionState(project, state);
      await writeLog(project, "INFO", "permissions test");
    } finally {
      process.umask(previous);
    }

    const team = join(project, ".oh-my-team");
    for (const dir of [
      team,
      join(team, "memory"),
      join(team, "memory", "meta"),
      join(team, "memory", "meta", "snapshots"),
      join(team, "memory", "archive"),
      join(team, "agents"),
      join(team, "agents", "backend"),
      join(team, "agents", "backend", "skills"),
      join(team, "agents", "backend", "archive"),
      join(team, "logs"),
    ]) {
      expect(await mode(dir), dir).toBe(0o700);
    }

    for (const file of [
      stateFile(project),
      join(team, "SESSION_STATE.md"),
      memoryPaths(project).team,
      join(team, "agents", "backend", "memory.md"),
      join(team, "agents", "backend", "prompt.md"),
      join(team, "logs", "oh-my-team.log"),
    ]) {
      expect(await mode(file), file).toBe(0o600);
    }
  });

  it("creates the worktrees directory as 0700", async () => {
    const project = await gitProject();
    const created = await createProjectWorktree({
      projectRoot: project,
      base: "master",
      branch: "team/backend",
      role: "backend",
    });
    expect(created.directory).toBe(join(project, ".oh-my-team", "worktrees", "backend"));
    expect(await mode(join(project, ".oh-my-team"))).toBe(0o700);
    expect(await mode(join(project, ".oh-my-team", "worktrees"))).toBe(0o700);
  });

  it("corrects a managed file's mode when it is rewritten", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    await writeTeamState(project, state);
    const file = stateFile(project);
    expect(await mode(file)).toBe(0o600);

    await chmod(file, 0o644);
    await writeTeamState(project, state);
    expect(await mode(file)).toBe(0o600);
  });
});
