import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureProjectWorkspace,
  invalidateProjectWorkspaceCache,
  memoryPaths,
} from "../src/memory-store.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const originalPath = process.env.PATH;

async function git(root: string, args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", root, ...args], { encoding: "utf8" });
}

async function gitProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-perf-"));
  roots.push(root);
  await git(root, ["init", "-b", "master"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(join(root, "README.md"), "x\n", "utf8");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "init"]);
  return root;
}

afterEach(async () => {
  process.env.PATH = originalPath;
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("workspace ensure cache (PERF-01)", () => {
  it("reuses the ensured workspace without spawning git, and invalidates on missing files", async () => {
    const project = await gitProject();
    await ensureProjectWorkspace(project, "master");

    const fakeBin = join(project, "fake-bin");
    const counter = join(project, "git-calls.txt");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(
      join(fakeBin, "git"),
      `#!/bin/sh\necho call >> "${counter}"\nexit 1\n`,
      { mode: 0o755 },
    );

    process.env.PATH = fakeBin;
    await ensureProjectWorkspace(project, "master");
    expect(existsSync(counter)).toBe(false);

    // Invalidate explicitly (team-init/reload path).
    invalidateProjectWorkspaceCache(project);
    await ensureProjectWorkspace(project, "master");
    await expect(readFile(counter, "utf8")).resolves.toContain("call");

    // A missing managed file also forces the full path.
    await rm(join(project, "git-calls.txt"), { force: true });
    await rm(memoryPaths(project).team, { force: true });
    await ensureProjectWorkspace(project, "master");
    expect(await readFile(memoryPaths(project).team, "utf8")).toContain("# Team Memory");
    await expect(readFile(counter, "utf8")).resolves.toContain("call");
  });
});
