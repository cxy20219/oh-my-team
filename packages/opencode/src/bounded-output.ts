import { realpath } from "node:fs/promises";
import { git } from "./git.js";

export const TOOL_OUTPUT_MAX_CHARS = 24_000;
export const GIT_LOG_MAX_LINES = 20;
export const GIT_STAT_MAX_LINES = 100;
export const GIT_STAT_MAX_BYTES = 8_000;
export const GIT_EVIDENCE_TTL_MS = 5_000;
/** Maximum concurrent git subprocesses for evidence gathering. */
export const GIT_EVIDENCE_CONCURRENCY = 4;

let activeGit = 0;
const gitWaiters: Array<() => void> = [];

async function acquireGitSlot(): Promise<void> {
  if (activeGit < GIT_EVIDENCE_CONCURRENCY) {
    activeGit += 1;
    return;
  }
  await new Promise<void>((resolve) => gitWaiters.push(resolve));
}

function releaseGitSlot(): void {
  const next = gitWaiters.shift();
  if (next) next();
  else activeGit = Math.max(0, activeGit - 1);
}

async function gitLimited(directory: string, args: string[]): Promise<string> {
  await acquireGitSlot();
  try {
    return await git(directory, args);
  } finally {
    releaseGitSlot();
  }
}

export interface GitEvidence {
  commits: number;
  log: string;
  stat: string;
}

const evidenceCache = new Map<
  string,
  { expires: number; value: GitEvidence }
>();
const MAX_GIT_CACHE_ENTRIES = 256;

function cacheSet<T>(map: Map<string, { expires: number; value: T }>, key: string, value: T, now: number): void {
  if (map.size >= MAX_GIT_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { expires: now + GIT_EVIDENCE_TTL_MS, value });
}

/** Test/diagnostic helper: drop cached git evidence. */
export function clearGitEvidenceCache(): void {
  evidenceCache.clear();
}

async function headOf(directory: string): Promise<string | undefined> {
  try {
    return await gitLimited(directory, ["rev-parse", "HEAD"]);
  } catch {
    return undefined;
  }
}

async function computeEvidence(
  directory: string,
  range: string,
  includeLog: boolean,
): Promise<GitEvidence> {
  const [commits, log, stat] = await Promise.all([
    countCommits(directory, range),
    includeLog ? recentCommits(directory, range) : Promise.resolve(""),
    diffstat(directory, range),
  ]);
  return { commits, log, stat };
}

/**
 * Git evidence for a role with a short TTL. The key is
 * realpath + range + HEAD sha, so a new commit or checkout invalidates it even
 * inside the TTL. Cache/HEAD failures fall back to uncached commands and never
 * change the result shape.
 */
export async function gitEvidence(
  directory: string,
  range: string,
  options: { includeLog?: boolean } = {},
): Promise<GitEvidence> {
  const includeLog = options.includeLog !== false;
  const now = Date.now();
  let real: string | undefined;
  let head: string | undefined;
  try {
    real = await realpath(directory);
    head = await headOf(directory);
  } catch {
    real = undefined;
    head = undefined;
  }
  if (real && head) {
    const key = `${real}|${range}|${head}|${includeLog ? "log" : "short"}`;
    const hit = evidenceCache.get(key);
    if (hit && hit.expires > now) return hit.value;
    const value = await computeEvidence(directory, range, includeLog);
    cacheSet(evidenceCache, key, value, now);
    return value;
  }
  return computeEvidence(directory, range, includeLog);
}

export function clipText(
  text: string,
  max = TOOL_OUTPUT_MAX_CHARS,
  label = "truncated",
): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[${label}: ${text.length - max} of ${text.length} chars omitted]`;
}

export function clipLines(
  text: string,
  maxLines = GIT_STAT_MAX_LINES,
  maxBytes = GIT_STAT_MAX_BYTES,
): string {
  if (!text) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineBytes = Buffer.byteLength(line) + (kept.length > 0 ? 1 : 0);
    if (kept.length >= maxLines || bytes + lineBytes > maxBytes) {
      return `${kept.join("\n")}\n...[truncated: ${lines.length - index} lines omitted]`;
    }
    kept.push(line);
    bytes += lineBytes;
  }
  return text;
}

export async function recentCommits(
  directory: string,
  range: string,
): Promise<string> {
  const text = await gitLimited(directory, [
    "log",
    "--oneline",
    "-n",
    String(GIT_LOG_MAX_LINES),
    range,
  ]);
  return clipLines(text, GIT_LOG_MAX_LINES, GIT_STAT_MAX_BYTES);
}

export async function diffstat(
  directory: string,
  range: string,
): Promise<string> {
  const text = await gitLimited(directory, [
    "diff",
    "--stat",
    "--stat-count",
    String(GIT_STAT_MAX_LINES),
    range,
  ]);
  return clipLines(text, GIT_STAT_MAX_LINES, GIT_STAT_MAX_BYTES);
}

export async function countCommits(
  directory: string,
  range: string,
): Promise<number> {
  const value = await gitLimited(directory, ["rev-list", "--count", range]);
  const count = Number.parseInt(value, 10);
  if (!Number.isFinite(count)) throw new Error(`invalid commit count: ${value}`);
  return count;
}
