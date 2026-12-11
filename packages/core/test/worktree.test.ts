import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

  it("rejects roles that could escape the worktrees directory", () => {
    const root = "/repo";
    for (const role of ["", ".", "..", "../x", "/abs", "a/b", "a\\b", "a b", "-worker"]) {
      expect(() => worktreePath(root, role)).toThrow(/worktree role/);
    }
    expect(worktreePath(root, "backend")).toBe(
      join(root, ".oh-my-team", "worktrees", "backend"),
    );
    expect(worktreePath(root, "worker-2")).toBe(
      join(root, ".oh-my-team", "worktrees", "worker-2"),
    );
  });

  it("keeps .oh-my-team intact when a traversal role is used (SEC-01 POC)", async () => {
    const root = await gitRepo();
    const marker = join(root, ".oh-my-team", "team-marker.txt");
    await mkdir(join(root, ".oh-my-team"), { recursive: true });
    await writeFile(marker, "keep this", "utf8");

    await expect(
      createProjectWorktree({
        projectRoot: root,
        base: "master",
        branch: "team/evil",
        role: "..",
      }),
    ).rejects.toThrow(/worktree role/);

    expect(await readFile(marker, "utf8")).toBe("keep this");
    const list = await execFileAsync("git", ["-C", root, "worktree", "list"]);
    expect(list.stdout).not.toContain(".oh-my-team\n");
  });
});
