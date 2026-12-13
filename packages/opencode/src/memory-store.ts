import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { containsSecretText } from "./secret-patterns.js";
import {
  defaultBasePrompt,
  defaultRolePrompt,
  defaultTeamRules,
  roleBaseFile,
  rolePromptFile,
  teamRulesFile,
} from "./prompts.js";
import {
  applyMemoryOps,
  assertTopicLimits,
  assertProjectLocal,
  createTeamState,
  ensureGitExclude,
  ensurePrivateDir,
  memoryLimit,
  memoryUsage,
  nowIso,
  hasConflictMarkers,
  parseMemory,
  planOverflow,
  readTeamState,
  renderMemoryFile,
  type MemoryEntry,
  type MemoryOp,
  type MemoryScope,
  writePrivateFile,
  writeTeamState,
} from "@oh-my-team/core";
import { currentBranch } from "./git.js";
import { ensureProjectInfo } from "./project-store.js";
import { assertNoSymlinkPath, parseSkillResourcePath } from "./skill-files.js";
import { log } from "./logger.js";

export const TEAM_MEMORY_FILE = "memory/team.md";
const META = "memory/meta";
const MEMORY_PENDING_MAX_BYTES = 64 * 1024;
const MEMORY_ROLE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export interface MemoryPaths {
  root: string;
  team: string;
  meta: string;
  journal: string;
  pending: string;
  queue: string;
  reviewed: string;
  revisions: string;
  tidy: string;
  snapshots: string;
  archive: string;
}

export interface MemoryCompaction {
  version: 1;
  at: string;
  mode: "remove" | "overwrite" | "skip";
  beforeEntries: number;
  beforeChars: number;
  afterEntries: number;
  afterChars: number;
  removed?: number;
  reason?: string;
}

export interface MemorySnapshot {
  teamRevision: number;
  agentRevision?: number;
  nextSeq: number;
  updatedAt: string;
  teamEntries?: MemoryEntry[];
  agentEntries?: MemoryEntry[];
  teamHash?: string;
  agentHash?: string;
  skillsHash?: string;
  /** Last user message for which automatic topic recall was evaluated. */
  recallMessageID?: string;
  recallQueryHash?: string;
  compaction?: MemoryCompaction;
}

export interface MemoryQueueItem {
  id: string;
  scope: string;
  reason: "overflow" | "review" | "tidy";
  priority: number;
  attempts: number;
  nextRunAt: string;
  status: "pending" | "running" | "failed";
  createdAt: string;
  updatedAt: string;
  /** Token written by the claimant; commits must present the same token. */
  claim?: string;
}

export interface MemoryBatch {
  batch: string;
  scope: string;
  time: string;
  before: MemoryEntry[];
  after: MemoryEntry[];
  removed: MemoryEntry[];
  /** All entries that left the live memory in this write, deduped by id. */
  retired?: MemoryEntry[];
  retiredCount?: number;
}

export interface MemoryArchiveEntry extends MemoryEntry {
  archivedAt?: string;
  reason?: string;
}

function batchDir(root: string, scope: MemoryScope): string {
  return join(memoryPaths(root).meta, "tidy", scopeKey(scope).replaceAll(":", "-"));
}

export async function readBatches(
  root: string,
  scope: MemoryScope,
): Promise<MemoryBatch[]> {
  const dir = batchDir(root, scope);
  checkRoot(root, dir);
  const files = await listFiles(dir);
  const batches: MemoryBatch[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const value = await readJson<MemoryBatch | undefined>(join(dir, file), undefined);
    if (value?.batch && Array.isArray(value.before) && Array.isArray(value.after)) {
      batches.push(value);
    }
  }
  return batches.sort((a, b) => b.time.localeCompare(a.time));
}

export async function undoTidy(
  root: string,
  scope: MemoryScope,
  batchID?: string,
): Promise<{ revision: number; batch: string }> {
  const projectRoot = resolve(root);
  const batches = await readBatches(projectRoot, scope);
  const batch = batchID ? batches.find((item) => item.batch === batchID) : batches[0];
  if (!batch) throw new Error("no tidy batch to undo");
  const current = await readEntries(projectRoot, scope);
  if (JSON.stringify(current) !== JSON.stringify(batch.after)) {
    throw new Error("memory changed since that tidy; cannot undo as a whole");
  }
  const result = await writeMemory(projectRoot, scope, batch.before, {
    by: "user",
    op: "undo",
    before: current,
    reason: "undo",
  });
  return { revision: result.revision, batch: batch.batch };
}

export interface SkillInfo {
  id: string;
  title?: string;
  description?: string;
  path: string;
  status?: "active" | "candidate" | "retired";
  trigger?: string[];
  keywords?: string[];
  confidence?: number;
  source?: string;
  [key: string]: unknown;
}

/** SELF-02 read-path limits for skills.json and SKILL.md. */
export const SKILLS_FILE_MAX_BYTES = 256 * 1024;
export const SKILLS_MAX_ENTRIES = 100;
export const SKILL_ACTIVE_MAX = { agent: 20, team: 50 } as const;
export const SKILL_ACTIVE_CHARS = { agent: 20_000, team: 50_000 } as const;
export const SKILL_BODY_MAX = 4_000;
export const SKILL_READ_MAX_BYTES = 256 * 1024;

const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SKILL_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const ensureLocks = new Map<string, Promise<void>>();
const writeLocks = new Map<string, Promise<void>>();
const projectLocks = new Map<string, Promise<void>>();
/** projectRoot -> last observed state.json mtime. */
const ensuredWorkspaces = new Map<string, number>();
const ensuredAgents = new Set<string>();

/** Invalidate caches after team-init, reload, or a detected missing file. */
export function invalidateProjectWorkspaceCache(root?: string): void {
  if (root === undefined) {
    ensuredWorkspaces.clear();
    ensuredAgents.clear();
    return;
  }
  const projectRoot = resolve(root);
  ensuredWorkspaces.delete(projectRoot);
  const prefix = `${projectRoot}:`;
  for (const key of ensuredAgents) {
    if (key.startsWith(prefix)) ensuredAgents.delete(key);
  }
}

/** Test/diagnostic helper for per-project lock-map retention. */
export function memoryLockCount(): number {
  return ensureLocks.size + writeLocks.size + projectLocks.size;
}

function projectWorkspaceReady(root: string): boolean {
  const paths = memoryPaths(root);
  return [
    paths.root,
    paths.team,
    paths.queue,
    paths.meta,
    join(paths.root, "project.json"),
    join(paths.root, "agents", "chief", "memory.md"),
    join(paths.root, "state.json"),
  ].every((path) => existsSync(path));
}

function agentWorkspaceReady(root: string, role: string): boolean {
  const dir = roleDir(root, role);
  return [
    dir,
    join(dir, "skills"),
    join(dir, "archive"),
    join(dir, "memory.md"),
    join(dir, "skills.json"),
    join(dir, "prompt.md"),
    roleBaseFile(root),
    teamRulesFile(root),
  ].every((path) => existsSync(path));
}

/**
 * Project-wide serialization for maintenance metadata (queue/reviewed/tidy).
 * Generation can happen outside this lock, but every read-modify-write of the
 * metadata files must run inside it.
 */
export function withMemoryProjectLock<T>(
  root: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = resolve(root);
  const previous = projectLocks.get(key) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  projectLocks.set(key, tail);
  return run.finally(() => {
    if (projectLocks.get(key) === tail) projectLocks.delete(key);
  });
}

function lock<T>(
  map: Map<string, Promise<void>>,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = map.get(key) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  map.set(key, tail);
  return run.finally(() => {
    if (map.get(key) === tail) map.delete(key);
  });
}

export function scopeKey(scope: MemoryScope): string {
  return scope.kind === "team" ? "team" : `agent:${scope.role ?? "unknown"}`;
}

export function roleDir(root: string, role: string): string {
  return join(root, ".oh-my-team", "agents", role);
}

export function memoryPaths(root: string): MemoryPaths {
  const base = join(root, ".oh-my-team");
  const meta = join(base, META);
  return {
    root: base,
    team: join(base, TEAM_MEMORY_FILE),
    meta,
    journal: join(meta, "journal.jsonl"),
    pending: join(meta, "pending.json"),
    queue: join(meta, "queue.json"),
    reviewed: join(meta, "reviewed.json"),
    revisions: join(meta, "revisions.json"),
    tidy: join(meta, "tidy.json"),
    snapshots: join(meta, "snapshots"),
    archive: join(base, "memory", "archive"),
  };
}

export function memoryFile(root: string, scope: MemoryScope): string {
  const paths = memoryPaths(root);
  if (scope.kind === "team") return paths.team;
  return join(roleDir(root, scope.role ?? "unknown"), "memory.md");
}

function archiveDir(root: string, scope: MemoryScope): string {
  return scope.kind === "team"
    ? join(memoryPaths(root).archive, "team")
    : join(roleDir(root, scope.role ?? "unknown"), "archive");
}

function retiredEntries(
  before: MemoryEntry[],
  after: MemoryEntry[],
  overflow: MemoryEntry[],
): MemoryEntry[] {
  const next = new Map(after.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const retired: MemoryEntry[] = [];
  const add = (entry: MemoryEntry) => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    retired.push(entry);
  };
  for (const entry of before) {
    const current = next.get(entry.id);
    if (!current || current.text !== entry.text) add(entry);
  }
  for (const entry of overflow) add(entry);
  return retired;
}

async function appendArchive(
  root: string,
  scope: MemoryScope,
  retired: MemoryEntry[],
  reason: string,
): Promise<void> {
  if (retired.length === 0) return;
  const dir = archiveDir(root, scope);
  checkRoot(root, dir);
  await assertNoSymlinkPath(root, dir);
  await ensurePrivateDir(dir);
  const path = join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
  checkRoot(root, path);
  await assertNoSymlinkPath(root, path);
  const archivedAt = nowIso();
  await appendFile(
    path,
    `${retired
      .map((entry) => JSON.stringify({ ...entry, archivedAt, reason }))
      .join("\n")}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await chmod(path, 0o600).catch(() => undefined);
}

function pendingHash(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

async function atomicWrite(root: string, path: string, text: string): Promise<void> {
  const target = resolve(root, path);
  assertProjectLocal(root, target);
  await assertNoSymlinkPath(root, target);
  await ensurePrivateDir(dirname(target));
  const tmp = `${target}.${randomUUID()}.tmp`;
  await writePrivateFile(tmp, text);
  await rename(tmp, target);
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(root: string, path: string, value: unknown): Promise<void> {
  await atomicWrite(root, path, `${JSON.stringify(value, null, 2)}\n`);
}

function checkRoot(root: string, path: string): void {
  assertProjectLocal(root, path);
}

async function appendJournal(
  root: string,
  row: Record<string, unknown>,
): Promise<void> {
  const path = memoryPaths(root).journal;
  checkRoot(root, path);
  await assertNoSymlinkPath(root, path);
  await ensurePrivateDir(dirname(path));
  await appendFile(path, `${JSON.stringify(row)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(path, 0o600).catch(() => undefined);
}

export async function readRevisions(
  root: string,
): Promise<Record<string, number>> {
  return readJson<Record<string, number>>(memoryPaths(root).revisions, {});
}

export async function revisionOf(
  root: string,
  scope: MemoryScope,
): Promise<number> {
  return (await readRevisions(root))[scopeKey(scope)] ?? 0;
}

async function bumpRevision(
  root: string,
  scope: MemoryScope,
): Promise<number> {
  const revisions = await readRevisions(root);
  const key = scopeKey(scope);
  revisions[key] = (revisions[key] ?? 0) + 1;
  await writeJson(root, memoryPaths(root).revisions, revisions);
  return revisions[key]!;
}

export async function ensureProjectWorkspace(
  root: string,
  base?: string,
): Promise<boolean> {
  const projectRoot = resolve(root);
  const cachedStamp = ensuredWorkspaces.get(projectRoot);
  if (cachedStamp !== undefined && projectWorkspaceReady(projectRoot)) {
    try {
      const current = (await stat(join(projectRoot, ".oh-my-team", "state.json"))).mtimeMs;
      if (current === cachedStamp) return false;
      // State changed (often on every event); one read catches corruption
      // without redoing mkdir/git work on the request hot path.
      await readTeamState(projectRoot);
      ensuredWorkspaces.set(projectRoot, current);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        ensuredWorkspaces.delete(projectRoot);
      } else {
        log(projectRoot, "ERROR", "team state read failed", undefined, error);
        throw error;
      }
    }
  }
  return lock(ensureLocks, projectRoot, async () => {
    const paths = memoryPaths(projectRoot);
    checkRoot(projectRoot, paths.root);
    checkRoot(projectRoot, join(paths.root, "memory"));
    checkRoot(projectRoot, paths.meta);
    checkRoot(projectRoot, paths.archive);
    const created = !existsSync(paths.root);
    await ensurePrivateDir(paths.root);
    await ensurePrivateDir(join(paths.root, "memory"));
    await ensurePrivateDir(paths.meta);
    await ensurePrivateDir(join(paths.meta, "snapshots"));
    await ensurePrivateDir(join(paths.meta, "tidy"));
    await ensurePrivateDir(paths.archive);
    for (const file of [paths.team, paths.journal, paths.queue, paths.reviewed, paths.revisions, paths.tidy]) {
      checkRoot(projectRoot, file);
      if (!existsSync(file)) {
        await writePrivateFile(
          file,
          file === paths.team
            ? "# Team Memory\n"
            : file === paths.journal
              ? ""
              : file === paths.queue
                ? "[]\n"
                : "{}\n",
        );
      }
    }
    await ensureAgentWorkspace(projectRoot, "chief");
    let state;
    try {
      state = await readTeamState(projectRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        log(projectRoot, "ERROR", "team state read failed", undefined, error);
        throw error;
      }
    }
    if (!state) {
      const branch = await currentBranch(projectRoot).catch(() => "main");
      await writeTeamState(projectRoot, createTeamState(projectRoot, branch));
    }
    await ensureProjectInfo(projectRoot, base);
    try {
      await ensureGitExclude(projectRoot, [".oh-my-team/"]);
    } catch {
      // project may not be a git repository
    }
    ensuredWorkspaces.set(
      projectRoot,
      (await stat(join(projectRoot, ".oh-my-team", "state.json"))).mtimeMs,
    );
    return created;
  });
}

export async function ensureAgentWorkspace(
  root: string,
  role: string,
  prompt?: string,
): Promise<void> {
  const projectRoot = resolve(root);
  const key = `${projectRoot}:${role}`;
  if (!prompt?.trim() && ensuredAgents.has(key) && agentWorkspaceReady(projectRoot, role)) {
    return;
  }
  return lock(ensureLocks, key, async () => {
    const dir = roleDir(projectRoot, role);
    checkRoot(projectRoot, dir);
    await ensurePrivateDir(dirname(dir));
    await ensurePrivateDir(dir);
    await ensurePrivateDir(join(dir, "skills"));
    await ensurePrivateDir(join(dir, "archive"));
    for (const [file, content] of [
      [roleBaseFile(projectRoot), defaultBasePrompt()],
      [teamRulesFile(projectRoot), defaultTeamRules()],
    ] as const) {
      checkRoot(projectRoot, file);
      if (!existsSync(file)) await writePrivateFile(file, content);
    }
    const memory = join(dir, "memory.md");
    checkRoot(projectRoot, memory);
    if (!existsSync(memory)) {
      await writePrivateFile(memory, `# Agent Memory: ${role}\n`);
    }
    const skills = join(dir, "skills.json");
    checkRoot(projectRoot, skills);
    if (!existsSync(skills)) {
      await writePrivateFile(skills, `${JSON.stringify({ skills: [] }, null, 2)}\n`);
    }
    const promptFile = rolePromptFile(projectRoot, role);
    const content = prompt?.trim() ? `${prompt.trim()}\n` : defaultRolePrompt(role);
    if (prompt?.trim() || !existsSync(promptFile)) {
      const current = existsSync(promptFile)
        ? await readFile(promptFile, "utf8")
        : undefined;
      if (current !== content) {
        await writePrivateFile(promptFile, content);
      }
    }
    ensuredAgents.add(key);
  });
}

export async function readEntries(
  root: string,
  scope: MemoryScope,
): Promise<MemoryEntry[]> {
  const path = memoryFile(root, scope);
  checkRoot(root, path);
  await assertNoSymlinkPath(root, path);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    // Permission/IO errors must never look like an empty memory: the next write
    // would otherwise replace the unreadable file with only the new entries.
    log(root, "ERROR", "memory read failed", { path, scope: scopeKey(scope) }, error);
    throw error;
  }
  if (hasConflictMarkers(text)) {
    const error = new Error(
      `memory ${path} contains git conflict markers; resolve before continuing`,
    );
    log(root, "ERROR", "memory has conflict markers", { path }, error);
    throw error;
  }
  try {
    return parseMemory(text);
  } catch (error) {
    log(root, "ERROR", "memory parse failed", { path, scope: scopeKey(scope) }, error);
    throw error;
  }
}

export async function readEntriesWithRevision(
  root: string,
  scope: MemoryScope,
): Promise<{ entries: MemoryEntry[]; revision: number }> {
  return {
    entries: await readEntries(root, scope),
    revision: await revisionOf(root, scope),
  };
}

export const MAX_SNAPSHOTS = 200;

export async function readSnapshot(
  root: string,
  sessionID: string,
): Promise<MemorySnapshot | undefined> {
  const path = join(memoryPaths(root).snapshots, `${sessionID}.json`);
  checkRoot(root, path);
  return readJson<MemorySnapshot | undefined>(path, undefined);
}

export async function deleteSnapshot(root: string, sessionID: string): Promise<void> {
  const path = join(memoryPaths(root).snapshots, `${sessionID}.json`);
  checkRoot(root, path);
  await rm(path, { force: true });
}

/** Keep the snapshot directory bounded by file count, oldest first. */
export async function pruneSnapshots(
  root: string,
  keep = MAX_SNAPSHOTS,
): Promise<number> {
  const dir = memoryPaths(root).snapshots;
  checkRoot(root, dir);
  let files: string[];
  try {
    files = (await readdir(dir)).filter((file) => file.endsWith(".json"));
  } catch {
    return 0;
  }
  if (files.length <= keep) return 0;
  const stats = await Promise.all(
    files.map(async (file) => {
      try {
        return { file, mtime: (await stat(join(dir, file))).mtimeMs };
      } catch {
        return { file, mtime: 0 };
      }
    }),
  );
  stats.sort((a, b) => a.mtime - b.mtime);
  const remove = stats.slice(0, Math.max(0, stats.length - keep));
  await Promise.all(remove.map((item) => rm(join(dir, item.file), { force: true })));
  return remove.length;
}

export async function writeSnapshot(
  root: string,
  sessionID: string,
  snapshot: MemorySnapshot,
): Promise<void> {
  const path = join(memoryPaths(root).snapshots, `${sessionID}.json`);
  checkRoot(root, path);
  await writeJson(root, path, snapshot);
  await pruneSnapshots(root);
}

async function writeMemoryUnlocked(
  projectRoot: string,
  scope: MemoryScope,
  entries: MemoryEntry[],
  options: {
    by: string;
    op: string;
    before?: MemoryEntry[];
    removed?: MemoryEntry[];
    reason?: string;
  },
): Promise<{ revision: number; usage: ReturnType<typeof memoryUsage>; retired: MemoryEntry[] }> {
  const key = scopeKey(scope);
  const before = options.before ?? (await readEntries(projectRoot, scope));
  const next = {
    entries,
    revision: (await revisionOf(projectRoot, scope)) + 1,
  };
  const path = memoryFile(projectRoot, scope);
  checkRoot(projectRoot, path);
  let fileBefore: string | null = null;
  try {
    fileBefore = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  const removed = options.removed ?? [];
  const retired = retiredEntries(before, next.entries, removed);
  const reason = options.reason ?? "overflow";
  let batchID: string | undefined;
  let batchPath: string | undefined;
  if (removed.length > 0 || (options.op === "tidy" && retired.length > 0)) {
    batchID = randomUUID();
    const batch: MemoryBatch = {
      batch: batchID,
      scope: key,
      time: nowIso(),
      before,
      after: next.entries,
      removed,
      retired,
      retiredCount: retired.length,
    };
    const dir = batchDir(projectRoot, scope);
    checkRoot(projectRoot, dir);
    await ensurePrivateDir(dir);
    batchPath = join(dir, `${batchID}.json`);
    await writeJson(projectRoot, batchPath, batch);
  }
  const afterText = renderMemoryFile(scope, next.entries, { escape: false });
  const pendingPath = memoryPaths(projectRoot).pending;
  const pending = {
    id: `${Date.now()}-${key}`,
    path: resolve(path),
    before: fileBefore,
    after: afterText,
    scope: key,
    beforeHash: fileBefore === null ? null : pendingHash(fileBefore),
    afterHash: pendingHash(afterText),
    size: Buffer.byteLength(afterText),
  };
  await writeJson(projectRoot, pendingPath, pending);
  try {
    // Archive before touching the live memory: a failed archive must leave the
    // old file intact instead of dropping entries that were never recorded.
    await appendArchive(projectRoot, scope, retired, reason);
  } catch (error) {
    await rm(pendingPath, { force: true });
    if (batchPath) await rm(batchPath, { force: true });
    throw error;
  }
  await atomicWrite(projectRoot, path, pending.after);
  await appendJournal(projectRoot, {
    id: pending.id,
    time: nowIso(),
    scope: key,
    op: options.op,
    by: options.by,
    revision: next.revision,
    beforeCount: before.length,
    afterCount: next.entries.length,
    removed: removed.map((entry) => entry.id),
    retired: retired.map((entry) => entry.id),
    retiredCount: retired.length,
  });
  await bumpRevision(projectRoot, scope);
  await rm(pendingPath, { force: true });
  return {
    revision: next.revision,
    usage: memoryUsage(next.entries, memoryLimit(scope)),
    retired,
  };
}

export async function writeMemory(
  root: string,
  scope: MemoryScope,
  entries: MemoryEntry[],
  options: {
    by: string;
    op: string;
    before?: MemoryEntry[];
    removed?: MemoryEntry[];
    reason?: string;
  },
): Promise<{ revision: number; usage: ReturnType<typeof memoryUsage>; retired: MemoryEntry[] }> {
  const projectRoot = resolve(root);
  return lock(writeLocks, `${projectRoot}:${scopeKey(scope)}`, () =>
    writeMemoryUnlocked(projectRoot, scope, entries, options),
  );
}

export async function mutateMemory(
  root: string,
  scope: MemoryScope,
  mutate: (entries: MemoryEntry[]) => { ops?: MemoryOp[]; reason?: string },
  by: string,
  options: { projectLockHeld?: boolean } = {},
): Promise<{
  entries: MemoryEntry[];
  revision: number;
  usage: ReturnType<typeof memoryUsage>;
  removed: MemoryEntry[];
  moved: MemoryEntry[];
  deduped: number;
  retired: MemoryEntry[];
}> {
  const projectRoot = resolve(root);
  const key = scopeKey(scope);
  const result = await lock(writeLocks, `${projectRoot}:${key}`, async () => {
    const before = await readEntries(projectRoot, scope);
    const action = mutate(before);
    const secretOp = (action.ops ?? []).find(
      (op) =>
        (op.op === "add" || op.op === "update") &&
        typeof op.text === "string" &&
        containsSecretText(op.text),
    );
    if (secretOp) {
      throw new Error("memory text looks like a secret; refusing to store it");
    }
    const applied = applyMemoryOps(before, action.ops ?? [], { source: by });
    assertTopicLimits(applied.entries);
    const limit = memoryLimit(scope);
    const overflow = planOverflow(applied.entries, limit);
    // Moves and dedupe can bring resident usage back under the limit. If it is
    // still over with nothing left to archive, pinned entries are blocking the
    // file: queue a maintenance pass before reporting the hard limit.
    if (overflow.usage.used > limit && overflow.removed.length === 0) {
      await enqueue(root, scope, "overflow", undefined, {
        ...(options.projectLockHeld ? { projectLockHeld: true } : {}),
      });
      throw new Error(
        `memory exceeds ${limit} characters (used ${overflow.usage.used}); run memory_tidy or merge/unpin pinned entries`,
      );
    }
    const written = await writeMemoryUnlocked(projectRoot, scope, overflow.kept, {
      by,
      op: action.reason ?? "update",
      before,
      removed: overflow.removed,
      reason: action.reason ?? "overflow",
    });
    return {
      entries: overflow.kept,
      revision: written.revision,
      usage: written.usage,
      removed: overflow.removed,
      moved: overflow.moved,
      deduped: overflow.deduped,
      retired: written.retired,
    };
  });
  if (result.removed.length > 0) {
    await enqueue(root, scope, "overflow", undefined, {
      ...(options.projectLockHeld ? { projectLockHeld: true } : {}),
    });
  }
  return result;
}

export async function recallMemory(
  root: string,
  scope: MemoryScope,
): Promise<{ entries: MemoryEntry[]; archive: MemoryArchiveEntry[]; revision: number }> {
  const entries = await readEntries(root, scope);
  const dir = archiveDir(root, scope);
  const archive: MemoryArchiveEntry[] = [];
  try {
    for (const file of await listFiles(dir)) {
      if (!file.endsWith(".jsonl")) continue;
      const text = await readFile(join(dir, file), "utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as MemoryArchiveEntry;
          if (row.id && row.text) archive.push(row);
        } catch {
          // ignore a torn archive line
        }
      }
    }
  } catch {
    // no archive
  }
  return { entries, archive, revision: await revisionOf(root, scope) };
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

export async function readQueue(root: string): Promise<MemoryQueueItem[]> {
  const value = await readJson<unknown>(memoryPaths(root).queue, []);
  return Array.isArray(value) ? (value as MemoryQueueItem[]) : [];
}

/** Callers must hold withMemoryProjectLock; prefer updateQueue. */
export async function writeQueue(root: string, queue: MemoryQueueItem[]): Promise<void> {
  await writeJson(root, memoryPaths(root).queue, queue);
}

/** Serialized read-modify-write of the maintenance queue. */
export async function updateQueue<T>(
  root: string,
  mutate: (queue: MemoryQueueItem[]) => T | Promise<T>,
): Promise<T> {
  const projectRoot = resolve(root);
  return withMemoryProjectLock(projectRoot, async () => {
    const queue = await readQueue(projectRoot);
    const before = JSON.stringify(queue);
    const result = await mutate(queue);
    if (JSON.stringify(queue) !== before) await writeQueue(projectRoot, queue);
    return result;
  });
}

export async function enqueue(
  root: string,
  scope: MemoryScope,
  reason: MemoryQueueItem["reason"],
  priority?: number,
  options: { resetNextRunAt?: boolean; projectLockHeld?: boolean } = {},
): Promise<MemoryQueueItem> {
  const projectRoot = resolve(root);
  const apply = (queue: MemoryQueueItem[]): MemoryQueueItem => {
    const key = scopeKey(scope);
    const existing = queue.find(
      (item) => item.scope === key && item.status !== "running",
    );
    const basePriority =
      priority ??
      (reason === "overflow"
        ? key === "team"
          ? 100
          : key === "agent:chief"
            ? 90
            : 80
        : reason === "review"
          ? 50
          : 20);
    if (existing) {
      existing.reason =
        existing.reason === "overflow" || reason !== "overflow" ? existing.reason : "overflow";
      existing.priority = Math.max(existing.priority, basePriority);
      // Automatic idle/overflow enqueues must not defeat the failure backoff.
      // Only an explicit tidy (or a caller that asks for it) resets the item.
      if (options.resetNextRunAt) {
        existing.status = "pending";
        existing.attempts = 0;
        existing.nextRunAt = nowIso();
      }
      existing.updatedAt = nowIso();
      return existing;
    }
    const item: MemoryQueueItem = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      scope: key,
      reason,
      priority: basePriority,
      attempts: 0,
      nextRunAt: nowIso(),
      status: "pending",
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    queue.push(item);
    return item;
  };
  if (options.projectLockHeld) {
    // The caller already holds the project lock (maintenance commit), so do
    // not re-enter it; mutate and persist the queue in place.
    const queue = await readQueue(projectRoot);
    const before = JSON.stringify(queue);
    const item = apply(queue);
    if (JSON.stringify(queue) !== before) await writeQueue(projectRoot, queue);
    return item;
  }
  return updateQueue(projectRoot, apply);
}

export async function readTidyState(root: string): Promise<Record<string, string>> {
  return readJson<Record<string, string>>(memoryPaths(root).tidy, {});
}

/** Callers must hold withMemoryProjectLock; prefer markTidied. */
export async function writeTidyState(
  root: string,
  value: Record<string, string>,
): Promise<void> {
  await writeJson(root, memoryPaths(root).tidy, value);
}

export async function markTidied(root: string, scope: MemoryScope): Promise<void> {
  const projectRoot = resolve(root);
  return withMemoryProjectLock(projectRoot, async () => {
    const state = await readTidyState(projectRoot);
    state[scopeKey(scope)] = new Date().toISOString().slice(0, 10);
    await writeTidyState(projectRoot, state);
  });
}

export async function readReviewed(root: string): Promise<Record<string, string>> {
  return readJson<Record<string, string>>(memoryPaths(root).reviewed, {});
}

/** Callers must hold withMemoryProjectLock; prefer updateReviewed. */
export async function writeReviewed(
  root: string,
  value: Record<string, string>,
): Promise<void> {
  await writeJson(root, memoryPaths(root).reviewed, value);
}

/** Serialized read-modify-write of reviewed cursors. */
export async function updateReviewed(
  root: string,
  mutate: (reviewed: Record<string, string>) => boolean | void | Promise<boolean | void>,
): Promise<Record<string, string>> {
  const projectRoot = resolve(root);
  return withMemoryProjectLock(projectRoot, async () => {
    const reviewed = await readReviewed(projectRoot);
    const before = JSON.stringify(reviewed);
    const changed = await mutate(reviewed);
    if (changed !== false && JSON.stringify(reviewed) !== before) {
      await writeReviewed(projectRoot, reviewed);
    }
    return reviewed;
  });
}

function skillText(value: unknown, max: number): string | undefined {
  if (value === undefined) return "";
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (Array.from(text).length > max || SKILL_CONTROL_PATTERN.test(text)) return undefined;
  return text;
}

function skillList(value: unknown, maxItems: number, maxItem: number): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    const text = item.trim();
    const size = Array.from(text).length;
    if (size < 2 || size > maxItem || SKILL_CONTROL_PATTERN.test(text)) return undefined;
    result.push(text);
  }
  return result;
}

/**
 * Read and validate a skills index. Candidate/retired entries are never
 * returned. A malformed, oversized or over-budget file is rejected as a whole
 * (never silently treated as an empty set) so it cannot be injected.
 */
async function readSkillIndex(
  root: string,
  role: string,
): Promise<SkillInfo[] | undefined> {
  const path = join(roleDir(root, role), "skills.json");
  try {
    checkRoot(root, path);
  } catch (error) {
    log(root, "WARN", "skills.json rejected: unsafe path", { role, path }, error);
    return undefined;
  }
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    log(root, "WARN", "skills.json read failed", { role, path }, error);
    return undefined;
  }
  if (raw.byteLength > SKILLS_FILE_MAX_BYTES) {
    log(root, "WARN", "skills.json rejected: file too large", {
      role,
      bytes: raw.byteLength,
      limit: SKILLS_FILE_MAX_BYTES,
    });
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    log(root, "WARN", "skills.json rejected: invalid JSON", { role, path }, error);
    return undefined;
  }
  if (!value || typeof value !== "object") {
    log(root, "WARN", "skills.json rejected: invalid root", { role });
    return undefined;
  }
  const index = value as { version?: unknown; skills?: unknown };
  if (index.version !== undefined && index.version !== 1) {
    log(root, "WARN", "skills.json rejected: unsupported version", {
      role,
      version: index.version,
    });
    return undefined;
  }
  if (!Array.isArray(index.skills)) {
    log(root, "WARN", "skills.json rejected: skills is not an array", { role });
    return undefined;
  }
  if (index.skills.length > SKILLS_MAX_ENTRIES) {
    log(root, "WARN", "skills.json rejected: too many entries", {
      role,
      count: index.skills.length,
      limit: SKILLS_MAX_ENTRIES,
    });
    return undefined;
  }
  const skills: SkillInfo[] = [];
  const seen = new Set<string>();
  let chars = 0;
  for (const item of index.skills) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const status = entry.status;
    if (status !== undefined && status !== "active") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!SKILL_ID_PATTERN.test(id) || seen.has(id)) {
      log(root, "WARN", "skill entry rejected: invalid or duplicate id", { role, id });
      continue;
    }
    if (entry.path !== `skills/${id}/SKILL.md`) {
      log(root, "WARN", "skill entry rejected: invalid path", { role, id });
      continue;
    }
    const title = skillText(entry.title, 120);
    const description = skillText(entry.description, 300);
    const trigger = skillList(entry.trigger, 8, 64);
    const keywords = skillList(entry.keywords, 20, 64);
    if (title === undefined || description === undefined || !trigger || !keywords) {
      log(root, "WARN", "skill entry rejected: invalid metadata", { role, id });
      continue;
    }
    const skill: SkillInfo = {
      id,
      path: entry.path,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(trigger.length > 0 ? { trigger } : {}),
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(typeof entry.confidence === "number" ? { confidence: entry.confidence } : {}),
      ...(typeof entry.source === "string" ? { source: entry.source } : {}),
      status: "active",
    };
    const size =
      Array.from(id).length +
      Array.from(title).length +
      Array.from(description).length +
      Array.from(entry.path).length;
    seen.add(id);
    chars += size;
    skills.push(skill);
  }
  const max = SKILL_ACTIVE_MAX.agent;
  if (skills.length > max || chars > SKILL_ACTIVE_CHARS.agent) {
    log(root, "WARN", "skills.json rejected: active budget exceeded", {
      role,
      count: skills.length,
      chars,
      maxEntries: max,
      maxChars: SKILL_ACTIVE_CHARS.agent,
    });
    return undefined;
  }
  return skills;
}

export async function listSkills(root: string, role: string): Promise<SkillInfo[]> {
  return (await readSkillIndex(root, role)) ?? [];
}

export async function readSkill(
  root: string,
  role: string,
  skillID: string,
  relativePath = "SKILL.md",
): Promise<{ info: SkillInfo; content: string; truncated: boolean; path: string } | undefined> {
  if (!SKILL_ID_PATTERN.test(skillID)) return undefined;
  if (relativePath !== "SKILL.md" && !parseSkillResourcePath(relativePath)) return undefined;
  const skills = await listSkills(root, role);
  const info = skills.find((skill) => skill.id === skillID);
  if (!info) return undefined;
  const base = roleDir(root, role);
  const skillDir = dirname(resolve(join(base, info.path)));
  const path = resolve(join(skillDir, relativePath));
  const rel = relative(skillDir, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  let handle;
  try {
    checkRoot(root, path);
    assertProjectLocal(base, path);
    await assertNoSymlinkPath(root, path);
    const link = await stat(path);
    if (!link.isFile()) return undefined;
    handle = await open(path, "r");
    const buffer = Buffer.alloc(SKILL_READ_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const truncated = bytesRead > SKILL_READ_MAX_BYTES || link.size > SKILL_READ_MAX_BYTES;
    return {
      info,
      content: buffer.subarray(0, Math.min(bytesRead, SKILL_READ_MAX_BYTES)).toString("utf8"),
      truncated,
      path: relativePath,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      log(root, "WARN", "skill body read failed", { role, skillID, path }, error);
    }
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function parsePendingScope(value: unknown): MemoryScope | undefined {
  if (value === "team") return { kind: "team" };
  if (typeof value !== "string" || !value.startsWith("agent:")) return undefined;
  const role = value.slice("agent:".length);
  if (!MEMORY_ROLE_PATTERN.test(role) || role === "." || role === "..") return undefined;
  return { kind: "agent", role };
}

async function rejectPending(root: string, path: string, reason: string, error?: unknown): Promise<void> {
  log(root, "WARN", "memory pending rejected", { reason }, error);
  await rm(path, { force: true });
}

export async function recoverPending(root: string): Promise<void> {
  const projectRoot = resolve(root);
  const pendingPath = memoryPaths(projectRoot).pending;
  let pending: Record<string, unknown> | undefined;
  try {
    assertProjectLocal(projectRoot, pendingPath);
    await assertNoSymlinkPath(projectRoot, pendingPath);
    const raw = await readFile(pendingPath, "utf8").catch((error) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw error;
    });
    // No pending write is the normal case; do not log a rejection for it.
    if (raw === undefined) return;
    pending = JSON.parse(raw) as Record<string, unknown>;
  } catch (error) {
    await rejectPending(projectRoot, pendingPath, "unreadable pending file", error);
    return;
  }
  if (
    !pending ||
    typeof pending.path !== "string" ||
    typeof pending.scope !== "string" ||
    typeof pending.after !== "string" ||
    typeof pending.afterHash !== "string" ||
    (pending.beforeHash !== null && typeof pending.beforeHash !== "string") ||
    typeof pending.size !== "number" ||
    !Number.isFinite(pending.size) ||
    pending.size < 0
  ) {
    await rejectPending(projectRoot, pendingPath, "invalid pending record");
    return;
  }
  const scope = parsePendingScope(pending.scope);
  if (!scope) {
    await rejectPending(projectRoot, pendingPath, "invalid pending scope");
    return;
  }
  const expected = memoryFile(projectRoot, scope);
  if (!isAbsolute(pending.path) || resolve(pending.path) !== resolve(expected)) {
    await rejectPending(projectRoot, pendingPath, "pending path does not match scope");
    return;
  }
  if (Buffer.byteLength(pending.after) > MEMORY_PENDING_MAX_BYTES || pending.size !== Buffer.byteLength(pending.after)) {
    await rejectPending(projectRoot, pendingPath, "pending payload too large");
    return;
  }
  if (pendingHash(pending.after) !== pending.afterHash) {
    await rejectPending(projectRoot, pendingPath, "pending after hash mismatch");
    return;
  }
  try {
    await assertNoSymlinkPath(projectRoot, expected);
  } catch (error) {
    await rejectPending(projectRoot, pendingPath, "pending target is unsafe", error);
    return;
  }
  try {
    let current: string | null = null;
    try {
      current = await readFile(expected, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      current = null;
    }
    if ((current === null ? null : pendingHash(current)) !== pending.beforeHash) {
      await rejectPending(projectRoot, pendingPath, "pending before hash mismatch");
      return;
    }
    await atomicWrite(projectRoot, expected, pending.after);
  } finally {
    await rm(pendingPath, { force: true });
  }
}

