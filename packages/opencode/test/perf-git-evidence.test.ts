import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearGitEvidenceCache,
  gitEvidence,
  GIT_EVIDENCE_CONCURRENCY,
} from "../src/bounded-output.js";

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
  it("runs evidence in parallel once and reuses it while still checking HEAD", async () => {
    const project = await root();
    const calls = await fakeGit(project);

    const first = await gitEvidence(project, "main..HEAD", { includeLog: true });
    expect(first).toEqual({
      commits: 3,
      log: "abc1234 test commit",
      stat: "file.txt | 1 +",
    });
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(4);

    const second = await gitEvidence(project, "main..HEAD", { includeLog: true });
    expect(second).toEqual(first);
    // The TTL cache skips count/log/stat; HEAD is re-read so a new commit
    // immediately changes the cache key.
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(5);
  });

  it("invalidates the evidence cache when HEAD changes inside the TTL", async () => {
    const project = await root();
    const bin = join(project, "fake-bin");
    const calls = join(project, "git-calls.txt");
    await mkdir(bin, { recursive: true });
    await writeFile(join(project, "head.txt"), "aaaa\n");
    await writeFile(join(project, "count.txt"), "3\n");
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in
  *"rev-parse HEAD"*) cat "${join(project, "head.txt")}";;
  *"rev-list --count"*) cat "${join(project, "count.txt")}";;
  *"log --oneline"*) echo "abc1234 test commit";;
  *"diff --stat"*) echo "file.txt | 1 +";;
  *) exit 0;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${originalPath}`;

    expect((await gitEvidence(project, "main..HEAD", { includeLog: true })).commits).toBe(3);
    await writeFile(join(project, "head.txt"), "bbbb\n");
    await writeFile(join(project, "count.txt"), "4\n");
    expect((await gitEvidence(project, "main..HEAD", { includeLog: true })).commits).toBe(4);
  });

  it("limits concurrent git subprocesses while keeping results ordered", async () => {
    const project = await root();
    const bin = join(project, "fake-bin");
    const running = join(project, "fake-running");
    const maxima = join(project, "max.txt");
    await mkdir(bin, { recursive: true });
    await mkdir(running, { recursive: true });
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
touch "${running}/$$"
count=$(ls "${running}" | wc -l | tr -d ' ')
echo "$count" >> "${maxima}"
sleep 0.02
case "$*" in
  *"rev-parse HEAD"*) echo "0123456789abcdef";;
  *"rev-list --count"*) echo 3;;
  *"log --oneline"*) echo "abc1234 test commit";;
  *"diff --stat"*) echo "file.txt | 1 +";;
  *) exit 0;;
esac
rm -f "${running}/$$"
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${originalPath}`;
    const dirs = await Promise.all(
      Array.from({ length: 10 }, async (_, index) => {
        const dir = join(project, `dir-${index}`);
        await mkdir(dir, { recursive: true });
        return dir;
      }),
    );

    const results = await Promise.all(
      dirs.map((dir) => gitEvidence(dir, "main..HEAD", { includeLog: true })),
    );
    expect(results.every((result) => result.commits === 3)).toBe(true);
    const observed = (await readFile(maxima, "utf8"))
      .trim()
      .split("\n")
      .map((line) => Number.parseInt(line, 10))
      .filter(Number.isFinite);
    expect(Math.max(...observed)).toBeLessThanOrEqual(GIT_EVIDENCE_CONCURRENCY);
    expect(Math.max(...observed)).toBeGreaterThan(1);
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
