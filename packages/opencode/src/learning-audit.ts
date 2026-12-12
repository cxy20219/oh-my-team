import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  assertProjectLocal,
  ensurePrivateDir,
  nowIso,
  writePrivateFile,
  type MemoryOp,
  type MemoryScope,
} from "@oh-my-team/core";
import type { LearningBatch } from "./learning-cursor.js";
import { commitCursor, dateKey } from "./learning-cursor.js";
import {
  memoryFile,
  memoryPaths,
  mutateMemory,
  readEntries,
} from "./memory-store.js";
import {
  candidateFilePath,
  learningPaths,
  listAudits,
  mergeCandidate,
  mergeSchedule,
  newBatchID,
  pruneLearning,
  readAudit,
  readCandidate,
  readSchedule,
  writeAudit,
  writeCandidate,
  writeSchedule,
  type LearningAudit,
  type LearningAuditChange,
  type LearningCandidate,
  type LearningDeviceCursor,
  type LearningSchedule,
} from "./learning-store.js";
import { log } from "./logger.js";
import { parseSkillResourcePath } from "./skill-files.js";

const SNAPSHOT_MAX = 64 * 1024;
const BATCH_SNAPSHOT_MAX = 128 * 1024;
const CANDIDATE_FILE_PATTERN = /^cand-[0-9a-f]{12}\.json$/;
const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface ScheduleSnapshot {
  deviceID: string;
  section: LearningDeviceCursor | null;
  lastReviewDate: string | null;
  lastReviewAt: string | null;
  lastReviewBy: string | null;
  lastCheckedAt?: string | null;
  lastResult?: LearningSchedule["lastResult"];
  manual?: LearningSchedule["manual"];
}

export interface CommitReviewInput {
  batch: LearningBatch;
  agent: string;
  scope: `agent:${string}` | "team";
  deviceID: string;
  trigger: "manual" | "daily" | "retry";
  candidates: LearningCandidate[];
  rejected: Array<{ kind: string; reason: string; inputHash?: string }>;
  stats: Record<string, number | boolean>;
  reviewAt?: string;
  manual?: LearningSchedule["manual"];
}

export function scheduleSnapshot(
  schedule: LearningSchedule,
  deviceID: string,
): ScheduleSnapshot {
  return {
    deviceID,
    section: schedule.cursor[deviceID] ?? null,
    lastReviewDate: schedule.lastReviewDate,
    lastReviewAt: schedule.lastReviewAt,
    lastReviewBy: schedule.lastReviewBy,
    lastCheckedAt: schedule.lastCheckedAt ?? null,
    ...(schedule.lastResult ? { lastResult: schedule.lastResult } : {}),
    ...(schedule.manual ? { manual: schedule.manual } : {}),
  };
}

export function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeTextAtomic(root: string, path: string, text: string): Promise<void> {
  assertProjectLocal(root, path);
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writePrivateFile(tmp, text);
  await rename(tmp, path);
}

function auditPath(root: string, role: string, batch: string): string {
  return join(root, ".oh-my-team", "agents", role, "learning", "audit", `${batch}.json`);
}

function relativePath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function isOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** Reject symlinks in every existing component of `target`. */
async function assertNoSymlinkSegments(root: string, target: string): Promise<void> {
  const rootPath = resolve(root);
  const targetPath = resolve(target);
  const rel = relative(rootPath, targetPath);
  if (isOutside(rel)) throw new Error(`path escapes project root: ${target}`);
  if (!rel) return;
  let current = rootPath;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`symbolic link is not allowed: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
  }
}

/**
 * Audit changes may only touch learning-owned state:
 * - review batches: one candidate JSON directly under this role's candidates,
 *   this role's memory.md, or team memory.md;
 * - promote batches: this role's skills.json, skills/<id>/SKILL.md or
 *   skills/<id>/(references|scripts|assets)/<file>, plus the promoted
 *   candidate JSON so undo can restore its draft status.
 * Anything else (README, source, state, project.json, other roles) is refused.
 */
async function auditChangePath(
  root: string,
  role: string,
  kind: LearningAudit["kind"],
  value: unknown,
): Promise<string> {
  if (typeof value !== "string" || !value.trim() || isAbsolute(value)) {
    throw new Error(`invalid audit change path: ${String(value)}`);
  }
  if (kind !== "review" && kind !== "promote") {
    throw new Error(`unsupported audit kind: ${kind}`);
  }
  const resolved = resolve(root, value);
  assertProjectLocal(root, resolved);
  await assertNoSymlinkSegments(root, resolved);

  const paths = learningPaths(root, role);
  if (kind === "review") {
    const rel = relative(resolve(paths.candidates), resolved).split(sep).join("/");
    if (!isOutside(rel) && rel && !rel.includes("/") && CANDIDATE_FILE_PATTERN.test(rel)) {
      return resolved;
    }
    const roleMemory = memoryFile(root, { kind: "agent", role });
    if (resolved === roleMemory || resolved === memoryPaths(root).team) {
      return resolved;
    }
    throw new Error(`audit change is outside learning state: ${value}`);
  }

  const roleRoot = dirname(resolve(paths.learning));
  if (resolved === join(roleRoot, "skills.json")) return resolved;
  const candidateRel = relative(resolve(paths.candidates), resolved).split(sep).join("/");
  if (
    !isOutside(candidateRel) &&
    candidateRel &&
    !candidateRel.includes("/") &&
    CANDIDATE_FILE_PATTERN.test(candidateRel)
  ) {
    return resolved;
  }
  const rel = relative(join(roleRoot, "skills"), resolved).split(sep).join("/");
  if (isOutside(rel) || !rel) {
    throw new Error(`audit change is outside learning skills: ${value}`);
  }
  const slash = rel.indexOf("/");
  if (slash > 0 && SKILL_ID_PATTERN.test(rel.slice(0, slash))) {
    const inner = rel.slice(slash + 1);
    if (inner === "SKILL.md" || parseSkillResourcePath(inner)) return resolved;
  }
  throw new Error(`audit change is outside learning skills: ${value}`);
}

async function auditChangePaths(
  root: string,
  role: string,
  audit: LearningAudit,
): Promise<string[]> {
  if (audit.agent !== role) {
    throw new Error(`audit agent ${audit.agent} does not match role ${role}`);
  }
  const paths: string[] = [];
  const teamMemory = memoryPaths(root).team;
  for (const change of audit.changes) {
    if (!change || typeof change !== "object") {
      throw new Error("invalid audit change entry");
    }
    const path = await auditChangePath(root, role, audit.kind, change.path);
    if (path === teamMemory && (audit.scope !== "team" || role !== "chief")) {
      throw new Error("team memory audit changes require Chief team scope");
    }
    paths.push(path);
  }
  return paths;
}

export function beginAudit(input: {
  batch: string;
  agent: string;
  scope: `agent:${string}` | "team";
  deviceID: string;
  trigger: LearningAudit["trigger"];
  changes: LearningAuditChange[];
  scheduleBefore: ScheduleSnapshot;
  scheduleAfter: ScheduleSnapshot;
  rejected: LearningAudit["rejected"];
  startedAt?: string;
}): LearningAudit {
  return {
    version: 1,
    batch: input.batch,
    kind: "review",
    agent: input.agent,
    scope: input.scope,
    deviceID: input.deviceID,
    trigger: input.trigger,
    status: "prepared",
    startedAt: input.startedAt ?? nowIso(),
    changes: input.changes,
    schedule: { before: input.scheduleBefore, after: input.scheduleAfter },
    rejected: input.rejected,
  };
}

export async function commitAudit(
  root: string,
  role: string,
  audit: LearningAudit,
  stats: Record<string, number | boolean> = {},
): Promise<LearningAudit> {
  const committed: LearningAudit = {
    ...audit,
    status: "committed",
    finishedAt: nowIso(),
    stats: { ...audit.stats, ...stats },
  };
  await writeAudit(root, role, committed);
  return committed;
}

export async function failAudit(
  root: string,
  role: string,
  audit: LearningAudit,
  error: unknown,
): Promise<void> {
  try {
    await writeAudit(root, role, {
      ...audit,
      status: "failed",
      finishedAt: nowIso(),
      stats: { ...audit.stats, error: String(error) },
    });
  } catch (writeError) {
    log(root, "ERROR", "learning audit failure write failed", { batch: audit.batch }, writeError);
  }
}

async function buildChanges(
  root: string,
  role: string,
  candidates: LearningCandidate[],
): Promise<LearningAuditChange[]> {
  const changes: LearningAuditChange[] = [];
  let total = 0;
  for (const candidate of candidates) {
    const path = candidateFilePath(root, role, candidate.id);
    const before = await readText(path);
    const existing = await readCandidate(root, role, candidate.id);
    const merged = existing ? mergeCandidate(existing, candidate) : candidate;
    const after = `${JSON.stringify(merged, null, 2)}\n`;
    if (
      Buffer.byteLength(after) > SNAPSHOT_MAX ||
      (before !== null && Buffer.byteLength(before) > SNAPSHOT_MAX)
    ) {
      throw new Error(`audit snapshot exceeds ${SNAPSHOT_MAX} bytes for ${candidate.id}`);
    }
    total += Buffer.byteLength(after) + (before ? Buffer.byteLength(before) : 0);
    changes.push({
      path: relativePath(root, path),
      before,
      after,
      beforeHash: before === null ? null : sha256(before),
      afterHash: sha256(after),
    });
  }
  if (total > BATCH_SNAPSHOT_MAX) {
    throw new Error(`audit batch snapshot exceeds ${BATCH_SNAPSHOT_MAX} bytes`);
  }
  return changes;
}

function memoryScopeFor(input: CommitReviewInput): MemoryScope {
  return input.scope === "team"
    ? { kind: "team" }
    : { kind: "agent", role: input.agent };
}

export function memoryOpsFromCandidates(candidates: LearningCandidate[]): MemoryOp[] {
  const ops: MemoryOp[] = [];
  for (const candidate of candidates) {
    if (candidate.kind !== "memory" || !Array.isArray(candidate.ops)) continue;
    for (const op of candidate.ops) {
      if (!op || typeof op !== "object") {
        throw new Error("invalid memory op");
      }
      if (op.op === "add") {
        if (typeof op.text !== "string" || !op.text.trim()) {
          throw new Error("invalid memory add op");
        }
        ops.push({
          op: "add",
          text: op.text,
          ...(op.pinned !== undefined ? { pinned: op.pinned === true } : {}),
        });
        continue;
      }
      if (typeof op.id !== "string" || !op.id) {
        throw new Error(`invalid memory ${op.op} op: missing id`);
      }
      if (op.op === "remove") {
        ops.push({ op: "remove", id: op.id });
        continue;
      }
      if (op.op === "update") {
        ops.push({
          op: "update",
          id: op.id,
          ...(typeof op.text === "string" ? { text: op.text } : {}),
          ...(typeof op.pinned === "boolean" ? { pinned: op.pinned } : {}),
        });
        continue;
      }
      throw new Error(`unsupported memory op: ${String((op as { op?: unknown }).op)}`);
    }
  }
  return ops;
}

async function restoreMemory(
  root: string,
  path: string,
  before: string | null,
): Promise<void> {
  if (before === null) {
    await rm(path, { force: true });
    return;
  }
  await writeTextAtomic(root, path, before);
}

/**
 * Commit one review batch. Caller must hold withMemoryProjectLock.
 * Order: prepared audit -> candidates -> schedule -> committed audit.
 */
export async function commitReview(
  root: string,
  role: string,
  input: CommitReviewInput,
): Promise<{ audit: LearningAudit; schedule: LearningSchedule }> {
  const before = await readSchedule(root, role);
  const reviewAt = input.reviewAt ?? nowIso();
  const cursor = commitCursor(before, input.deviceID, input.batch, reviewAt);
  const today = dateKey(new Date(reviewAt), before.timezone);
  // A manual review updates the cursor but must not consume the once-per-day
  // daily review slot; otherwise an early manual review blocks the day's
  // automatic review and its own-memory ops are never applied.
  const advancesDaily = input.trigger !== "manual";
  const expectedAfter: LearningSchedule = {
    ...before,
    cursor: { ...before.cursor, [input.deviceID]: cursor },
    lastReviewDate: advancesDaily ? today : before.lastReviewDate,
    lastReviewAt: reviewAt,
    lastReviewBy: input.deviceID,
    lastCheckedAt: reviewAt,
    lastResult: "committed",
    ...(input.manual ? { manual: input.manual } : {}),
  };
  const batch = newBatchID(input.deviceID);
  const candidates = input.candidates.map((candidate) => ({
    ...candidate,
    auditBatch: batch,
  }));
  const changes = await buildChanges(root, role, candidates);

  const memoryScope = memoryScopeFor(input);
  const memoryOps = memoryOpsFromCandidates(candidates);
  let memoryPath: string | undefined;
  let memoryBefore: string | null = null;
  let memoryChanged = false;
  let memorySkipped = false;
  if (memoryOps.length > 0) {
    memoryPath = memoryFile(root, memoryScope);
    let memoryWritten = false;
    try {
      assertProjectLocal(root, memoryPath);
      await assertNoSymlinkSegments(root, memoryPath);
      memoryBefore = await readText(memoryPath);
      const current = await readEntries(root, memoryScope);
      for (const op of memoryOps) {
        if (op.op === "add") continue;
        if (!current.some((entry) => entry.id === op.id)) {
          throw new Error(`invalid memory target: ${op.id}`);
        }
      }
      const mutation = await mutateMemory(
        root,
        memoryScope,
        () => ({ ops: memoryOps, reason: "learning" }),
        input.agent,
        { projectLockHeld: true },
      );
      memoryWritten = true;
      // mutateMemory archives overflow instead of throwing. Treat any overflow
      // as a failed learning apply so the original memory is restored and the
      // audit records memorySkipped rather than silently dropping entries.
      if (mutation.removed.length > 0) {
        throw new Error("memory exceeds its limit");
      }
      const after = await readText(memoryPath);
      if (after !== memoryBefore) {
        if (
          Buffer.byteLength(memoryBefore ?? "") > SNAPSHOT_MAX ||
          (after !== null && Buffer.byteLength(after) > SNAPSHOT_MAX)
        ) {
          throw new Error(`audit snapshot exceeds ${SNAPSHOT_MAX} bytes for memory`);
        }
        changes.push({
          path: relativePath(root, memoryPath),
          before: memoryBefore,
          after,
          beforeHash: memoryBefore === null ? null : sha256(memoryBefore),
          afterHash: sha256(after ?? ""),
        });
        memoryChanged = true;
      }
    } catch (error) {
      memorySkipped = true;
      if (memoryWritten && memoryPath) {
        await restoreMemory(root, memoryPath, memoryBefore).catch((restoreError) => {
          log(root, "ERROR", "learning memory rollback failed", { role, scope: memoryScope }, restoreError);
        });
      }
      log(root, "WARN", "learning memory apply failed", { role, scope: memoryScope }, error);
    }
  }

  const stats = memorySkipped ? { ...input.stats, memorySkipped: true } : input.stats;
  const audit = beginAudit({
    batch,
    agent: input.agent,
    scope: input.scope,
    deviceID: input.deviceID,
    trigger: input.trigger,
    changes,
    scheduleBefore: scheduleSnapshot(before, input.deviceID),
    scheduleAfter: scheduleSnapshot(expectedAfter, input.deviceID),
    rejected: input.rejected,
  });
  try {
    await writeAudit(root, role, audit);
    for (const candidate of candidates) {
      await writeCandidate(root, role, candidate);
    }
    const schedule = await mergeSchedule(root, role, {
      deviceID: input.deviceID,
      cursor,
      lastReviewDate: advancesDaily ? today : before.lastReviewDate,
      lastReviewAt: reviewAt,
      lastReviewBy: input.deviceID,
      lastCheckedAt: reviewAt,
      lastResult: "committed",
      ...(input.manual ? { manual: input.manual } : {}),
    });
    const committed = await commitAudit(root, role, {
      ...audit,
      schedule: {
        before: scheduleSnapshot(before, input.deviceID),
        after: scheduleSnapshot(schedule, input.deviceID),
      },
    }, stats);
    await pruneLearning(root, role).catch(() => 0);
    return { audit: committed, schedule };
  } catch (error) {
    if (memoryChanged && memoryPath) {
      await restoreMemory(root, memoryPath, memoryBefore).catch((rollbackError) => {
        log(root, "ERROR", "learning memory rollback failed", { role, scope: memoryScope }, rollbackError);
      });
    }
    await failAudit(root, role, audit, error);
    throw error;
  }
}

export interface UndoResult {
  batch: string;
  undoBatch: string;
  restored: string[];
}

/** Undo one committed review batch. Caller must hold the project lock. */
export async function undoBatch(
  root: string,
  role: string,
  batchID: string,
  deviceID: string,
): Promise<UndoResult> {
  const audit = await readAudit(root, role, batchID);
  if (!audit) throw new Error(`audit batch ${batchID} not found`);
  if (audit.status !== "committed" || (audit.kind !== "review" && audit.kind !== "promote")) {
    throw new Error(`audit batch ${batchID} is not a committed review`);
  }
  if (audit.deviceID !== deviceID) {
    throw new Error("cannot undo another device's learning batch");
  }
  const paths = await auditChangePaths(root, role, audit);
  const current = new Map<string, string | null>();
  for (const [index, change] of audit.changes.entries()) {
    const path = paths[index]!;
    const text = await readText(path);
    if ((text === null ? null : sha256(text)) !== change.afterHash) {
      throw new Error(`candidate changed since review: ${change.path}`);
    }
    current.set(path, text);
  }

  const schedule = await readSchedule(root, role);
  const before = audit.schedule.before as ScheduleSnapshot;
  const after = audit.schedule.after as ScheduleSnapshot;
  if (JSON.stringify(scheduleSnapshot(schedule, deviceID)) !== JSON.stringify(after)) {
    throw new Error("learning schedule changed since review");
  }

  const restored: string[] = [];
  for (const [index, change] of [...audit.changes.entries()].reverse()) {
    const path = paths[index]!;
    if (change.before === null) {
      await rm(path, { force: true });
    } else {
      await writeTextAtomic(root, path, change.before);
    }
    restored.push(change.path);
  }

  const cursor = { ...schedule.cursor };
  if (before.section) cursor[before.deviceID] = before.section;
  else delete cursor[before.deviceID];
  const next = await writeSchedule(root, role, {
    ...schedule,
    cursor,
    lastReviewDate: before.lastReviewDate,
    lastReviewAt: before.lastReviewAt,
    lastReviewBy: before.lastReviewBy,
    lastCheckedAt: before.lastCheckedAt ?? null,
    ...(before.lastResult ? { lastResult: before.lastResult } : {}),
    ...(before.manual ? { manual: before.manual } : {}),
  });

  const undoID = newBatchID(deviceID);
  const undoAudit: LearningAudit = {
    version: 1,
    batch: undoID,
    kind: "undo",
    agent: audit.agent,
    scope: audit.scope,
    deviceID,
    trigger: "undo",
    status: "committed",
    startedAt: nowIso(),
    finishedAt: nowIso(),
    changes: [],
    schedule: {
      before: scheduleSnapshot(schedule, deviceID),
      after: scheduleSnapshot(next, deviceID),
    },
    rejected: [],
    stats: { restored: restored.length },
    of: batchID,
  };
  await writeAudit(root, role, undoAudit);
  return { batch: batchID, undoBatch: undoID, restored };
}

/**
 * Repair prepared audits after a crash. Caller should hold the project lock.
 */
export async function reconcileAudits(
  root: string,
  role: string,
): Promise<{ committed: number; rolledBack: number; removed: number; invalid: number }> {
  const audits = await listAudits(root, role);
  let committed = 0;
  let rolledBack = 0;
  let removed = 0;
  let invalid = 0;
  for (const audit of audits) {
    if (audit.status !== "prepared") continue;
    if (audit.kind !== "review") continue;
    let paths: string[];
    try {
      paths = await auditChangePaths(root, role, audit);
    } catch (error) {
      invalid += 1;
      await writeAudit(root, role, {
        ...audit,
        status: "failed",
        finishedAt: nowIso(),
        stats: { ...audit.stats, error: `invalid audit change: ${String(error)}` },
      }).catch((writeError) => {
        log(root, "ERROR", "invalid audit status write failed", { role, batch: audit.batch }, writeError);
      });
      log(root, "WARN", "prepared audit rejected", { role, batch: audit.batch }, error);
      continue;
    }
    const states: Array<"after" | "before" | "other"> = [];
    for (const [index, change] of audit.changes.entries()) {
      const path = paths[index]!;
      let text: string | null = null;
      try {
        text = await readFile(path, "utf8");
      } catch {
        text = null;
      }
      const hash = text === null ? null : sha256(text);
      states.push(
        hash === change.afterHash
          ? "after"
          : hash === change.beforeHash
            ? "before"
            : "other",
      );
    }
    if (states.length > 0 && states.every((state) => state === "after")) {
      await writeAudit(root, role, {
        ...audit,
        status: "committed",
        finishedAt: nowIso(),
      });
      committed += 1;
      continue;
    }
    if (states.some((state) => state === "after")) {
      for (const [index, change] of [...audit.changes.entries()].reverse()) {
        const path = paths[index]!;
        if (change.before === null) await rm(path, { force: true });
        else await writeTextAtomic(root, path, change.before);
      }
      await writeAudit(root, role, {
        ...audit,
        status: "rolled-back",
        finishedAt: nowIso(),
      });
      rolledBack += 1;
      continue;
    }
    // No written change is present: drop the prepared audit and leave files.
    await rm(auditPath(root, role, audit.batch), { force: true });
    removed += 1;
  }
  return { committed, rolledBack, removed, invalid };
}
