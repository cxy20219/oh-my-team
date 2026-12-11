import { execFile } from "node:child_process";
import { mkdir, readFile, appendFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  assertProjectLocal,
  ensurePrivateDir,
  teamRoot,
  worktreesDir,
} from "./state.js";

const execFileAsync = promisify(execFile);

// A role becomes one directory entry directly under worktrees/. Keep it to a
// single portable path component so "." / "..", separators and absolute paths
// can never escape that directory.
const ROLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertValidWorktreeRole(role: string): string {
  if (typeof role !== "string" || role.length === 0) {
    throw new Error("worktree role is required");
  }
  if (role === "." || role === "..") {
    throw new Error(`invalid worktree role: ${role}`);
  }
  if (
    role.includes("/") ||
    role.includes("\\") ||
    isAbsolute(role) ||
    !ROLE_PATTERN.test(role)
  ) {
    throw new Error(`invalid worktree role: ${JSON.stringify(role)}`);
  }
  return role;
}

export function worktreePath(projectRoot: string, role: string): string {
  assertValidWorktreeRole(role);
  const directory = join(worktreesDir(projectRoot), role);
  const rel = relative(resolve(worktreesDir(projectRoot)), resolve(directory));
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    rel.includes("/") ||
    rel.includes("\\")
  ) {
    throw new Error(`worktree path escapes ${worktreesDir(projectRoot)}: ${role}`);
  }
  return directory;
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
  const worktrees = resolve(worktreesDir(projectRoot));
  const rel = relative(worktrees, resolve(directory));
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    rel.includes("/") ||
    rel.includes("\\")
  ) {
    throw new Error(`refusing worktree outside ${worktrees}: ${directory}`);
  }
  await ensurePrivateDir(teamRoot(projectRoot));
  await ensurePrivateDir(dirname(directory));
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
