import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  commitsAhead,
  currentBranch,
  isClean,
  mergeNoFf,
  runCommand,
} from "../src/git.js";

const roots: string[] = [];

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-git-"));
  roots.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  await writeFile(join(root, "base.txt"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("git helpers", () => {
  it("checks cleanliness and merges a role branch", async () => {
    const root = await repo();
    const base = await currentBranch(root);
    git(root, "checkout", "-qb", "team/backend");
    await writeFile(join(root, "api.txt"), "api\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "api");

    expect(await isClean(root)).toBe(true);
    expect(await commitsAhead(root, base)).toBe(1);
    expect(await currentBranch(root)).toBe("team/backend");

    git(root, "checkout", "-q", base);
    await mergeNoFf(root, "team/backend", "merge backend");
    expect(execFileSync("git", ["-C", root, "show", "HEAD:api.txt"], { encoding: "utf8" })).toBe(
      "api\n",
    );
  });

  it("reports dirty worktrees", async () => {
    const root = await repo();
    await writeFile(join(root, "dirty.txt"), "dirty\n");
    expect(await isClean(root)).toBe(false);
  });

  it("runs commands with a timeout", async () => {
    const root = await repo();
    const ok = await runCommand(root, "node -e \"process.stdout.write('ok')\"", 5_000);
    expect(ok.ok).toBe(true);
    expect(ok.stdout).toBe("ok");
    expect(ok.timedOut).toBe(false);
  });
});
