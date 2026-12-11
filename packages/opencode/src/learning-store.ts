import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  assertProjectLocal,
  cleanEntryText,
  ensurePrivateDir,
  nowIso,
  writePrivateFile,
  type MemoryOp,
} from "@oh-my-team/core";
import { roleDir, withMemoryProjectLock } from "./memory-store.js";
import { ensureDeviceID } from "./project-store.js";
import { log } from "./logger.js";
import type { SkillFile } from "./skill-files.js";

export type { SkillFile } from "./skill-files.js";

export const LEARNING_VERSION = 1;
export const LEARNING_MAX_SESSIONS = 20;
export const LEARNING_MESSAGES_PER_SESSION = 200;
export const LEARNING_CHAR_BUDGET = 24_000;
export const LEARNING_WINDOW_NO_TIMESTAMP = 30;
export const LEARNING_CANDIDATE_MAX_BYTES = 64 * 1024;
export const LEARNING_AUDIT_CHANGE_MAX_BYTES = 64 * 1024;
export const LEARNING_AUDIT_BATCH_MAX_BYTES = 128 * 1024;
export const LEARNING_AUDIT_KEEP = 100;
export const LEARNING_AUDIT_MIN_KEEP = 20;
export const LEARNING_AUDIT_MAX_AGE_DAYS = 90;
export const LEARNING_QUEUE_DEVICE_FILE = "queue.json";

export interface LearningSessionCursor {
  lastMessageID?: string;
  lastMessageAt?: string;
  lastReviewedAt?: string;
  firstSeenAt: string;
  status: "active" | "missing";
  missingAt?: string;
}

export interface LearningDeviceCursor {
  updatedAt: string;
  sessions: Record<string, LearningSessionCursor>;
}

export interface LearningManual {
  date: string;
  count: number;
  lastAt?: string;
}

export interface LearningSchedule {
  version: 1;
  agent: string;
  revision: number;
  timezone: string;
  lastReviewDate: string | null;
  lastReviewAt: string | null;
  lastReviewBy: string | null;
  lastCheckedAt?: string | null;
  lastResult?: "committed" | "skipped-no-new" | "failed";
  manual?: LearningManual;
  cursor: Record<string, LearningDeviceCursor>;
}

export interface LearningQueueItem {
  id: string;
  agent: string;
  reason: "daily" | "manual" | "retry";
  status: "pending" | "running" | "done" | "failed";
  attempts: number;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
  claim?: string | null;
  lastError?: string | null;
}

export interface LearningQueue {
  version: 1;
  deviceID: string;
  items: LearningQueueItem[];
}

export type LearningMemoryOp = MemoryOp & {
  evidence: string[];
  confidence?: number;
};

export interface LearningSkillOp {
  op: "candidate" | "update" | "merge" | "retire";
  id?: string;
  title?: string;
  description?: string;
  trigger?: string[];
  keywords?: string[];
  body?: string;
  files?: SkillFile[];
  targetIDs?: string[];
  evidence: string[];
  confidence?: number;
}

export interface LearningCandidate {
  version: 1;
  id: string;
  kind: "skill" | "memory";
  scope: `agent:${string}` | "team";
  role: string;
  status: "draft" | "promoted" | "rejected" | "superseded";
  op: "candidate" | "update" | "merge" | "retire";
  proposedSkillID?: string;
  targetID?: string;
  targetIDs?: string[];
  title?: string;
  description?: string;
  trigger?: string[];
  keywords?: string[];
  body?: string;
  files?: SkillFile[];
  ops?: LearningMemoryOp[];
  evidence: string[];
  confidence: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  sourceSessions: string[];
  contentHash: string;
  auditBatch?: string | null;
  promotedSkillID?: string | null;
  appliedAt?: string;
  trust?: "untrusted";
  [key: string]: unknown;
}

export interface LearningAuditChange {
  path: string;
  before: string | null;
  after: string | null;
  beforeHash: string | null;
  afterHash: string;
}

export interface LearningAudit {
  version: 1;
  batch: string;
  kind: "review" | "undo" | "promote";
  agent: string;
  scope: `agent:${string}` | "team";
  deviceID: string;
  trigger: "manual" | "daily" | "retry" | "undo" | "promote";
  status: "prepared" | "committed" | "failed" | "rolled-back";
  startedAt: string;
  finishedAt?: string;
  changes: LearningAuditChange[];
  schedule: { before: unknown; after: unknown };
  rejected: Array<{ kind: string; reason: string; inputHash?: string }>;
  stats?: Record<string, number | boolean | string>;
  of?: string;
}

export interface LearningPaths {
  root: string;
  learning: string;
  schedule: string;
  queue: string;
  candidates: string;
  audit: string;
}

export function learningPaths(root: string, role: string): LearningPaths {
  const learning = join(roleDir(root, role), "learning");
  return {
    root: join(root, ".oh-my-team"),
    learning,
    schedule: join(learning, "schedule.json"),
    queue: join(learning, LEARNING_QUEUE_DEVICE_FILE),
    candidates: join(learning, "candidates"),
    audit: join(learning, "audit"),
  };
}

export function defaultSchedule(role: string, deviceID?: string): LearningSchedule {
  let timezone = "UTC";
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    // keep UTC
  }
  const now = nowIso();
  return {
    version: 1,
    agent: role,
    revision: 0,
    timezone: validTimezone(timezone) ? timezone : "UTC",
    lastReviewDate: null,
    lastReviewAt: null,
    lastReviewBy: null,
    lastCheckedAt: null,
    manual: { date: "", count: 0 },
    cursor: deviceID ? { [deviceID]: { updatedAt: now, sessions: {} } } : {},
  };
}

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function roleSegment(value: string): string {
  return value.replace(/[^a-z0-9._-]+/gi, "-").toLowerCase() || "agent";
}

function checkRole(root: string, role: string): string {
  const value = role.trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value) || value === "." || value === "..") {
    throw new Error(`invalid learning role: ${role}`);
  }
  const base = roleDir(root, value);
  assertProjectLocal(root, base);
  return value;
}

export async function learningDeviceID(root: string): Promise<string> {
  const uuid = (await ensureDeviceID(root)).replace(/-/g, "");
  return `dev-${uuid.slice(0, 8)}`;
}

async function atomicWriteJson(root: string, path: string, value: unknown): Promise<void> {
  assertProjectLocal(root, path);
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writePrivateFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, path);
}

async function readJson<T>(
  root: string,
  path: string,
  fallback: T,
): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    log(root, "ERROR", "learning JSON parse failed", { path }, error);
    throw new Error(`invalid learning JSON: ${path}`);
  }
}

export async function ensureLearningWorkspace(
  root: string,
  role: string,
): Promise<LearningPaths> {
  const projectRoot = resolve(root);
  const value = checkRole(projectRoot, role);
  const paths = learningPaths(projectRoot, value);
  await ensurePrivateDir(paths.learning);
  await ensurePrivateDir(paths.candidates);
  await ensurePrivateDir(paths.audit);
  if (!existsSync(paths.schedule)) {
    await atomicWriteJson(projectRoot, paths.schedule, defaultSchedule(value));
  }
  if (!existsSync(paths.queue)) {
    const queue: LearningQueue = {
      version: 1,
      deviceID: await learningDeviceID(projectRoot),
      items: [],
    };
    await atomicWriteJson(projectRoot, paths.queue, queue);
  } else {
    // queue.json is device-local. If a portable copy leaked across devices,
    // discard its stale items instead of trusting another device's claims.
    try {
      const raw = await readJson<LearningQueue | undefined>(projectRoot, paths.queue, undefined);
      const deviceID = await learningDeviceID(projectRoot);
      if (raw && raw.version === 1 && raw.deviceID !== deviceID) {
        await atomicWriteJson(projectRoot, paths.queue, {
          version: 1,
          deviceID,
          items: [],
        });
      }
    } catch {
      await atomicWriteJson(projectRoot, paths.queue, {
        version: 1,
        deviceID: await learningDeviceID(projectRoot),
        items: [],
      });
    }
  }
  await pruneLearning(projectRoot, value).catch(() => 0);
  return paths;
}

function normaliseSchedule(value: unknown, role: string): LearningSchedule {
  if (!value || typeof value !== "object") {
    throw new Error(`invalid learning schedule for ${role}`);
  }
  const raw = value as Partial<LearningSchedule> & { version?: unknown };
  if (raw.version !== 1) throw new Error(`unsupported learning schedule version: ${String(raw.version)}`);
  const schedule = defaultSchedule(role);
  const timezone =
    typeof raw.timezone === "string" && validTimezone(raw.timezone)
      ? raw.timezone
      : "UTC";
  return {
    ...schedule,
    ...raw,
    version: 1,
    agent: typeof raw.agent === "string" ? raw.agent : role,
    revision: Number.isFinite(raw.revision) ? Number(raw.revision) : 0,
    timezone,
    lastReviewDate: typeof raw.lastReviewDate === "string" ? raw.lastReviewDate : null,
    lastReviewAt: typeof raw.lastReviewAt === "string" ? raw.lastReviewAt : null,
    lastReviewBy: typeof raw.lastReviewBy === "string" ? raw.lastReviewBy : null,
    lastCheckedAt: typeof raw.lastCheckedAt === "string" ? raw.lastCheckedAt : null,
    ...(raw.lastResult ? { lastResult: raw.lastResult } : {}),
    ...(raw.manual && typeof raw.manual === "object"
      ? {
          manual: {
            date: typeof raw.manual.date === "string" ? raw.manual.date : "",
            count: Number.isFinite(raw.manual.count) ? Number(raw.manual.count) : 0,
            ...(typeof raw.manual.lastAt === "string" ? { lastAt: raw.manual.lastAt } : {}),
          },
        }
      : { manual: { date: "", count: 0 } }),
    cursor:
      raw.cursor && typeof raw.cursor === "object"
        ? Object.fromEntries(
            Object.entries(raw.cursor).map(([device, section]) => {
              const value = section as Partial<LearningDeviceCursor>;
              return [
                device,
                {
                  updatedAt:
                    typeof value?.updatedAt === "string" ? value.updatedAt : nowIso(),
                  sessions:
                    value?.sessions && typeof value.sessions === "object"
                      ? value.sessions
                      : {},
                },
              ];
            }),
          )
        : {},
  };
}

export async function readSchedule(
  root: string,
  role: string,
): Promise<LearningSchedule> {
  const value = checkRole(root, role);
  const paths = learningPaths(root, value);
  return normaliseSchedule(
    await readJson<unknown>(root, paths.schedule, defaultSchedule(value)),
    value,
  );
}

async function persistSchedule(
  root: string,
  role: string,
  schedule: LearningSchedule,
): Promise<LearningSchedule> {
  const value = checkRole(root, role);
  const normalized = normaliseSchedule(schedule, value);
  await atomicWriteJson(root, learningPaths(root, value).schedule, normalized);
  return normalized;
}

/** Persist a full schedule and bump its revision. */
export async function writeSchedule(
  root: string,
  role: string,
  schedule: LearningSchedule,
): Promise<LearningSchedule> {
  let current = 0;
  try {
    current = (await readSchedule(root, role)).revision;
  } catch {
    // First write may replace a corrupt file.
  }
  return persistSchedule(root, role, {
    ...schedule,
    revision: Math.max(current + 1, schedule.revision),
  });
}

function laterIso(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

/**
 * Merge portable schedule fields. Only this device's cursor section is
 * replaced; other devices' sections are preserved verbatim.
 */
export async function mergeSchedule(
  root: string,
  role: string,
  input: {
    deviceID: string;
    cursor?: LearningDeviceCursor;
    lastReviewDate?: string | null;
    lastReviewAt?: string | null;
    lastReviewBy?: string | null;
    lastCheckedAt?: string | null;
    lastResult?: LearningSchedule["lastResult"];
    manual?: LearningManual;
  },
): Promise<LearningSchedule> {
  const disk = await readSchedule(root, role);
  const cursor = { ...disk.cursor };
  if (input.cursor) cursor[input.deviceID] = input.cursor;
  const reviewAt = laterIso(disk.lastReviewAt, input.lastReviewAt ?? null);
  let manual: LearningManual | undefined;
  if (input.manual && (!disk.manual || input.manual.date > disk.manual.date)) {
    manual = input.manual;
  } else if (input.manual && disk.manual && input.manual.date === disk.manual.date) {
    const lastAt = laterIso(disk.manual.lastAt, input.manual.lastAt);
    manual = {
      date: input.manual.date,
      count: Math.max(disk.manual.count, input.manual.count),
      ...(lastAt ? { lastAt } : {}),
    };
  } else {
    manual = disk.manual;
  }
  return writeSchedule(root, role, {
    ...disk,
    timezone: disk.timezone || defaultSchedule(role).timezone,
    cursor,
    lastReviewDate:
      reviewAt && reviewAt === input.lastReviewAt
        ? (input.lastReviewDate ?? disk.lastReviewDate)
        : disk.lastReviewDate,
    lastReviewAt: reviewAt,
    lastReviewBy:
      reviewAt && reviewAt === input.lastReviewAt
        ? (input.lastReviewBy ?? disk.lastReviewBy)
        : disk.lastReviewBy,
    lastCheckedAt: laterIso(disk.lastCheckedAt, input.lastCheckedAt ?? null),
    ...(input.lastResult ? { lastResult: input.lastResult } : {}),
    ...(manual ? { manual } : {}),
  });
}

export async function readQueue(root: string, role: string): Promise<LearningQueue> {
  const value = checkRole(root, role);
  const queue = await readJson<LearningQueue | undefined>(
    root,
    learningPaths(root, value).queue,
    undefined,
  );
  if (!queue) {
    return { version: 1, deviceID: await learningDeviceID(root), items: [] };
  }
  if (queue.version !== 1 || !Array.isArray(queue.items)) {
    throw new Error(`invalid learning queue for ${value}`);
  }
  const deviceID = await learningDeviceID(root);
  if (queue.deviceID !== deviceID) {
    return { version: 1, deviceID, items: [] };
  }
  return queue;
}

export async function writeQueue(
  root: string,
  role: string,
  queue: LearningQueue,
): Promise<void> {
  if (queue.version !== 1) throw new Error("unsupported learning queue version");
  const value = checkRole(root, role);
  await atomicWriteJson(root, learningPaths(root, value).queue, queue);
}

/** Claim the single `(agent, date)` daily item. Returns false if already present. */
export async function claimDailyLearning(
  root: string,
  role: string,
  date: string,
  deviceID: string,
): Promise<{ claimed: boolean; item?: LearningQueueItem; reason: string }> {
  return withMemoryProjectLock(root, async () => {
    const queue = await readQueue(root, role);
    const localDevice = await learningDeviceID(root);
    const id = `learn-daily-${roleSegment(role)}-${date}`;
    const existing = queue.items.find((item) => item.id === id);
    if (existing) return { claimed: false, item: existing, reason: existing.status };
    const now = nowIso();
    const item: LearningQueueItem = {
      id,
      agent: role,
      reason: "daily",
      status: "running",
      attempts: 0,
      nextRunAt: now,
      createdAt: now,
      updatedAt: now,
      claim: randomUUID(),
      lastError: null,
    };
    queue.items.push(item);
    queue.deviceID = localDevice;
    await writeQueue(root, role, queue);
    // Bump the portable revision so concurrent commits can detect the change.
    const schedule = await readSchedule(root, role);
    await writeSchedule(root, role, schedule);
    return { claimed: true, item, reason: "claimed" };
  });
}

export function candidateHash(input: {
  kind: "skill" | "memory";
  scope: `agent:${string}` | "team";
  op: "candidate" | "update" | "merge" | "retire";
  proposedSkillID?: string;
  targetID?: string;
  targetIDs?: string[];
  title?: string;
  description?: string;
  trigger?: string[];
  keywords?: string[];
  body?: string;
  files?: SkillFile[];
  ops?: Array<MemoryOp & { evidence?: string[]; confidence?: number }>;
}): string {
  const ops = (input.ops ?? []).map((op) => {
    if (op.op === "add") {
      return {
        op: "add",
        text: cleanEntryText(op.text),
        pinned: op.pinned === true,
      };
    }
    if (op.op === "update") {
      return {
        op: "update",
        id: op.id,
        ...(op.text !== undefined ? { text: cleanEntryText(op.text) } : {}),
        ...(op.pinned !== undefined ? { pinned: op.pinned } : {}),
      };
    }
    return { op: "remove", id: op.id };
  });
  const canonical = {
    kind: input.kind,
    scope: input.scope,
    op: input.op,
    proposedSkillID: input.proposedSkillID ?? "",
    targetID: input.targetID ?? "",
    targetIDs: [...(input.targetIDs ?? [])].sort(),
    title: (input.title ?? "").trim(),
    description: (input.description ?? "").trim(),
    trigger: [...(input.trigger ?? [])].map((item) => item.trim()),
    keywords: [...(input.keywords ?? [])].map((item) => item.trim()),
    body: (input.body ?? "").trim(),
    ...(input.files && input.files.length > 0
      ? { files: [...input.files].sort((a, b) => a.path.localeCompare(b.path)) }
      : {}),
    ops,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function candidateID(hash: string): string {
  return `cand-${hash.slice(0, 12)}`;
}

export const CANDIDATE_ID_PATTERN = /^cand-[0-9a-f]{12}$/;

export async function readCandidate(
  root: string,
  role: string,
  id: string,
): Promise<LearningCandidate | undefined> {
  if (!CANDIDATE_ID_PATTERN.test(id)) return undefined;
  const value = checkRole(root, role);
  try {
    const candidate = await readJson<LearningCandidate | undefined>(
      root,
      join(learningPaths(root, value).candidates, `${id}.json`),
      undefined,
    );
    if (!candidate || candidate.version !== 1 || candidate.id !== id) return undefined;
    if (
      (candidate.kind !== "skill" && candidate.kind !== "memory") ||
      !Array.isArray(candidate.evidence) ||
      typeof candidate.contentHash !== "string"
    ) {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

export interface LearningCandidateLimit {
  version: 1;
  role: string;
  /** Local project date for which count applies. */
  date: string;
  count: number;
  timezone: string;
  updatedAt: string;
}

export function candidateLimitPath(root: string, role: string): string {
  return join(learningPaths(root, role).learning, "candidate-limit.json");
}

/** Corrupt or unknown-version limit state safely falls back to count 0. */
export async function readCandidateLimit(
  root: string,
  role: string,
): Promise<LearningCandidateLimit> {
  const value = checkRole(root, role);
  const empty: LearningCandidateLimit = {
    version: 1,
    role: value,
    date: "",
    count: 0,
    timezone: "UTC",
    updatedAt: nowIso(),
  };
  try {
    const raw = await readJson<Partial<LearningCandidateLimit> | undefined>(
      root,
      candidateLimitPath(root, value),
      undefined,
    );
    if (
      !raw ||
      raw.version !== 1 ||
      typeof raw.date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(raw.date) ||
      typeof raw.count !== "number" ||
      !Number.isFinite(raw.count) ||
      raw.count < 0 ||
      typeof raw.timezone !== "string" ||
      !raw.timezone
    ) {
      if (raw !== undefined) {
        log(root, "WARN", "candidate limit state rejected", { role: value });
      }
      return empty;
    }
    return {
      version: 1,
      role: value,
      date: raw.date,
      count: Math.floor(raw.count),
      timezone: raw.timezone,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso(),
    };
  } catch (error) {
    log(root, "WARN", "candidate limit state corrupt; resetting", { role: value }, error);
    return empty;
  }
}

export async function writeCandidateLimit(
  root: string,
  role: string,
  limit: LearningCandidateLimit,
): Promise<void> {
  const value = checkRole(root, role);
  await atomicWriteJson(root, candidateLimitPath(root, value), {
    ...limit,
    version: 1,
    role: value,
  });
}

export async function listCandidates(
  root: string,
  role: string,
): Promise<LearningCandidate[]> {  const value = checkRole(root, role);
  const dir = learningPaths(root, value).candidates;
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const candidates: LearningCandidate[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const candidate = await readCandidate(root, value, file.slice(0, -5));
    if (candidate) candidates.push(candidate);
  }
  return candidates.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

const STATUS_RANK = { draft: 0, superseded: 1, rejected: 2, promoted: 3 } as const;

export function candidateFilePath(root: string, role: string, id: string): string {
  return join(learningPaths(root, role).candidates, `${id}.json`);
}

/** Same-id merge rules from the design: evidence union, max confidence/status. */
export function mergeCandidate(
  existing: LearningCandidate,
  candidate: LearningCandidate,
): LearningCandidate {
  const status =
    STATUS_RANK[candidate.status] > STATUS_RANK[existing.status]
      ? candidate.status
      : existing.status;
  return {
    ...existing,
    status,
    evidence: [...new Set([...existing.evidence, ...candidate.evidence])].sort(),
    confidence: Math.max(existing.confidence ?? 0, candidate.confidence ?? 0),
    updatedAt: laterIso(existing.updatedAt, candidate.updatedAt) ?? candidate.updatedAt,
    ...((laterIso(existing.appliedAt ?? null, candidate.appliedAt ?? null)) !== null
      ? { appliedAt: laterIso(existing.appliedAt ?? null, candidate.appliedAt ?? null)! }
      : {}),
    auditBatch:
      (status === candidate.status
        ? (candidate.auditBatch ?? existing.auditBatch)
        : existing.auditBatch) ?? null,
    promotedSkillID: existing.promotedSkillID ?? candidate.promotedSkillID ?? null,
  };
}

/**
 * The only candidate write entry. Same content-addressed id merges evidence and
 * confidence instead of creating a duplicate file.
 */
export async function writeCandidate(
  root: string,
  role: string,
  candidate: LearningCandidate,
): Promise<LearningCandidate> {
  const value = checkRole(root, role);
  if (candidate.version !== 1) throw new Error("unsupported candidate version");
  if (!CANDIDATE_ID_PATTERN.test(candidate.id)) {
    throw new Error(`invalid candidate id: ${candidate.id}`);
  }
  const existing = await readCandidate(root, value, candidate.id);
  const next = existing ? mergeCandidate(existing, candidate) : candidate;
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (Buffer.byteLength(text) > LEARNING_CANDIDATE_MAX_BYTES) {
    throw new Error(
      `candidate ${next.id} exceeds ${LEARNING_CANDIDATE_MAX_BYTES} bytes`,
    );
  }
  if (!existing || JSON.stringify(existing) !== JSON.stringify(next)) {
    await atomicWriteJson(root, candidateFilePath(root, value, next.id), next);
  }
  return next;
}

export async function readAudit(
  root: string,
  role: string,
  batch: string,
): Promise<LearningAudit | undefined> {
  if (!/^learn-[a-z0-9-]+$/i.test(batch)) return undefined;
  const value = checkRole(root, role);
  try {
    const audit = await readJson<LearningAudit | undefined>(
      root,
      join(learningPaths(root, value).audit, `${batch}.json`),
      undefined,
    );
    if (!audit || audit.version !== 1 || audit.batch !== batch) return undefined;
    if (
      !Array.isArray(audit.changes) ||
      !audit.schedule ||
      typeof audit.schedule !== "object"
    ) {
      return undefined;
    }
    return audit;
  } catch {
    return undefined;
  }
}

export async function listAudits(
  root: string,
  role: string,
): Promise<LearningAudit[]> {
  const value = checkRole(root, role);
  const dir = learningPaths(root, value).audit;
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const audits: LearningAudit[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const audit = await readAudit(root, value, file.slice(0, -5));
    if (audit) audits.push(audit);
  }
  return audits.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

export async function writeAudit(
  root: string,
  role: string,
  audit: LearningAudit,
): Promise<void> {
  const value = checkRole(root, role);
  if (audit.version !== 1) throw new Error("unsupported audit version");
  await atomicWriteJson(
    root,
    join(learningPaths(root, value).audit, `${audit.batch}.json`),
    audit,
  );
}

export function newBatchID(deviceID: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const device = deviceID.replace(/^dev-/, "").slice(0, 4);
  return `learn-${stamp}-${device}-${randomUUID().slice(0, 4)}`;
}

/** Best-effort audit retention: <=100 batches, 90 days, keep the latest 20. */
export async function pruneLearning(
  root: string,
  role: string,
  keep = LEARNING_AUDIT_KEEP,
): Promise<number> {
  const value = checkRole(root, role);
  const audits = await listAudits(root, value);
  if (audits.length <= LEARNING_AUDIT_MIN_KEEP) return 0;
  const cutoff = Date.now() - LEARNING_AUDIT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const remove = audits.filter((audit, index) => {
    if (index < LEARNING_AUDIT_MIN_KEEP) return false;
    if (index >= keep) return true;
    const time = Date.parse(audit.startedAt);
    return Number.isFinite(time) && time < cutoff;
  });
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    remove.map((audit) =>
      rm(join(learningPaths(root, value).audit, `${audit.batch}.json`), {
        force: true,
      }),
    ),
  );
  return remove.length;
}

export function deviceCursor(
  schedule: LearningSchedule,
  deviceID: string,
): LearningDeviceCursor {
  return schedule.cursor[deviceID] ?? { updatedAt: nowIso(), sessions: {} };
}
