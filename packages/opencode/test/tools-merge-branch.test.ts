import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProjectWorktree,
  createTeamState,
  writeTeamState,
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
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-merge-"));
  roots.push(root);
  await git(root, ["init", "-b", "master"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(join(root, "README.md"), "base\n", "utf8");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "init"]);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(projectRoot: string, tools: Map<string, any>): Ctx {
  return {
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
      instructions: { entry: { put: async () => undefined } },
    },
    permission: { assert: async () => undefined },
  } as unknown as Ctx;
}

describe("team merge base branch guard (P2-5)", () => {
  it("refuses to merge on a non-base branch and succeeds on the base", async () => {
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
      title: "后端开发",
      agent: "team-test-backend",
      branch: "team/backend",
      directory: worktree,
      sessionID: "ses_backend",
      status: "review",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);

    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");
    const merge = tools.get("merge");
    const chief = { sessionID: "ses_chief", agent: "chief" };

    await git(project, ["switch", "-c", "feature"]);
    const masterBefore = await git(project, ["rev-parse", "master"]);
    await expect(merge.execute({ order: ["backend"] }, chief)).rejects.toThrow(
      /expected base master.*git switch master/,
    );
    expect(await git(project, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature");
    expect(await git(project, ["rev-parse", "master"])).toBe(masterBefore);

    await git(project, ["switch", "master"]);
    const result = await merge.execute({ order: ["backend"] }, chief);
    expect(result.content).toContain("merge: ok");
    expect(await git(project, ["rev-parse", "master"])).not.toBe(masterBefore);
    expect(await git(project, ["log", "-1", "--format=%s", "master"])).toContain(
      "merge backend",
    );
  });
});
