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
  writePlan,
  writeTeamState,
} from "@oh-my-team/core";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  memoryPaths,
} from "../src/memory-store.js";
import { ensureDeviceID, projectFile } from "../src/project-store.js";
import { writeLog } from "../src/logger.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function root(prefix = "oh-my-team-verify-sec10-"): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix));
  roots.push(value);
  return value;
}

async function git(root: string, args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", root, ...args], { encoding: "utf8" });
}

async function gitProject(): Promise<string> {
  const project = await root("oh-my-team-verify-sec10-git-");
  await git(project, ["init", "-b", "master"]);
  await git(project, ["config", "user.email", "verify@example.com"]);
  await git(project, ["config", "user.name", "Verify"]);
  await writeFile(join(project, "README.md"), "base\n", "utf8");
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

describe.skipIf(process.platform === "win32")("batch B verification: SEC-10 private modes", () => {
  it("creates runtime directories 0700 and files 0600 under umask 000", async () => {
    const project = await root();
    const previous = process.umask(0o000);
    try {
      await ensureProjectWorkspace(project, "main");
      await ensureAgentWorkspace(project, "backend");
      const state = createTeamState(project, "main");
      await writeTeamState(project, state);
      await publishSessionState(project, state);
      await writePlan(project, {
        goal: "g",
        acceptance: [],
        workstreams: [],
      } as never, "main");
      await ensureDeviceID(project);
      await writeLog(project, "INFO", "sec10 verification");
    } finally {
      process.umask(previous);
    }

    const team = join(project, ".oh-my-team");
    for (const dir of [
      team,
      join(team, "logs"),
      join(team, "agents"),
      join(team, "agents", "backend"),
      join(team, "memory"),
      join(team, "memory", "meta"),
      join(team, "memory", "meta", "snapshots"),
      join(team, "memory", "archive"),
      join(team, "runtime"),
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
      projectFile(project),
      join(team, "plan.json"),
      join(team, "runtime", "device.json"),
    ]) {
      expect(await mode(file), file).toBe(0o600);
    }
  });

  it("creates the worktrees container as 0700 under umask 000", async () => {
    const project = await gitProject();
    const previous = process.umask(0o000);
    try {
      await createProjectWorktree({
        projectRoot: project,
        base: "master",
        branch: "team/backend",
        role: "backend",
      });
    } finally {
      process.umask(previous);
    }
    expect(await mode(join(project, ".oh-my-team"))).toBe(0o700);
    expect(await mode(join(project, ".oh-my-team", "worktrees"))).toBe(0o700);
  });

  it("corrects an existing state file when it is rewritten", async () => {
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
