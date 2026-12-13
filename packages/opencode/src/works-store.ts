import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
  assertProjectLocal,
  ensurePrivateDir,
  nowIso,
  writePrivateFile,
} from "@oh-my-team/core";
import { assertNoSymlinkPath } from "./skill-files.js";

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
  parentId?: string;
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
  followUpTo?: string;
  deliverTo: "caller" | "user";
  when: "now" | "queue";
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
  parentId?: string;
  fromRole: string;
  toRole: string;
  goal: string;
  background: string;
  acceptance: string;
  boundaries?: string;
  attachments?: WorkAttachment[];
  status?: WorkStatus;
  requestId?: string;
  followUpTo?: string;
  deliverTo?: "caller" | "user";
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
} as const;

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
async function acquireWorksLock(root: string): Promise<() => Promise<void>> {
  const projectRoot = resolve(root);
  const path = worksLockFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await ensurePrivateDir(dirname(path));
  for (let attempt = 0; attempt < 400; attempt += 1) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8");
      await handle.close();
      return async () => {
        await rm(path, { force: true }).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      const info = await stat(path).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > 30_000) {
        await rm(path, { force: true }).catch(() => undefined);
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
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

function normalizeState(value: unknown): WorksState {
  if (!value || typeof value !== "object") return defaultState();
  const state = value as Partial<WorksState>;
  if (state.version !== 1 || !Array.isArray(state.works)) {
    throw new Error("invalid works state");
  }
  return {
    version: 1,
    nextRef:
      typeof state.nextRef === "number" && Number.isInteger(state.nextRef) && state.nextRef > 0
        ? state.nextRef
        : 1,
    works: state.works.filter((work): work is Work => Boolean(work && typeof work === "object")),
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : nowIso(),
  };
}

async function readWorksUnlocked(root: string): Promise<WorksState> {
  const projectRoot = resolve(root);
  const path = worksFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await assertNoSymlinkPath(projectRoot, path);
  try {
    return normalizeState(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return defaultState();
    throw error;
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

export async function readWorks(root: string): Promise<WorksState> {
  const projectRoot = resolve(root);
  return withWorksLock(projectRoot, () => readWorksUnlocked(projectRoot));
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

function assertParentAllowed(
  state: WorksState,
  parentId: string | undefined,
  toRole: string,
  workId?: string,
): void {
  if (!parentId) return;
  if (workId && workId === parentId) throw new Error("work parent cycle detected");
  const seen = new Set<string>();
  let current: Work | undefined = state.works.find((work) => work.id === parentId);
  if (!current) throw new Error(`parent work not found: ${parentId}`);
  while (current) {
    if (seen.has(current.id)) throw new Error("work parent cycle detected");
    seen.add(current.id);
    if (
      current.status === "waiting_input" &&
      (current.toRole === toRole || current.fromRole === toRole)
    ) {
      throw new Error(`cannot delegate back to waiting ancestor #${current.ref}`);
    }
    const nextId: string | undefined = current.parentId;
    current = nextId
      ? state.works.find((work) => work.id === nextId)
      : undefined;
  }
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
    if (
      (input.status ?? "queued") === "queued" &&
      state.works.filter(
        (work) => work.status === "queued" && work.toRole === input.toRole,
      ).length >= WORK_LIMITS.queued
    ) {
      throw new Error(`work queue for ${input.toRole} is full (${WORK_LIMITS.queued})`);
    }
    assertParentAllowed(state, input.parentId, input.toRole, input.id);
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
      ...(input.parentId ? { parentId: input.parentId } : {}),
      fromRole: input.fromRole,
      toRole: input.toRole,
      goal: input.goal,
      background: input.background,
      acceptance: input.acceptance,
      ...(input.boundaries ? { boundaries: input.boundaries } : {}),
      attachments: input.attachments ?? [],
      status: input.status ?? "queued",
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.followUpTo ? { followUpTo: input.followUpTo } : {}),
      deliverTo: input.deliverTo ?? "caller",
      when: input.when ?? "now",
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
      work.status = patch.status;
      if (patch.status === "running" && !work.startedAt) work.startedAt = nowIso();
      if (["done", "failed", "cancelled"].includes(patch.status) && !work.endedAt) {
        work.endedAt = nowIso();
      }
    }
    if (patch.result !== undefined) {
      work.result = Array.from(patch.result).slice(0, WORK_LIMITS.result).join("");
    }
    if (patch.question !== undefined) work.question = patch.question;
    if (patch.answer !== undefined) work.answer = patch.answer;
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
    work.notes = [...(work.notes ?? []), note];
    work.updatedAt = nowIso();
    result = { ...work };
    return true;
  });
  return result;
}

/** Test/diagnostic helper: true when the works file exists. */
export async function worksFileExists(root: string): Promise<boolean> {
  try {
    return (await stat(worksFile(root))).isFile();
  } catch {
    return false;
  }
}

/** Project-relative path used in prompts and attachments. */
export function workRelativePath(root: string, absolute: string): string {
  const rel = relative(resolve(root), resolve(absolute));
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) {
    throw new Error(`path escapes project root: ${absolute}`);
  }
  return rel;
}
