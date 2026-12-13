import { randomUUID } from "node:crypto";
import { appendFile, chmod, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  assertProjectLocal,
  ensurePrivateDir,
  nowIso,
  writePrivateFile,
} from "@oh-my-team/core";
import { assertNoSymlinkPath } from "./skill-files.js";
import { log } from "./logger.js";

export type WorkStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "review"
  | "done"
  | "failed"
  | "cancelled";

export interface WorkAttachment {
  name: string;
  /** Project-relative path under .oh-my-team/works/<id>/attachments/. */
  path: string;
  /** file:// URI handed to the host prompt. */
  uri: string;
  sha256: string;
  purpose?: string;
}

export interface WorkNote {
  fromRole: string;
  text: string;
  at: string;
}

export interface Work {
  id: string;
  ref: string;
  fromRole: string;
  toRole: string;
  goal: string;
  background: string;
  acceptance: string;
  boundaries?: string;
  attachments: WorkAttachment[];
  status: WorkStatus;
  result?: string;
  question?: string;
  answer?: string;
  requestId?: string;
  sessionID?: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  updatedAt: string;
  /** Local extension: work_note records, never injected or woken. */
  notes?: WorkNote[];
}

export interface WorksState {
  version: 1;
  nextRef: number;
  works: Work[];
  updatedAt: string;
}

export interface CreateWorkInput {
  /** Optional pre-generated id; work_delegate materializes attachments before creating the Work. */
  id?: string;
  fromRole: string;
  toRole: string;
  goal: string;
  background: string;
  acceptance: string;
  boundaries?: string;
  attachments?: WorkAttachment[];
  status?: WorkStatus;
  requestId?: string;
  when?: "now" | "queue";
  sessionID?: string;
}

export interface WorkPatch {
  status?: WorkStatus;
  result?: string;
  question?: string;
  answer?: string;
  sessionID?: string;
  attachments?: WorkAttachment[];
  startedAt?: string;
  endedAt?: string;
}

export interface TransitionOptions {
  expectedStatus?: WorkStatus;
}

export const ACTIVE_WORK_STATUSES: readonly WorkStatus[] = [
  "queued",
  "running",
  "waiting_input",
];

export const WORK_LIMITS = {
  goal: 8_000,
  background: 8_000,
  acceptance: 4_000,
  boundaries: 4_000,
  attachments: 8,
  queued: 50,
  result: 20_000,
  question: 4_000,
  answer: 4_000,
  note: 2_000,
  notes: 50,
  requestId: 200,
} as const;

export const WORK_ARCHIVE_KEEP_TERMINAL = 200;

const WORK_STATUSES: readonly WorkStatus[] = [
  "queued",
  "running",
  "waiting_input",
  "review",
  "done",
  "failed",
  "cancelled",
];
const WORK_STATUS_SET = new Set<WorkStatus>(WORK_STATUSES);
const TERMINAL_STATUSES = new Set<WorkStatus>(["done", "failed", "cancelled"]);

const WORK_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const ACTIVE_PRIORITY: Record<"running" | "waiting_input" | "queued", number> = {
  running: 0,
  waiting_input: 1,
  queued: 2,
};
const ALLOWED_TRANSITIONS: Record<WorkStatus, readonly WorkStatus[]> = {
  queued: ["running", "failed", "cancelled"],
  running: ["waiting_input", "review", "done", "failed", "cancelled"],
  waiting_input: ["running", "failed", "cancelled"],
  review: ["done", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
};

function worksLockFile(root: string): string {
  return join(resolve(root), ".oh-my-team", "works.lock");
}

/**
 * File lock, not just a process-local promise: the host can load more than one
 * plugin instance for the same project, and each watchEvents loop sees the same
 * event. A file lock makes a Work transition single-winner across instances.
 */
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 5;

interface WorksLockOwner {
  pid: number;
  time: number;
  token: string;
}

async function acquireWorksLock(root: string): Promise<() => Promise<void>> {
  const projectRoot = resolve(root);
  const path = worksLockFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await ensurePrivateDir(dirname(path));
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() <= deadline) {
    const token = randomUUID();
    try {
      const handle = await open(path, "wx", 0o600);
      const owner: WorksLockOwner = { pid: process.pid, time: Date.now(), token };
      try {
        await handle.writeFile(JSON.stringify(owner), "utf8");
      } finally {
        await handle.close().catch(() => undefined);
      }
      return async () => {
        try {
          const current = JSON.parse(await readFile(path, "utf8")) as {
            token?: unknown;
          };
          if (current?.token !== token) return;
        } catch {
          // Gone, torn, or taken over: never delete a lock this owner does not own.
          return;
        }
        await rm(path, { force: true }).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      const info = await stat(path).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        // rename is the arbitration: only one contender can move this inode.
        const stale = `${path}.stale-${randomUUID()}`;
        try {
          await rename(path, stale);
          await rm(stale, { force: true }).catch(() => undefined);
          continue;
        } catch {
          // Another instance won the takeover; retry acquisition.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
  throw new Error("timed out waiting for works lock");
}

export async function withWorksLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const release = await acquireWorksLock(root);
  try {
    return await work();
  } finally {
    await release();
  }
}

export function worksFile(root: string): string {
  return join(resolve(root), ".oh-my-team", "works.json");
}

export function worksDir(root: string, workId: string): string {
  if (!WORK_ID.test(workId) || workId === "." || workId === "..") {
    throw new Error(`invalid work id: ${workId}`);
  }
  return join(resolve(root), ".oh-my-team", "works", workId);
}

export function newWorkId(): string {
  return `w-${randomUUID()}`;
}

function defaultState(): WorksState {
  return { version: 1, nextRef: 1, works: [], updatedAt: nowIso() };
}

function normalizeWork(value: unknown): Work | undefined {
  if (!value || typeof value !== "object") return undefined;
  const work = value as Record<string, unknown>;
  if (
    typeof work.id !== "string" ||
    !WORK_ID.test(work.id) ||
    work.id === "." ||
    work.id === ".."
  ) {
    return undefined;
  }
  if (typeof work.status !== "string" || !WORK_STATUS_SET.has(work.status as WorkStatus)) {
    return undefined;
  }
  for (const field of ["fromRole", "toRole", "goal", "background", "acceptance"]) {
    if (typeof work[field] !== "string") return undefined;
  }
  const now = nowIso();
  return {
    ...(work as unknown as Work),
    ref: typeof work.ref === "string" && work.ref.trim() ? work.ref : work.id,
    attachments: Array.isArray(work.attachments)
      ? (work.attachments as WorkAttachment[])
      : [],
    createdAt: typeof work.createdAt === "string" ? work.createdAt : now,
    updatedAt: typeof work.updatedAt === "string" ? work.updatedAt : now,
  };
}

function normalizeState(value: unknown, root: string): WorksState {
  if (!value || typeof value !== "object") throw new Error("invalid works state");
  const state = value as Partial<WorksState>;
  if (state.version !== 1 || !Array.isArray(state.works)) {
    throw new Error("invalid works state");
  }
  const works: Work[] = [];
  let dropped = 0;
  for (const item of state.works) {
    const work = normalizeWork(item);
    if (work) works.push(work);
    else dropped += 1;
  }
  if (dropped > 0) log(root, "WARN", "works entries dropped", { dropped });
  return {
    version: 1,
    nextRef:
      typeof state.nextRef === "number" && Number.isInteger(state.nextRef) && state.nextRef > 0
        ? state.nextRef
        : 1,
    works,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : nowIso(),
  };
}

function corruptBackupPath(root: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(resolve(root), ".oh-my-team", `works.json.corrupt-${stamp}`);
}

async function quarantineCorruptWorks(root: string, path: string, error: unknown): Promise<void> {
  const backup = corruptBackupPath(root);
  try {
    assertProjectLocal(root, backup);
    await rename(path, backup);
    await chmod(backup, 0o600).catch(() => undefined);
    log(root, "WARN", "works.json corrupted; quarantined", { backup }, error);
  } catch (backupError) {
    log(root, "ERROR", "works.json corrupt backup failed", { path }, backupError);
  }
}

async function readWorksUnlocked(root: string): Promise<WorksState> {
  const projectRoot = resolve(root);
  const path = worksFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await assertNoSymlinkPath(projectRoot, path);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return defaultState();
    throw error;
  }
  try {
    return normalizeState(JSON.parse(raw), projectRoot);
  } catch (error) {
    await quarantineCorruptWorks(projectRoot, path, error);
    return defaultState();
  }
}

async function writeWorksUnlocked(root: string, state: WorksState): Promise<void> {
  const projectRoot = resolve(root);
  const path = worksFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await assertNoSymlinkPath(projectRoot, path);
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  assertProjectLocal(projectRoot, tmp);
  await writePrivateFile(tmp, `${JSON.stringify(state, null, 2)}\n`);
  await rename(tmp, path);
}

export function worksArchiveFile(root: string): string {
  return join(resolve(root), ".oh-my-team", "works-archive.jsonl");
}

function archiveKeep(): number {
  const raw = process.env.OH_MY_TEAM_ARCHIVE_KEEP;
  if (raw === undefined || raw.trim() === "") return WORK_ARCHIVE_KEEP_TERMINAL;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : WORK_ARCHIVE_KEEP_TERMINAL;
}

function terminalTime(work: Work): number {
  const value = work.endedAt ?? work.updatedAt ?? work.createdAt;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function terminalOrder(left: Work, right: Work): number {
  return (
    terminalTime(left) - terminalTime(right) ||
    String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")) ||
    left.id.localeCompare(right.id)
  );
}

async function appendArchive(root: string, works: Work[]): Promise<void> {
  const projectRoot = resolve(root);
  const path = worksArchiveFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await assertNoSymlinkPath(projectRoot, path);
  await ensurePrivateDir(dirname(path));
  const body = `${works.map((work) => JSON.stringify(work)).join("\n")}\n`;
  await appendFile(path, body, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

async function removeWorkAttachments(root: string, workId: string): Promise<void> {
  const projectRoot = resolve(root);
  try {
    const dir = worksDir(projectRoot, workId);
    assertProjectLocal(projectRoot, dir);
    await assertNoSymlinkPath(projectRoot, dir);
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  } catch (error) {
    log(root, "WARN", "archived work attachment cleanup failed", { workId }, error);
  }
}

/**
 * Keep only the newest terminal Works in works.json. The archive is written
 * before the trimmed state: if the append fails, the entries stay in state and
 * a later update retries them; active works are never considered.
 */
async function archiveTerminalWorks(root: string, state: WorksState): Promise<void> {
  const keep = archiveKeep();
  const terminals = state.works.filter((work) => TERMINAL_STATUSES.has(work.status));
  if (terminals.length <= keep) return;
  const extras = [...terminals].sort(terminalOrder).slice(0, terminals.length - keep);
  if (extras.length === 0) return;
  try {
    await appendArchive(root, extras);
  } catch (error) {
    log(root, "WARN", "works archive append failed; keeping entries", {
      count: extras.length,
    }, error);
    return;
  }
  const archived = new Set(extras.map((work) => work.id));
  state.works = state.works.filter((work) => !archived.has(work.id));
  state.updatedAt = nowIso();
  await writeWorksUnlocked(root, state);
  for (const work of extras) await removeWorkAttachments(root, work.id);
}

export async function readWorks(root: string): Promise<WorksState> {
  // Writers replace works.json with an atomic rename, so a lock-free reader
  // sees either the old or the new complete snapshot, never a torn file.
  return readWorksUnlocked(resolve(root));
}

/**
 * Serialized read-modify-write of works.json. The mutator sees the latest
 * state; returning false skips the write (for idempotent requestId hits).
 */
export async function updateWorks(
  root: string,
  mutate: (state: WorksState) => boolean | void | Promise<boolean | void>,
): Promise<WorksState> {
  const projectRoot = resolve(root);
  return withWorksLock(projectRoot, async () => {
    const state = await readWorksUnlocked(projectRoot);
    const changed = await mutate(state);
    if (changed === false) return state;
    state.updatedAt = nowIso();
    await writeWorksUnlocked(projectRoot, state);
    await archiveTerminalWorks(projectRoot, state);
    return state;
  });
}

function workKey(value: string): string {
  return value.trim().replace(/^#/, "");
}

export function findWorkIn(state: WorksState, idOrRef: string): Work | undefined {
  const key = workKey(idOrRef);
  if (!key) return undefined;
  return state.works.find(
    (work) =>
      work.id === key ||
      work.ref.toLowerCase() === key.toLowerCase() ||
      work.ref.toUpperCase() === key.toUpperCase(),
  );
}

export async function findWork(root: string, idOrRef: string): Promise<Work | undefined> {
  return findWorkIn(await readWorks(root), idOrRef);
}

export async function findArchivedWork(
  root: string,
  idOrRef: string,
): Promise<Work | undefined> {
  const projectRoot = resolve(root);
  const path = worksArchiveFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await assertNoSymlinkPath(projectRoot, path);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
  const key = workKey(idOrRef).toLowerCase();
  if (!key) return undefined;
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    try {
      const work = JSON.parse(line) as Work;
      if (
        work.id?.toLowerCase() === key ||
        work.ref?.toLowerCase() === key
      ) {
        return work;
      }
    } catch {
      // Ignore a torn line; a later intact line may still match.
    }
  }
  return undefined;
}

export async function findWorkByRequestId(
  root: string,
  requestId: string,
): Promise<Work | undefined> {
  const state = await readWorks(root);
  return state.works.find((work) => work.requestId === requestId);
}

export async function activeWorkForSession(
  root: string,
  sessionID: string,
): Promise<Work | undefined> {
  const state = await readWorks(root);
  return state.works
    .filter(
      (work) =>
        work.sessionID === sessionID && ACTIVE_WORK_STATUSES.includes(work.status),
    )
    .sort(
      (a, b) =>
        ACTIVE_PRIORITY[a.status as keyof typeof ACTIVE_PRIORITY] -
          ACTIVE_PRIORITY[b.status as keyof typeof ACTIVE_PRIORITY] ||
        b.updatedAt.localeCompare(a.updatedAt),
    )[0];
}

export async function activeWorkForRole(
  root: string,
  role: string,
): Promise<Work | undefined> {
  const state = await readWorks(root);
  return state.works
    .filter(
      (work) =>
        work.toRole === role && ACTIVE_WORK_STATUSES.includes(work.status),
    )
    .sort(
      (a, b) =>
        ACTIVE_PRIORITY[a.status as keyof typeof ACTIVE_PRIORITY] -
          ACTIVE_PRIORITY[b.status as keyof typeof ACTIVE_PRIORITY] ||
        b.updatedAt.localeCompare(a.updatedAt),
    )[0];
}

export async function listQueuedWorks(root: string, toRole: string): Promise<Work[]> {
  const state = await readWorks(root);
  return state.works
    .filter((work) => work.status === "queued" && work.toRole === toRole)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function nextRef(state: WorksState): string {
  const refs = new Set(state.works.map((work) => work.ref.toUpperCase()));
  let at = Math.max(1, state.nextRef);
  while (refs.has(`W${at}`)) at += 1;
  state.nextRef = at + 1;
  return `W${at}`;
}

function fieldSize(value: string): number {
  return Array.from(value).length;
}

function assertWorkFields(input: CreateWorkInput): void {
  const limits: Array<[string, string | undefined, number]> = [
    ["goal", input.goal, WORK_LIMITS.goal],
    ["background", input.background, WORK_LIMITS.background],
    ["acceptance", input.acceptance, WORK_LIMITS.acceptance],
    ["boundaries", input.boundaries, WORK_LIMITS.boundaries],
  ];
  for (const [name, value, limit] of limits) {
    if (value !== undefined && fieldSize(value) > limit) {
      throw new Error(`${name} exceeds ${limit} characters`);
    }
  }
  if ((input.attachments?.length ?? 0) > WORK_LIMITS.attachments) {
    throw new Error(`attachments exceed ${WORK_LIMITS.attachments} files`);
  }
  if (input.requestId && fieldSize(input.requestId) > WORK_LIMITS.requestId) {
    throw new Error(`requestId exceeds ${WORK_LIMITS.requestId} characters`);
  }
}

export async function createWork(root: string, input: CreateWorkInput): Promise<Work> {
  let created: Work | undefined;
  let existing: Work | undefined;
  await updateWorks(root, (state) => {
    if (input.requestId) {
      existing = state.works.find((work) => work.requestId === input.requestId);
      if (existing) return false;
    }
    assertWorkFields(input);
    const status = input.status ?? "queued";
    if (status !== "queued") {
      const active = state.works.find(
        (work) =>
          work.toRole === input.toRole &&
          (work.status === "running" || work.status === "waiting_input"),
      );
      if (active) {
        throw new Error(
          `role ${input.toRole} already has active work #${active.ref} (${active.status})`,
        );
      }
    }
    if (
      status === "queued" &&
      state.works.filter(
        (work) => work.status === "queued" && work.toRole === input.toRole,
      ).length >= WORK_LIMITS.queued
    ) {
      throw new Error(`work queue for ${input.toRole} is full (${WORK_LIMITS.queued})`);
    }
    const id = input.id ?? newWorkId();
    if (!WORK_ID.test(id) || id === "." || id === "..") {
      throw new Error(`invalid work id: ${id}`);
    }
    if (state.works.some((work) => work.id === id)) {
      throw new Error(`work id already exists: ${id}`);
    }
    const now = nowIso();
    const work: Work = {
      id,
      ref: nextRef(state),
      fromRole: input.fromRole,
      toRole: input.toRole,
      goal: input.goal,
      background: input.background,
      acceptance: input.acceptance,
      ...(input.boundaries ? { boundaries: input.boundaries } : {}),
      attachments: input.attachments ?? [],
      status,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.sessionID ? { sessionID: input.sessionID } : {}),
      createdAt: now,
      ...(input.status === "running" ? { startedAt: now } : {}),
      updatedAt: now,
    };
    state.works.push(work);
    created = work;
    return true;
  });
  return created ?? existing!;
}

/**
 * Apply one state transition/patch. `expectedStatus` makes queue claiming
 * atomic: a stale reader cannot claim a Work another pump already started.
 */
export async function transitionWork(
  root: string,
  idOrRef: string,
  patch: WorkPatch,
  options: TransitionOptions = {},
): Promise<Work | undefined> {
  let result: Work | undefined;
  await updateWorks(root, (state) => {
    const work = findWorkIn(state, idOrRef);
    if (!work) throw new Error(`work not found: ${idOrRef}`);
    if (options.expectedStatus && work.status !== options.expectedStatus) return false;
    if (patch.status && patch.status !== work.status) {
      if (!ALLOWED_TRANSITIONS[work.status].includes(patch.status)) {
        throw new Error(`invalid work transition ${work.status} -> ${patch.status}`);
      }
    }
    if ((patch.status ?? work.status) === "running") {
      const busy = state.works.find(
        (candidate) =>
          candidate.id !== work.id &&
          candidate.toRole === work.toRole &&
          (candidate.status === "running" || candidate.status === "waiting_input"),
      );
      if (busy) return false;
    }
    if (patch.status && patch.status !== work.status) {
      work.status = patch.status;
      if (patch.status === "running" && !work.startedAt) work.startedAt = nowIso();
      if (["done", "failed", "cancelled"].includes(patch.status) && !work.endedAt) {
        work.endedAt = nowIso();
      }
    }
    if (patch.result !== undefined) {
      work.result = Array.from(patch.result).slice(0, WORK_LIMITS.result).join("");
    }
    if (patch.question !== undefined) {
      work.question = Array.from(patch.question).slice(0, WORK_LIMITS.question).join("");
    }
    if (patch.answer !== undefined) {
      work.answer = Array.from(patch.answer).slice(0, WORK_LIMITS.answer).join("");
    }
    if (patch.sessionID !== undefined) work.sessionID = patch.sessionID;
    if (patch.attachments !== undefined) work.attachments = patch.attachments;
    if (patch.startedAt !== undefined) work.startedAt = patch.startedAt;
    if (patch.endedAt !== undefined) work.endedAt = patch.endedAt;
    work.updatedAt = nowIso();
    result = { ...work };
    return true;
  });
  return result;
}

export async function appendWorkNote(
  root: string,
  idOrRef: string,
  note: WorkNote,
): Promise<Work | undefined> {
  let result: Work | undefined;
  await updateWorks(root, (state) => {
    const work = findWorkIn(state, idOrRef);
    if (!work) throw new Error(`work not found: ${idOrRef}`);
    const text = Array.from(note.text).slice(0, WORK_LIMITS.note).join("");
    work.notes = [...(work.notes ?? []), { ...note, text }].slice(-WORK_LIMITS.notes);
    work.updatedAt = nowIso();
    result = { ...work };
    return true;
  });
  return result;
}
