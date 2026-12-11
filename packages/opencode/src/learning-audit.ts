import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  assertProjectLocal,
  ensurePrivateDir,
  nowIso,
  writePrivateFile,
} from "@oh-my-team/core";
import type { LearningBatch } from "./learning-cursor.js";
import { commitCursor, dateKey } from "./learning-cursor.js";
import {
  candidateFilePath,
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

const SNAPSHOT_MAX = 32 * 1024;
const BATCH_SNAPSHOT_MAX = 128 * 1024;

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
  const expectedAfter: LearningSchedule = {
    ...before,
    cursor: { ...before.cursor, [input.deviceID]: cursor },
    lastReviewDate: today,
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
  await writeAudit(root, role, audit);
  try {
    for (const candidate of candidates) {
      await writeCandidate(root, role, candidate);
    }
    const schedule = await mergeSchedule(root, role, {
      deviceID: input.deviceID,
      cursor,
      lastReviewDate: today,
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
    }, input.stats);
    await pruneLearning(root, role).catch(() => 0);
    return { audit: committed, schedule };
  } catch (error) {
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
  if (audit.status !== "committed" || audit.kind !== "review") {
    throw new Error(`audit batch ${batchID} is not a committed review`);
  }
  if (audit.deviceID !== deviceID) {
    throw new Error("cannot undo another device's learning batch");
  }
  const current = new Map<string, string | null>();
  for (const change of audit.changes) {
    const path = join(root, change.path);
    assertProjectLocal(root, path);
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
  for (const change of [...audit.changes].reverse()) {
    const path = join(root, change.path);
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
): Promise<{ committed: number; rolledBack: number; removed: number }> {
  const audits = await listAudits(root, role);
  let committed = 0;
  let rolledBack = 0;
  let removed = 0;
  for (const audit of audits) {
    if (audit.status !== "prepared") continue;
    if (audit.kind !== "review") continue;
    const states: Array<"after" | "before" | "other"> = [];
    for (const change of audit.changes) {
      const path = join(root, change.path);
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
      for (const change of [...audit.changes].reverse()) {
        const path = join(root, change.path);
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
  return { committed, rolledBack, removed };
}
