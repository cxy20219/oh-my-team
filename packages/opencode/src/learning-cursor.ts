import { readTeamState } from "@oh-my-team/core";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  deviceCursor,
  LEARNING_CHAR_BUDGET,
  LEARNING_MESSAGES_PER_SESSION,
  LEARNING_MAX_SESSIONS,
  LEARNING_WINDOW_NO_TIMESTAMP,
  type LearningDeviceCursor,
  type LearningSchedule,
} from "./learning-store.js";
import { log } from "./logger.js";
import type { Ctx } from "./state-sync.js";

export interface CollectedLearningMessage {
  ref: string;
  sessionID: string;
  messageID: string;
  type: "user" | "assistant";
  text: string;
  createdAt?: string;
}

export interface LearningBatch {
  text: string;
  messages: CollectedLearningMessage[];
  sessions: number;
  chars: number;
  truncated: boolean;
  warnings: string[];
  /** Latest message seen per session, used to advance the cursor on success. */
  latest: Record<string, { messageID: string; at?: string }>;
  /** short ref (`m1`) -> `sessionID#messageID` */
  refs: Record<string, string>;
  /** Sessions that no longer exist on this device. */
  missing?: string[];
}

export interface CollectLearningOptions {
  sessionID?: string;
  agentID?: string;
  force?: boolean;
  now?: Date;
}

function dateKeyFor(date: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function dateKey(now: Date, timezone: string): string {
  return dateKeyFor(now, timezone);
}

export function dayStartFor(now: Date, timezone: string): Date {
  // The exact instant is only used as a lower bound; comparing date keys is
  // timezone-correct without hand-rolling offset math.
  return new Date(now.getTime() - 48 * 60 * 60 * 1000);
}

function textOf(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const value = message as {
    text?: unknown;
    content?: unknown;
  };
  if (typeof value.text === "string") return value.text;
  if (!Array.isArray(value.content)) return "";
  return value.content
    .filter(
      (part): part is { type?: string; text?: string } =>
        Boolean(part) && typeof part === "object",
    )
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

function messageType(message: unknown): "user" | "assistant" | undefined {
  const type = (message as { type?: unknown })?.type;
  return type === "user" || type === "assistant" ? type : undefined;
}

function messageID(message: unknown): string {
  const id = (message as { id?: unknown })?.id;
  return typeof id === "string" ? id : "";
}

function createdAt(message: unknown): string | undefined {
  const time = (message as { time?: { created?: unknown } })?.time;
  const created = time?.created;
  if (typeof created === "number") return new Date(created).toISOString();
  if (typeof created === "string" && !Number.isNaN(Date.parse(created))) {
    return new Date(created).toISOString();
  }
  const direct = (message as { createdAt?: unknown })?.createdAt;
  if (typeof direct === "string" && !Number.isNaN(Date.parse(direct))) {
    return new Date(direct).toISOString();
  }
  return undefined;
}

function isPluginMeta(message: unknown): boolean {
  const meta = (message as { metadata?: unknown })?.metadata;
  if (!meta || typeof meta !== "object") return false;
  const value = (meta as Record<string, unknown>)["oh-my-team"];
  if (!value) return false;
  const kind =
    typeof value === "object" ? (value as { kind?: unknown }).kind : value;
  return (
    kind === true ||
    kind === "maintenance" ||
    kind === "wake" ||
    kind === "learning" ||
    kind === "notification"
  );
}

async function discoverSessions(
  ctx: Ctx,
  root: string,
  role: string,
  options: CollectLearningOptions,
): Promise<{ sessions: string[]; warnings: string[]; missing: string[] }> {
  const warnings: string[] = [];
  const ids = new Set<string>();
  try {
    const state = await readTeamState(root);
    for (const session of state.sessions) {
      if (session.role !== role) continue;
      if (session.sessionID) ids.add(session.sessionID);
    }
  } catch {
    // no state yet
  }
  if (options.sessionID) ids.add(options.sessionID);
  const sessions = [...ids].slice(0, LEARNING_MAX_SESSIONS);
  if (ids.size > sessions.length) {
    warnings.push(`session limit reached; reviewing ${sessions.length} of ${ids.size}`);
  }
  const missing: string[] = [];
  const projectID = ctx.location?.project?.id;
  for (const sessionID of [...sessions]) {
    try {
      const info = (await ctx.session.get({ sessionID })) as {
        projectID?: string;
        location?: { directory?: string };
      };
      if (projectID && info.projectID && info.projectID !== projectID) {
        sessions.splice(sessions.indexOf(sessionID), 1);
        warnings.push(`session ${sessionID} belongs to another project`);
        continue;
      }
      const directory = info.location?.directory;
      if (directory) {
        const rel = relative(resolve(root), resolve(directory));
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          sessions.splice(sessions.indexOf(sessionID), 1);
          warnings.push(`session ${sessionID} is outside the project`);
        }
      }
    } catch {
      missing.push(sessionID);
      sessions.splice(sessions.indexOf(sessionID), 1);
      warnings.push(`session ${sessionID} is missing`);
    }
  }
  return { sessions, warnings, missing };
}

export async function collectLearningBatch(
  ctx: Ctx,
  root: string,
  role: string,
  schedule: LearningSchedule,
  deviceID: string,
  options: CollectLearningOptions = {},
): Promise<LearningBatch> {
  const now = options.now ?? new Date();
  const today = dateKey(now, schedule.timezone);
  const cursor = deviceCursor(schedule, deviceID);
  const discovered = await discoverSessions(ctx, root, role, options);
  const warnings = [...discovered.warnings];
  const perSession: Array<{
    sessionID: string;
    messages: Array<{ id: string; type: "user" | "assistant"; text: string; at?: string }>;
    latest?: { messageID: string; at?: string };
  }> = [];
  let sessionTruncated = false;

  for (const sessionID of discovered.sessions) {
    let messages: unknown[];
    try {
      messages = (await ctx.session.context({ sessionID })) as unknown[];
    } catch (error) {
      warnings.push(`session ${sessionID} context read failed`);
      log(root, "WARN", "learning session context failed", { sessionID }, error);
      continue;
    }
    const ordered = messages
      .map((message, index) => ({ message, index, at: createdAt(message) }))
      .sort((a, b) => {
        if (a.at && b.at && a.at !== b.at) return a.at.localeCompare(b.at);
        return a.index - b.index;
      })
      .map((item) => item.message);

    const sessionCursor = cursor.sessions[sessionID];
    let start = -1;
    if (!options.force && sessionCursor?.lastMessageID) {
      const found = ordered.findIndex(
        (message) => messageID(message) === sessionCursor.lastMessageID,
      );
      if (found >= 0) {
        start = found + 1;
      } else if (sessionCursor.lastMessageAt) {
        warnings.push(`cursor message missing for ${sessionID}; falling back to timestamp`);
        const index = ordered.findIndex(
          (message) => (createdAt(message) ?? "") >= sessionCursor.lastMessageAt!,
        );
        start = index >= 0 ? index : -1;
      } else {
        warnings.push(`cursor message missing for ${sessionID}; falling back to today window`);
      }
    }
    if (start < 0) {
      const timed = ordered.some((message) => createdAt(message));
      if (!timed) {
        start = Math.max(0, ordered.length - LEARNING_WINDOW_NO_TIMESTAMP);
      } else {
        const firstToday = ordered.findIndex(
          (message) => dateKeyFor(new Date(createdAt(message) ?? 0), schedule.timezone) === today,
        );
        start = firstToday >= 0 ? firstToday : ordered.length;
      }
    }
    const selected = ordered.slice(start);
    const filtered: Array<{
      id: string;
      type: "user" | "assistant";
      text: string;
      at?: string;
    }> = [];
    let lastSeen: { messageID: string; at?: string } | undefined;
    const seen = new Set<string>();
    for (const message of selected) {
      const id = messageID(message);
      const at = createdAt(message);
      if (id) lastSeen = { messageID: id, ...(at ? { at } : {}) };
      if (isPluginMeta(message)) continue;
      const type = messageType(message);
      if (!type) continue;
      const text = textOf(message).trim();
      if (!text) continue;
      const key = `${sessionID}:${id}`;
      if (id && seen.has(key)) continue;
      if (id) seen.add(key);
      filtered.push({
        id,
        type,
        text: text.slice(0, 2_000),
        ...(at ? { at } : {}),
      });
    }
    const limited = filtered.slice(-LEARNING_MESSAGES_PER_SESSION);
    if (filtered.length > limited.length) {
      sessionTruncated = true;
      warnings.push(`session ${sessionID} truncated to 200 messages`);
    }
    perSession.push({
      sessionID,
      messages: limited,
      ...(lastSeen ? { latest: lastSeen } : {}),
    });
  }

  const flat = perSession
    .flatMap((session) =>
      session.messages.map((message) => ({ ...message, sessionID: session.sessionID })),
    )
    .sort((a, b) => {
      if (a.at && b.at && a.at !== b.at) return a.at.localeCompare(b.at);
      return a.sessionID.localeCompare(b.sessionID);
    });

  let chars = flat.reduce((total, message) => total + Array.from(message.text).length, 0);
  let truncated = sessionTruncated;
  while (chars > LEARNING_CHAR_BUDGET && flat.length > 0) {
    const removed = flat.shift();
    chars -= Array.from(removed?.text ?? "").length;
    truncated = true;
  }
  if (truncated) warnings.push(`conversation truncated to ${LEARNING_CHAR_BUDGET} characters`);

  const messages: CollectedLearningMessage[] = [];
  const refs: Record<string, string> = {};
  flat.forEach((message, index) => {
    const ref = `m${index + 1}`;
    refs[ref] = `${message.sessionID}#${message.id}`;
    messages.push({
      ref,
      sessionID: message.sessionID,
      messageID: message.id,
      type: message.type,
      text: message.text,
      ...(message.at ? { createdAt: message.at } : {}),
    });
  });
  const latest: Record<string, { messageID: string; at?: string }> = {};
  for (const session of perSession) {
    if (session.latest) latest[session.sessionID] = session.latest;
  }
  const text = messages
    .map(
      (message) =>
        `[${message.ref}] ${message.type} (${message.sessionID}): ${message.text.replace(/</g, "&lt;").replace(/>/g, "&gt;")}`,
    )
    .join("\n");
  return {
    text,
    messages,
    sessions: perSession.length,
    chars,
    truncated,
    warnings,
    latest,
    refs,
    missing: discovered.missing,
  };
}

/** Advance this device's cursor after a successful committed review. */
export function commitCursor(
  schedule: LearningSchedule,
  deviceID: string,
  batch: LearningBatch,
  at = new Date().toISOString(),
): LearningDeviceCursor {
  const current = deviceCursor(schedule, deviceID);
  const sessions = { ...current.sessions };
  for (const [sessionID, latest] of Object.entries(batch.latest)) {
    const previous = sessions[sessionID];
    sessions[sessionID] = {
      ...(previous ?? { firstSeenAt: at }),
      lastMessageID: latest.messageID,
      ...(latest.at ? { lastMessageAt: latest.at } : {}),
      lastReviewedAt: at,
      status: "active",
      firstSeenAt: previous?.firstSeenAt ?? latest.at ?? at,
    };
  }
  for (const sessionID of batch.missing ?? []) {
    const previous = sessions[sessionID];
    if (!previous) continue;
    sessions[sessionID] = { ...previous, status: "missing", missingAt: at };
  }
  const entries = Object.entries(sessions);
  if (entries.length > 50) {
    entries.sort((a, b) => {
      const aMissing = a[1].status === "missing" ? (a[1].missingAt ?? "") : "9999";
      const bMissing = b[1].status === "missing" ? (b[1].missingAt ?? "") : "9999";
      return aMissing.localeCompare(bMissing);
    });
    for (const [sessionID] of entries.slice(0, entries.length - 50)) {
      delete sessions[sessionID];
    }
  }
  return { updatedAt: at, sessions };
}

export function markMissingSessions(
  cursor: LearningDeviceCursor,
  missing: string[],
  at = new Date().toISOString(),
): LearningDeviceCursor {
  if (missing.length === 0) return cursor;
  const sessions = { ...cursor.sessions };
  for (const sessionID of missing) {
    const previous = sessions[sessionID];
    if (!previous) continue;
    sessions[sessionID] = {
      ...previous,
      status: "missing",
      missingAt: at,
    };
  }
  return { updatedAt: at, sessions };
}
