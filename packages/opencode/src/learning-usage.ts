import { appendFile, readFile, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertProjectLocal, ensurePrivateDir, nowIso } from "@oh-my-team/core";
import { assertNoSymlinkPath } from "./skill-files.js";
import { listSkills } from "./memory-store.js";

export const USAGE_MAX_LINES = 5_000;
export const USAGE_MAX_BYTES = 1024 * 1024;

export interface LearningUsageEvent {
  version: 1;
  at: string;
  role: string;
  kind: "skill";
  id: string;
  event: "read" | "promote" | "success" | "failure" | "helpful" | "harmful";
  sessionID?: string;
}

const ROLE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function checkUsageRole(role: string): void {
  if (!ROLE_PATTERN.test(role) || role === "." || role === "..") {
    throw new Error(`invalid usage role: ${role}`);
  }
}

export function usagePath(root: string, role: string): string {
  checkUsageRole(role);
  return join(root, ".oh-my-team", "agents", role, "learning", "usage.jsonl");
}

export function usageArchiveDir(root: string, role: string): string {
  checkUsageRole(role);
  return join(root, ".oh-my-team", "agents", role, "learning", "usage-archive");
}

async function assertUsagePath(root: string, path: string): Promise<void> {
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
}

const appendLocks = new Map<string, Promise<void>>();
const lineCounts = new Map<
  string,
  { size: number; mtimeMs: number; lines: number }
>();

async function withUsageLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = appendLocks.get(key) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  appendLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (appendLocks.get(key) === tail) appendLocks.delete(key);
  }
}

async function countLines(path: string): Promise<number> {
  const text = await readFile(path, "utf8");
  return text.split("\n").filter((line) => line.trim()).length;
}

async function rotateUsage(root: string, role: string, path: string): Promise<void> {
  const dir = usageArchiveDir(root, role);
  await assertUsagePath(root, dir);
  await ensurePrivateDir(dir);
  const stamp = nowIso().replace(/[:.]/g, "-");
  const suffix = Math.random().toString(16).slice(2, 6);
  const target = join(dir, `usage-${stamp}-${suffix}.jsonl`);
  await assertUsagePath(root, target);
  await rename(path, target);
  lineCounts.delete(path);
}

async function rotateIfNeeded(
  root: string,
  role: string,
  path: string,
  nextBytes: number,
): Promise<{ rotated: boolean; previousLines: number }> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    lineCounts.delete(path);
    return { rotated: false, previousLines: 0 };
  }
  let counter = lineCounts.get(path);
  if (!counter || counter.size !== info.size || counter.mtimeMs !== info.mtimeMs) {
    counter = {
      size: info.size,
      mtimeMs: info.mtimeMs,
      lines: await countLines(path),
    };
    lineCounts.set(path, counter);
  }
  if (counter.lines >= USAGE_MAX_LINES || counter.size + nextBytes > USAGE_MAX_BYTES) {
    await rotateUsage(root, role, path);
    return { rotated: true, previousLines: 0 };
  }
  return { rotated: false, previousLines: counter.lines };
}

/** Test/diagnostic helper: reset in-memory rotation bookkeeping. */
export function clearUsageRotationCache(): void {
  appendLocks.clear();
  lineCounts.clear();
}

export async function appendUsage(
  root: string,
  role: string,
  event: Omit<LearningUsageEvent, "version" | "at" | "role">,
): Promise<void> {
  const path = usagePath(root, role);
  const line: LearningUsageEvent = {
    version: 1,
    at: nowIso(),
    role,
    ...event,
  };
  const text = `${JSON.stringify(line)}\n`;
  const bytes = Buffer.byteLength(text);
  await assertUsagePath(root, path);
  await withUsageLock(path, async () => {
    await ensurePrivateDir(dirname(path));
    const rotation = await rotateIfNeeded(root, role, path, bytes);
    await appendFile(path, text, { encoding: "utf8", mode: 0o600 });
    const info = await stat(path);
    lineCounts.set(path, {
      size: info.size,
      mtimeMs: info.mtimeMs,
      lines: rotation.previousLines + 1,
    });
  });
}

/**
 * Record a task/verification/feedback outcome for active skills.
 * With a sessionID, only skills already read in that session are updated;
 * otherwise every active skill of the role receives the event.
 */
export async function recordSkillOutcome(
  root: string,
  role: string,
  event: "success" | "failure" | "helpful" | "harmful",
  options: { skillID?: string; sessionID?: string; onlyRead?: boolean } = {},
): Promise<string[]> {
  let skills = await listSkills(root, role);
  if (options.skillID) skills = skills.filter((skill) => skill.id === options.skillID);
  else if (options.sessionID) {
    const used = new Set(
      (await readUsage(root, role))
        .filter((item) => item.event === "read" && item.sessionID === options.sessionID)
        .map((item) => item.id),
    );
    if (used.size === 0 && options.onlyRead) return [];
    if (used.size > 0) skills = skills.filter((skill) => used.has(skill.id));
  } else if (options.onlyRead) {
    return [];
  }
  for (const skill of skills) {
    await appendUsage(root, role, {
      kind: "skill",
      id: skill.id,
      event,
      ...(options.sessionID ? { sessionID: options.sessionID } : {}),
    });
  }
  return skills.map((skill) => skill.id);
}

export async function readUsage(root: string, role: string): Promise<LearningUsageEvent[]> {
  const path = usagePath(root, role);
  await assertUsagePath(root, path);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const events: LearningUsageEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as LearningUsageEvent;
      if (
        value?.version === 1 &&
        typeof value.at === "string" &&
        typeof value.id === "string" &&
        typeof value.event === "string"
      ) {
        events.push({ ...value, role });
      }
    } catch {
      // Ignore a torn line; usage is advisory.
    }
  }
  return events;
}
