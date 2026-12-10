import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

function errorText(error: unknown): string {
  if (error && typeof error === "object") {
    const value = error as { stderr?: string; stdout?: string; message?: string };
    return value.stderr?.trim() || value.stdout?.trim() || value.message || String(error);
  }
  return String(error);
}

export async function git(directory: string, args: string[]): Promise<string> {
  try {
    const result = await execFileAsync("git", ["-C", directory, ...args], {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return result.stdout.trim();
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${errorText(error)}`);
  }
}

export async function isClean(directory: string): Promise<boolean> {
  return (await git(directory, ["status", "--porcelain"])) === "";
}

export async function currentBranch(directory: string): Promise<string> {
  return git(directory, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export async function commitsAhead(directory: string, base: string): Promise<number> {
  const value = await git(directory, ["rev-list", "--count", `${base}..HEAD`]);
  return Number.parseInt(value, 10);
}

export async function mergeNoFf(
  projectRoot: string,
  branch: string,
  message: string,
): Promise<void> {
  try {
    await git(projectRoot, ["merge", "--no-ff", branch, "-m", message]);
  } catch (error) {
    try {
      await git(projectRoot, ["merge", "--abort"]);
    } catch {
      // The merge may have failed before creating a MERGE_HEAD.
    }
    throw error;
  }
}

export async function removeWorktree(
  projectRoot: string,
  directory: string,
  force: boolean,
): Promise<void> {
  await git(projectRoot, [
    "worktree",
    "remove",
    ...(force ? ["--force"] : []),
    directory,
  ]);
}

export async function deleteBranch(
  projectRoot: string,
  branch: string,
  force: boolean,
): Promise<void> {
  await git(projectRoot, ["branch", force ? "-D" : "-d", branch]);
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export async function runCommand(
  cwd: string,
  command: string,
  timeoutMs = 300_000,
): Promise<CommandResult> {
  try {
    const result = await execAsync(command, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      encoding: "utf8",
    });
    return { ok: true, stdout: result.stdout, stderr: result.stderr, timedOut: false };
  } catch (error) {
    const value = error as {
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      signal?: string;
      message?: string;
    };
    return {
      ok: false,
      stdout: value.stdout ?? "",
      stderr: value.stderr ?? value.message ?? String(error),
      timedOut: value.killed === true || value.signal === "SIGTERM",
    };
  }
}
