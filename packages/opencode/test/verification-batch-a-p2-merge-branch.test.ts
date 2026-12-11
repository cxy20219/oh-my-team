import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProjectWorktree,
  createTeamState,
  readTeamState,
  writeTeamState,
} from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";
import { makeGitProject } from "./verification-support.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", root, ...args], { encoding: "utf8" });
  return result.stdout.trim();
}

async function gitProject(): Promise<string> {
  const root = await makeGitProject();
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(
  projectRoot: string,
  calls: { permissionAssert: number },
  tools: Map<string, any>,
): Ctx {
  return {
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
    permission: {
      assert: async () => {
        calls.permissionAssert += 1;
      },
    },
    session: {
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
}

describe("batch A verification: P2-5 merge base branch guard", () => {
  it("refuses a non-base checkout without moving pointers, then merges on base", async () => {
    const project = await gitProject();
    const worktree = join(project, ".oh-my-team", "worktrees", "backend");
    await createProjectWorktree({
      projectRoot: project,
      base: "master",
      branch: "team/backend",
      role: "backend",
    });
    await writeFile(join(worktree, "feature.txt"), "feature\n", "utf8");
    await git(worktree, ["add", "feature.txt"]);
    await git(worktree, ["commit", "-m", "backend feature"]);

    const state = createTeamState(project, "master");
    state.sessions.push({
      role: "backend",
      title: "Backend",
      agent: "team-fake-backend",
      branch: "team/backend",
      directory: worktree,
      sessionID: "ses_backend",
      status: "review",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);

    const calls = { permissionAssert: 0 };
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, calls, tools), "chief");
    const merge = tools.get("merge");
    const chief = { sessionID: "ses_chief", agent: "chief" };

    await git(project, ["switch", "-c", "feature"]);
    const masterBefore = await git(project, ["rev-parse", "master"]);
    const featureBefore = await git(project, ["rev-parse", "feature"]);
    const mergeCountBefore = await git(project, ["rev-list", "--count", "master"]);
    const pwned = join(project, "merge-test-should-not-run.txt");

    await expect(
      merge.execute(
        {
          order: ["backend"],
          testCommand: `touch ${pwned}`,
        },
        chief,
      ),
    ).rejects.toThrow(/expected base master.*git switch master/);

    // The guard must run before permission/tests and leave every ref untouched.
    expect(calls.permissionAssert).toBe(0);
    expect(existsSync(pwned)).toBe(false);
    expect(await git(project, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature");
    expect(await git(project, ["rev-parse", "master"])).toBe(masterBefore);
    expect(await git(project, ["rev-parse", "feature"])).toBe(featureBefore);
    expect(await git(project, ["rev-list", "--count", "master"])).toBe(mergeCountBefore);
    expect(await git(project, ["log", "master", "-1", "--format=%s"])).toBe("init");

    // Back on the base branch the same merge succeeds and advances master.
    await git(project, ["switch", "master"]);
    const result = await merge.execute({ order: ["backend"] }, chief);
    expect(result.content).toContain("merge: ok");
    expect(await git(project, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("master");
    expect(await git(project, ["rev-parse", "master"])).not.toBe(masterBefore);
    expect(await git(project, ["rev-parse", "feature"])).toBe(featureBefore);
    expect(await git(project, ["log", "master", "-1", "--format=%s"])).toContain(
      "merge backend",
    );
    expect(
      (await readTeamState(project)).sessions.find((entry) => entry.role === "backend")?.status,
    ).toBe("done");
  });
});
