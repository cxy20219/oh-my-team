import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createProjectWorktree, worktreePath } from "../src/index.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function gitRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-wt-"));
  roots.push(root);
  await execFileAsync("git", ["-C", root, "init", "-b", "master"]);
  await execFileAsync("git", ["-C", root, "config", "user.email", "test@example.com"]);
  await execFileAsync("git", ["-C", root, "config", "user.name", "Test"]);
  await writeFile(join(root, "README.md"), "x");
  await execFileAsync("git", ["-C", root, "add", "README.md"]);
  await execFileAsync("git", ["-C", root, "commit", "-m", "init"]);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("project worktrees", () => {
  it("creates a worktree inside .oh-my-team and ignores it", async () => {
    const root = await gitRepo();
    const created = await createProjectWorktree({
      projectRoot: root,
      base: "master",
      branch: "team/backend",
      role: "backend",
    });
    expect(created.directory).toBe(worktreePath(root, "backend"));
    const exclude = await readFile(join(root, ".git/info/exclude"), "utf8");
    expect(exclude).toContain(".oh-my-team/");
    const list = await execFileAsync("git", ["-C", root, "worktree", "list"]);
    expect(list.stdout).toContain(created.directory);
  });
});
