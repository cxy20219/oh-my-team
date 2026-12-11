import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearGitEvidenceCache, gitEvidence } from "../src/bounded-output.js";

const roots: string[] = [];
const originalPath = process.env.PATH;

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-git-evidence-"));
  roots.push(value);
  return value;
}

async function fakeGit(project: string, options: { failHead?: boolean } = {}): Promise<string> {
  const bin = join(project, "fake-bin");
  const calls = join(project, "git-calls.txt");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh
echo "$*" >> "${calls}"
${options.failHead ? 'case "$*" in *"rev-parse HEAD"*) exit 1;; esac' : ""}
sleep 0.02
case "$*" in
  *"rev-parse HEAD"*) echo "0123456789abcdef";;
  *"rev-list --count"*) echo 3;;
  *"log --oneline"*) echo "abc1234 test commit";;
  *"diff --stat"*) echo "file.txt | 1 +";;
  *) exit 0;;
esac
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${originalPath}`;
  return calls;
}

afterEach(async () => {
  clearGitEvidenceCache();
  process.env.PATH = originalPath;
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("git evidence cache (H1)", () => {
  it("runs HEAD plus evidence in parallel once and serves the next call from cache", async () => {
    const project = await root();
    const calls = await fakeGit(project);

    const first = await gitEvidence(project, "main..HEAD", { includeLog: true });
    expect(first).toEqual({
      commits: 3,
      log: "abc1234 test commit",
      stat: "file.txt | 1 +",
    });
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(4);

    const started = Date.now();
    const second = await gitEvidence(project, "main..HEAD", { includeLog: true });
    expect(second).toEqual(first);
    expect(Date.now() - started).toBeLessThan(50);
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(4);
  });

  it("falls back to uncached evidence when the HEAD lookup fails", async () => {
    const project = await root();
    await fakeGit(project, { failHead: true });
    const result = await gitEvidence(project, "main..HEAD", { includeLog: true });
    expect(result).toEqual({
      commits: 3,
      log: "abc1234 test commit",
      stat: "file.txt | 1 +",
    });
  });
});
