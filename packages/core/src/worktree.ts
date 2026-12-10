import { execFile } from "node:child_process";
import { mkdir, readFile, appendFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { assertProjectLocal, worktreesDir } from "./state.js";

const execFileAsync = promisify(execFile);

export function worktreePath(projectRoot: string, role: string): string {
  const safe = role.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return join(worktreesDir(projectRoot), safe || "worker");
}

async function git(projectRoot: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", projectRoot, ...args], {
    encoding: "utf8",
  });
  return result.stdout.trim();
}

export async function ensureGitExclude(
  projectRoot: string,
  patterns = [".oh-my-team/"],
): Promise<void> {
  const gitDir = resolve(projectRoot, await git(projectRoot, ["rev-parse", "--absolute-git-dir"]));
  const exclude = join(gitDir, "info", "exclude");
  let existing = "";
  try {
    existing = await readFile(exclude, "utf8");
  } catch {
    existing = "";
  }
  const lines = new Set(existing.split(/\r?\n/));
  const missing = patterns.filter((pattern) => !lines.has(pattern));
  if (missing.length === 0) return;
  await mkdir(dirname(exclude), { recursive: true });
  const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
  await appendFile(exclude, `${prefix}${missing.join("\n")}\n`, "utf8");
}

export async function createProjectWorktree(input: {
  projectRoot: string;
  base: string;
  branch: string;
  role: string;
}): Promise<{ directory: string }> {
  const projectRoot = resolve(input.projectRoot);
  const directory = worktreePath(projectRoot, input.role);
  assertProjectLocal(projectRoot, directory);
  await mkdir(dirname(directory), { recursive: true });
  await ensureGitExclude(projectRoot);

  const branchExists = await git(projectRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${input.branch}`,
  ]).then(
    () => true,
    () => false,
  );

  const args = branchExists
    ? ["worktree", "add", directory, input.branch]
    : ["worktree", "add", "-b", input.branch, directory, input.base];
  await git(projectRoot, args);
  return { directory };
}
