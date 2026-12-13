import { randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  assertProjectLocal,
  ensurePrivateDir,
  nowIso,
  readTeamState,
  writePrivateFile,
} from "@oh-my-team/core";
import { log } from "./logger.js";
import { withWorksLock } from "./works-store.js";
import { assertNoSymlinkPath } from "./skill-files.js";
import type { Ctx } from "./state-sync.js";

export interface WorkNotice {
  id: string;
  fromRole: string;
  sessionID: string;
  text: string;
  at: string;
}

const NOTICE_DEFAULT_MS = 2_500;
const NOTICE_MAX_MS = 30_000;
const NOTICE_MAX_ENTRIES = 100;
const NOTICE_MAX_LINES = 10;

const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function workNoticesFile(root: string): string {
  return join(resolve(root), ".oh-my-team", "work-notices.json");
}

function windowMs(): number {
  const raw = process.env.OH_MY_TEAM_WORK_NOTICE_MS;
  if (raw === undefined || raw.trim() === "") return NOTICE_DEFAULT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return NOTICE_DEFAULT_MS;
  return Math.min(NOTICE_MAX_MS, Math.max(0, Math.floor(value)));
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function timerKey(root: string, role: string): string {
  return `${resolve(root)}\u0000${role}`;
}

async function readNotices(root: string): Promise<WorkNotice[]> {
  const path = workNoticesFile(root);
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    log(root, "WARN", "work notice read failed", { path }, error);
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) throw new Error("not an array");
    return parsed
      .filter(
        (entry): entry is WorkNotice =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as WorkNotice).id === "string" &&
          typeof (entry as WorkNotice).fromRole === "string" &&
          typeof (entry as WorkNotice).sessionID === "string" &&
          typeof (entry as WorkNotice).text === "string" &&
          typeof (entry as WorkNotice).at === "string",
      )
      .slice(-NOTICE_MAX_ENTRIES);
  } catch (error) {
    log(root, "WARN", "work notice parse failed; dropping", { path }, error);
    return [];
  }
}

async function writeNotices(root: string, notices: WorkNotice[]): Promise<void> {
  const path = workNoticesFile(root);
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writePrivateFile(tmp, `${JSON.stringify(notices, null, 2)}\n`);
  await rename(tmp, path);
}

function sessionIDForRole(
  state: Awaited<ReturnType<typeof readTeamState>>,
  role: string,
): string | undefined {
  if (role === "chief") return state.managerSessionID;
  return state.sessions.find((session) => session.role === role)?.sessionID;
}

interface SessionInfoLike {
  projectID?: string;
  location?: { directory?: string };
  parentID?: string;
  time?: { busy?: number; idle?: number };
}

interface SessionCheck {
  ok: boolean;
  info?: SessionInfoLike;
  reason?: string;
}

/** Validate a team session before prompting; a failed get is treated as unknown. */
export async function sessionInfoFor(
  ctx: Ctx,
  root: string,
  sessionID: string,
): Promise<SessionCheck> {
  const get = ctx.session.get;
  if (typeof get !== "function") return { ok: true };
  let info: SessionInfoLike;
  try {
    info = (await get({ sessionID })) as SessionInfoLike;
  } catch (error) {
    log(root, "WARN", "work session check failed; allowing", { sessionID }, error);
    return { ok: true };
  }
  if (info.projectID !== undefined && info.projectID !== ctx.location.project.id) {
    return { ok: false, reason: `project ${info.projectID} != ${ctx.location.project.id}` };
  }
  if (info.location?.directory) {
    try {
      assertProjectLocal(root, info.location.directory);
    } catch {
      return { ok: false, reason: "session directory escapes project root" };
    }
  }
  if (info.parentID) return { ok: false, reason: "nested/subagent session" };
  return { ok: true, info };
}

async function promptSession(
  ctx: Ctx,
  root: string,
  role: string,
  sessionID: string,
  text: string,
  metadata: Record<string, string | boolean>,
): Promise<boolean> {
  const check = await sessionInfoFor(ctx, root, sessionID);
  if (!check.ok) {
    log(root, "WARN", "work notify skipped: invalid session", {
      role,
      sessionID,
      reason: check.reason,
    });
    return false;
  }
  try {
    await ctx.session.prompt({
      sessionID,
      text,
      delivery: "steer",
      metadata: { "oh-my-team": metadata },
    });
    return true;
  } catch (error) {
    log(root, "WARN", "work notification failed", { role }, error);
    return false;
  }
}

export async function promptRole(
  ctx: Ctx,
  root: string,
  role: string,
  text: string,
  metadata: Record<string, string | boolean>,
): Promise<boolean> {
  const state = await readTeamState(root).catch(() => undefined);
  const sessionID = state ? sessionIDForRole(state, role) : undefined;
  if (!sessionID) {
    log(root, "WARN", "work notify skipped", { role });
    return false;
  }
  return promptSession(ctx, root, role, sessionID, text, metadata);
}

function scheduleFlush(ctx: Ctx, root: string, role: string): void {
  const ms = windowMs();
  const key = timerKey(root, role);
  if (ms === 0) {
    void flushWorkNotices(ctx, root).catch((error) => {
      log(root, "WARN", "work notice flush failed", { role }, error);
    });
    return;
  }
  if (timers.has(key)) return;
  const timer = setTimeout(() => {
    timers.delete(key);
    void flushWorkNotices(ctx, root).catch((error) => {
      log(root, "WARN", "work notice flush failed", { role }, error);
    });
  }, ms);
  const handle = timer as ReturnType<typeof setTimeout> & { unref?: () => void };
  handle.unref?.();
  timers.set(key, timer);
}

/** Append a notice to the cross-instance file queue. */
export async function queueWorkNotice(
  ctx: Ctx,
  root: string,
  work: { fromRole: string },
  text: string,
): Promise<void> {
  const state = await readTeamState(root).catch(() => undefined);
  const sessionID = state ? sessionIDForRole(state, work.fromRole) : undefined;
  if (!sessionID) {
    log(root, "WARN", "work notice skipped: caller session missing", {
      role: work.fromRole,
    });
    return;
  }
  await withWorksLock(root, async () => {
    const notices = await readNotices(root);
    notices.push({
      id: randomUUID(),
      fromRole: work.fromRole,
      sessionID,
      text: oneLine(text),
      at: nowIso(),
    });
    while (notices.length > NOTICE_MAX_ENTRIES) {
      const dropped = notices.shift();
      log(root, "WARN", "work notice queue full; dropped oldest", {
        id: dropped?.id,
      });
    }
    await writeNotices(root, notices);
  });
  if (windowMs() === 0) {
    await flushWorkNotices(ctx, root);
    return;
  }
  scheduleFlush(ctx, root, work.fromRole);
}

/** Drain the queue under the works lock, then send one prompt per caller role. */
export async function flushWorkNotices(ctx: Ctx, root: string): Promise<void> {
  let drained: WorkNotice[] = [];
  await withWorksLock(root, async () => {
    const notices = await readNotices(root);
    if (notices.length === 0) return;
    drained = notices;
    await writeNotices(root, []);
  });
  if (drained.length === 0) return;

  const groups = new Map<string, WorkNotice[]>();
  for (const notice of drained) {
    const group = groups.get(notice.fromRole) ?? [];
    group.push(notice);
    groups.set(notice.fromRole, group);
  }
  for (const [role, group] of groups) {
    const lines = group.slice(0, NOTICE_MAX_LINES).map((notice) => notice.text);
    const more = group.length - lines.length;
    const text = `${lines.join("\n")}${
      more > 0 ? `\n…(${more} more; see work_status)` : ""
    }`;
    await promptSession(ctx, root, role, group[0]!.sessionID, text, {
      notify: true,
    });
  }
}

/** Reload recovery: schedule pending notices without blocking setup. */
export async function resumeWorkNotices(ctx: Ctx, root: string): Promise<void> {
  try {
    const notices = await withWorksLock(root, async () => readNotices(root));
    if (notices.length === 0) return;
    if (windowMs() === 0) {
      await flushWorkNotices(ctx, root);
      return;
    }
    for (const role of new Set(notices.map((notice) => notice.fromRole))) {
      scheduleFlush(ctx, root, role);
    }
  } catch (error) {
    log(root, "WARN", "work notice resume failed", undefined, error);
  }
}

/** Test helper: clear pending timers. */
export function resetWorkNoticeBuffers(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
}
