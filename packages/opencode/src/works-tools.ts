import { rm } from "node:fs/promises";
import {
  assertProjectLocal,
  MARK_LIMITS,
  nowIso,
  readTeamState,
  type TeamSession,
  type TeamState,
  type TeamStatus,
} from "@oh-my-team/core";
import { attachmentsByName } from "./attachments.js";
import { log } from "./logger.js";
import { recordSkillOutcome } from "./learning-usage.js";
import { readAssistantSnapshot } from "./session-latest.js";
import { updateTeamState } from "./state-queue.js";
import { renderWorkEnvelope } from "./work-envelope.js";
import { renderWorkBoard, renderWorkData, renderWorkDetail } from "./work-board.js";
import { assertNoSymlinkPath } from "./skill-files.js";
import { resolveTeamRole, type TeamRole } from "./team-role.js";
import type { Ctx } from "./state-sync.js";
import {
  activeWorkForRole,
  activeWorkForSession,
  appendWorkNote,
  createWork,
  findArchivedWork,
  findWork,
  findWorkByRequestId,
  listQueuedWorks,
  newWorkId,
  readWorks,
  transitionWork,
  worksDir,
  type Work,
  type WorkStatus,
} from "./works-store.js";
import {
  materializeWorkAttachments,
  type WorkAttachmentSource,
} from "./works-attachments.js";

interface ToolContext {
  sessionID?: string;
  agent?: string;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clip(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit).join("")}…`;
}

function roleLabel(role: string): string {
  return role === "chief" ? "Chief" : role;
}

/** Remove an abandoned Work attachment directory without masking the cause. */
async function removeWorkDir(root: string, workId: string): Promise<void> {
  const dir = worksDir(root, workId);
  try {
    assertProjectLocal(root, dir);
    await assertNoSymlinkPath(root, dir);
  } catch (error) {
    log(root, "WARN", "work dir cleanup refused", { workId, dir }, error);
    return;
  }
  await rm(dir, { recursive: true, force: true }).catch((error) => {
    log(root, "WARN", "work dir cleanup failed", { workId, dir }, error);
  });
}

async function teamState(root: string): Promise<TeamState> {
  try {
    return await readTeamState(root);
  } catch {
    throw new Error("team state not found; run team-init first");
  }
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
async function sessionInfoFor(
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

const NOTICE_DEFAULT_MS = 2_500;
const NOTICE_MAX_MS = 30_000;
const NOTICE_MAX_LINES = 10;

interface NoticeBuffer {
  ctx: Ctx;
  root: string;
  role: string;
  first: Work;
  lines: string[];
  timer: ReturnType<typeof setTimeout>;
}

const noticeBuffers = new Map<string, NoticeBuffer>();

function noticeWindowMs(): number {
  const raw = process.env.OH_MY_TEAM_WORK_NOTICE_MS;
  if (raw === undefined || raw.trim() === "") return NOTICE_DEFAULT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return NOTICE_DEFAULT_MS;
  return Math.min(NOTICE_MAX_MS, Math.max(0, Math.floor(value)));
}

function noticeKey(root: string, role: string): string {
  return `${root}\u0000${role}`;
}

async function flushNotice(key: string): Promise<void> {
  const buffer = noticeBuffers.get(key);
  if (!buffer) return;
  noticeBuffers.delete(key);
  const lines = buffer.lines.slice(0, NOTICE_MAX_LINES);
  const more = buffer.lines.length - lines.length;
  const text = `${lines.join("\n")}${
    more > 0 ? `\n…(${more} more; see work_status)` : ""
  }`;
  await promptRole(buffer.ctx, buffer.root, buffer.role, text, {
    work: buffer.first.id,
    ref: buffer.first.ref,
    notify: true,
  });
}

/**
 * Completion/failure notices are buffered per caller for a short window so a
 * burst of finished Works produces one prompt. Ask/answer stay immediate.
 */
export async function notifyCallerSoon(
  ctx: Ctx,
  root: string,
  work: Work,
  text: string,
): Promise<void> {
  const windowMs = noticeWindowMs();
  if (windowMs === 0) {
    await notifyCaller(ctx, root, work, text);
    return;
  }
  const key = noticeKey(root, work.fromRole);
  const existing = noticeBuffers.get(key);
  if (existing) {
    existing.lines.push(oneLine(text));
    return;
  }
  const buffer: NoticeBuffer = {
    ctx,
    root,
    role: work.fromRole,
    first: work,
    lines: [oneLine(text)],
    timer: setTimeout(() => {
      void flushNotice(key);
    }, windowMs),
  };
  const timer = buffer.timer as ReturnType<typeof setTimeout> & {
    unref?: () => void;
  };
  timer.unref?.();
  noticeBuffers.set(key, buffer);
}

/** Test helper: drop pending buffers without sending. */
export function resetWorkNoticeBuffers(): void {
  for (const buffer of noticeBuffers.values()) clearTimeout(buffer.timer);
  noticeBuffers.clear();
}

async function callerRole(
  root: string,
  context: ToolContext,
  chiefAgentID: string,
): Promise<TeamRole> {
  const role = await resolveTeamRole(
    root,
    context.sessionID ?? "",
    context.agent ?? "",
    chiefAgentID,
  );
  if (!role) throw new Error("work tools are only available to team agents");
  return role;
}

function sessionForRole(state: TeamState, role: string): TeamSession | undefined {
  return state.sessions.find((session) => session.role === role);
}

/** The Chief is the manager session, not necessarily a row in state.sessions. */
function sessionIDForRole(state: TeamState, role: string): string | undefined {
  if (role === "chief") return state.managerSessionID;
  return sessionForRole(state, role)?.sessionID;
}

function filesFor(work: Work): Array<{ uri: string; name: string }> {
  return work.attachments.map((attachment) => ({
    uri: attachment.uri,
    name: attachment.name,
  }));
}

async function promptRole(
  ctx: Ctx,
  root: string,
  role: string,
  text: string,
  metadata: Record<string, string | boolean>,
): Promise<boolean> {
  const state = await teamState(root).catch(() => undefined);
  const sessionID = state ? sessionIDForRole(state, role) : undefined;
  if (!sessionID) {
    log(root, "WARN", "work notify skipped", { role });
    return false;
  }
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

async function markSessionStatus(
  root: string,
  role: string,
  patch: {
    status?: TeamStatus;
    current?: string;
    blocker?: string;
    promptedAt?: string;
  },
): Promise<void> {
  await updateTeamState(root, (state) => {
    const session = state.sessions.find((item) => item.role === role);
    if (!session) return false;
    if (patch.status !== undefined) session.status = patch.status;
    if (patch.current !== undefined) session.current = patch.current;
    if (patch.blocker !== undefined) session.blocker = patch.blocker;
    if (patch.promptedAt !== undefined) session.promptedAt = patch.promptedAt;
    session.updatedAt = nowIso();
    return true;
  });
}

async function setSession(
  root: string,
  role: string,
  patch: {
    status?: TeamStatus;
    current?: string;
    blocker?: string;
    promptedAt?: string;
  },
): Promise<void> {
  await markSessionStatus(root, role, patch).catch((error) => {
    log(root, "WARN", "work session update failed", { role }, error);
  });
}

function sessionStatusFor(work: Work): TeamStatus {
  switch (work.status) {
    case "waiting_input":
      return "blocked";
    case "review":
      return "review";
    case "done":
      return "done";
    case "failed":
      return "blocked";
    case "cancelled":
      return "review";
    case "queued":
    case "running":
    default:
      return "running";
  }
}

async function applyWorkToSession(root: string, work: Work): Promise<void> {
  await setSession(root, work.toRole, {
    status: sessionStatusFor(work),
    current: clip(oneLine(work.goal), MARK_LIMITS.current),
    blocker:
      work.status === "waiting_input"
        ? "waiting for caller"
        : work.status === "failed"
          ? clip(work.result ?? "work failed", 300)
          : "",
    ...(work.status === "running" ? { promptedAt: nowIso() } : {}),
  });
}

async function notifyCaller(
  ctx: Ctx,
  root: string,
  work: Work,
  text: string,
): Promise<void> {
  await promptRole(ctx, root, work.fromRole, text, {
    work: work.id,
    ref: work.ref,
    notify: true,
  });
}

function finishNotice(work: Work, result: string | undefined): string {
  const summary = clip(oneLine(result ?? ""), 240);
  return `[Work #${work.ref}] ${roleLabel(work.toRole)} ${work.status}: ${
    summary ? renderWorkData(summary) : "(no result text)"
  }`;
}

interface LatestAssistant {
  text: string;
  at?: string;
}

async function latestAssistant(
  ctx: Ctx,
  sessionID: string,
): Promise<LatestAssistant | undefined> {
  const snapshot = readAssistantSnapshot(sessionID);
  if (snapshot) return { text: snapshot.text };
  try {
    const messages = await ctx.session.context({ sessionID });
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index] as unknown as {
        type?: string;
        text?: string;
        content?: Array<{ type?: string; text?: string }>;
        time?: { completed?: number | string; created?: number | string };
      };
      if (message?.type !== "assistant") continue;
      const text = (
        message.text ??
        (message.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("\n")
      ).trim();
      const rawAt = message.time?.completed ?? message.time?.created;
      const at =
        typeof rawAt === "number"
          ? new Date(rawAt).toISOString()
          : typeof rawAt === "string"
            ? rawAt
            : undefined;
      if (text || at) {
        return { text, ...(at ? { at } : {}) };
      }
    }
  } catch {
    // The caller may not expose context; leaving result empty is safe.
  }
  return undefined;
}

/** A late event from the previous run must not close a newly started Work. */
function staleCompletion(work: Work, latest: LatestAssistant | undefined): boolean {
  if (!work.startedAt || !latest?.at) return false;
  return Date.parse(latest.at) < Date.parse(work.startedAt);
}

/**
 * Close the running Work for a worker session. Called from the event bridge;
 * the first event wins and later idle/succeeded duplicates see no running Work.
 */
const completionInFlight = new Map<string, Promise<Work | undefined>>();

function completionKey(root: string, sessionID: string): string {
  return `${root}\u0000${sessionID}`;
}

async function finishActiveWorkInner(
  ctx: Ctx,
  root: string,
  sessionID: string,
  result?: string,
  status: WorkStatus = "review",
): Promise<Work | undefined> {
  const work = await activeWorkForSession(root, sessionID);
  if (!work || work.status !== "running") return undefined;
  const latest = await latestAssistant(ctx, sessionID);
  if (staleCompletion(work, latest)) return undefined;
  const text = result ?? latest?.text;
  const next = await transitionWork(
    root,
    work.id,
    { status, ...(text ? { result: text } : {}) },
    { expectedStatus: "running" },
  );
  if (!next) return undefined;
  await applyWorkToSession(root, next);
  await notifyCallerSoon(ctx, root, next, finishNotice(next, text));
  await pumpQueuedWork(ctx, root, work.toRole);
  return next;
}

export function finishActiveWork(
  ctx: Ctx,
  root: string,
  sessionID: string,
  result?: string,
  status: WorkStatus = "review",
): Promise<Work | undefined> {
  const key = completionKey(root, sessionID);
  const existing = completionInFlight.get(key);
  if (existing) return existing;
  const run = finishActiveWorkInner(ctx, root, sessionID, result, status).finally(() => {
    if (completionInFlight.get(key) === run) completionInFlight.delete(key);
  });
  completionInFlight.set(key, run);
  return run;
}

/** Mark the active Work failed when execution fails/interrupts. */
async function failActiveWorkInner(
  ctx: Ctx,
  root: string,
  sessionID: string,
  reason?: string,
): Promise<Work | undefined> {
  const work = await activeWorkForSession(root, sessionID);
  if (!work || (work.status !== "running" && work.status !== "waiting_input")) {
    return undefined;
  }
  const latest = await latestAssistant(ctx, sessionID);
  if (staleCompletion(work, latest)) return undefined;
  const text = reason || "execution failed";
  const next = await transitionWork(
    root,
    work.id,
    { status: "failed", result: text },
    { expectedStatus: work.status },
  );
  if (!next) return undefined;
  await recordSkillOutcome(root, work.toRole, "harmful", {
    ...(work.sessionID ? { sessionID: work.sessionID } : {}),
    onlyRead: true,
  }).catch((error) => {
    log(root, "WARN", "work failure skill outcome failed", { ref: work.ref }, error);
  });
  await applyWorkToSession(root, next);
  await notifyCallerSoon(ctx, root, next, finishNotice(next, text));
  await pumpQueuedWork(ctx, root, work.toRole);
  return next;
}

export function failActiveWork(
  ctx: Ctx,
  root: string,
  sessionID: string,
  reason?: string,
): Promise<Work | undefined> {
  const key = completionKey(root, sessionID);
  const existing = completionInFlight.get(key);
  if (existing) return existing;
  const run = failActiveWorkInner(ctx, root, sessionID, reason).finally(() => {
    if (completionInFlight.get(key) === run) completionInFlight.delete(key);
  });
  completionInFlight.set(key, run);
  return run;
}

/** Start the oldest queued Work for a now-free worker. */
export async function pumpQueuedWork(
  ctx: Ctx,
  root: string,
  toRole: string,
): Promise<Work | undefined> {
  const state = await teamState(root).catch(() => undefined);
  const session = state ? sessionForRole(state, toRole) : undefined;
  if (!session?.sessionID) return undefined;
  const busy = (await readWorks(root)).works.find(
    (work) =>
      work.toRole === toRole &&
      (work.status === "running" || work.status === "waiting_input"),
  );
  if (busy) return undefined;
  const check = await sessionInfoFor(ctx, root, session.sessionID);
  if (!check.ok) {
    log(root, "WARN", "work pump skipped: invalid session", {
      role: toRole,
      sessionID: session.sessionID,
      reason: check.reason,
    });
    return undefined;
  }
  const idle = check.info?.time?.idle;
  const hostBusy = check.info?.time?.busy;
  // Do not steer the next Work into a session that is still finishing the
  // previous turn; the next session.idle event will pump it.
  if (hostBusy !== undefined && (idle === undefined || idle < hostBusy)) {
    return undefined;
  }
  for (const candidate of await listQueuedWorks(root, toRole)) {
    const work = await transitionWork(
      root,
      candidate.id,
      { status: "running", sessionID: session.sessionID },
      { expectedStatus: "queued" },
    );
    if (!work) continue;
    await applyWorkToSession(root, work);
    const envelope = renderWorkEnvelope(work, roleLabel(work.fromRole));
    try {
      await ctx.session.prompt({
        sessionID: session.sessionID,
        text: envelope,
        delivery: "steer",
        ...(work.attachments.length > 0 ? { files: filesFor(work) } : {}),
        metadata: {
          "oh-my-team": {
            work: work.id,
            ref: work.ref,
            role: work.toRole,
          },
        },
      });
      return work;
    } catch (error) {
      const failed = await transitionWork(
        root,
        work.id,
        { status: "failed", result: `prompt failed: ${String(error)}` },
        { expectedStatus: "running" },
      );
      if (failed) {
        await applyWorkToSession(root, failed);
        await notifyCallerSoon(ctx, root, failed, finishNotice(failed, failed.result));
      }
      return undefined;
    }
  }
  return undefined;
}

const SCOPED_TOOLS = [
  "work_delegate",
  "work_accept",
  "work_cancel",
  "work_answer",
  "team_plan",
  "team_spawn",
  "team_verify",
  "team_merge",
  "team_cleanup",
] as const;

function toolNameVariants(name: string): string[] {
  return [...new Set([name, name.replaceAll("_", ".")])];
}

function scopedToolKey(key: string, name: string): boolean {
  return toolNameVariants(name).some(
    (variant) =>
      key === variant ||
      key.endsWith(`.${variant}`) ||
      key.endsWith(`_${variant}`),
  );
}

/**
 * Non-Chief contexts must not see management tools. The host exposes a mutable
 * tool map on the context hook; remove exact, dot and underscore key variants.
 */
export async function registerWorkToolScope(
  ctx: Ctx,
  chiefAgentID: string,
): Promise<void> {
  const hook = ctx.session.hook;
  if (typeof hook !== "function") return;
  await hook("context", (event) => {
    const value = event as {
      agent?: string;
      tools?: Record<string, unknown>;
    };
    if (value.agent === chiefAgentID || !value.tools) return;
    for (const key of Object.keys(value.tools)) {
      if (SCOPED_TOOLS.some((name) => scopedToolKey(key, name))) {
        delete value.tools[key];
      }
    }
  });
}

export async function registerWorkTools(ctx: Ctx, chiefAgentID: string): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "work_delegate",
      description:
        "Create one Work for a role with its own goal, background, acceptance, boundaries and attachments. The target must already have a session (team_spawn). Use when=queue if the worker is busy.",
      input: {
        type: "object",
        properties: {
          to: { type: "string" },
          goal: { type: "string" },
          background: { type: "string" },
          acceptance: { type: "string" },
          boundaries: { type: "string" },
          attachments: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                path: { type: "string" },
                uri: { type: "string" },
                purpose: { type: "string" },
              },
              additionalProperties: false,
            },
          },
          attachmentNames: { type: "array", items: { type: "string" } },
          requestId: { type: "string" },
          when: { type: "string", enum: ["now", "queue"] },
        },
        required: ["to", "goal", "background", "acceptance"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = ctx.location.project.canonical;
        const value = input as {
          to: string;
          goal: string;
          background: string;
          acceptance: string;
          boundaries?: string;
          attachments?: WorkAttachmentSource[];
          attachmentNames?: string[];
          requestId?: string;
          when?: "now" | "queue";
        };
        const caller = await callerRole(root, context, chiefAgentID);
        if (caller.role !== "chief") throw new Error("only the Chief can create work");
        for (const [field, text] of [
          ["goal", value.goal],
          ["background", value.background],
          ["acceptance", value.acceptance],
        ] as const) {
          if (!text?.trim()) throw new Error(`${field} is required`);
        }
        if (!value.to?.trim()) throw new Error("to is required");
        if (value.to === caller.role) throw new Error("cannot delegate to the caller role");
        if (value.attachments && value.attachmentNames) {
          throw new Error("use attachments or attachmentNames, not both");
        }
        const state = await teamState(root);
        const target = sessionForRole(state, value.to);
        if (!target?.sessionID) {
          throw new Error(`role ${value.to} has no session; call team_spawn first`);
        }
        const targetCheck = await sessionInfoFor(ctx, root, target.sessionID);
        if (!targetCheck.ok) {
          throw new Error(
            `role ${value.to} session is invalid: ${targetCheck.reason ?? "unknown"}`,
          );
        }

        let sources: WorkAttachmentSource[] = [];
        if (value.attachments) {
          sources = value.attachments.map((attachment) => ({
            ...(attachment.name ? { name: attachment.name } : {}),
            ...(attachment.path ? { path: attachment.path } : {}),
            ...(attachment.uri ? { uri: attachment.uri } : {}),
            ...(attachment.purpose ? { purpose: attachment.purpose } : {}),
          }));
        } else if (value.attachmentNames?.length) {
          // Auto-resolution is deliberately latest-user-message only.
          sources = await attachmentsByName(
            ctx,
            context.sessionID,
            root,
            value.attachmentNames,
            1,
          );
        }

        if (value.requestId) {
          const existing = await findWorkByRequestId(root, value.requestId);
          if (existing) {
            return {
              content: `work #${existing.ref} already exists (${existing.status})`,
              metadata: {
                work: existing.id,
                ref: existing.ref,
                status: existing.status,
                duplicate: true,
              },
            };
          }
        }

        const busy = (await readWorks(root)).works.find(
          (work) =>
            work.toRole === value.to &&
            (work.status === "running" || work.status === "waiting_input"),
        );
        const when = value.when === "queue" ? "queue" : "now";
        if (busy && when === "now") {
          throw new Error(
            `role ${value.to} is busy with #${busy.ref}; use when="queue" to wait`,
          );
        }

        const workId = newWorkId();
        const attachments = sources.length
          ? await materializeWorkAttachments(root, workId, sources)
          : [];
        let work: Work;
        try {
          work = await createWork(root, {
            id: workId,
            fromRole: caller.role,
            toRole: value.to,
            goal: value.goal,
            background: value.background,
            acceptance: value.acceptance,
            ...(value.boundaries ? { boundaries: value.boundaries } : {}),
            attachments,
            status: busy ? "queued" : "running",
            ...(value.requestId ? { requestId: value.requestId } : {}),
            when,
            sessionID: target.sessionID,
          });
        } catch (error) {
          await removeWorkDir(root, workId);
          throw error;
        }
        if (work.id !== workId) {
          // A concurrent idempotent call won; drop the unused attachment dir.
          await removeWorkDir(root, workId);
          return {
            content: `work #${work.ref} already exists (${work.status})`,
            metadata: {
              work: work.id,
              ref: work.ref,
              status: work.status,
              duplicate: true,
            },
          };
        }

        if (busy) {
          return {
            content: `queued #${work.ref} for ${value.to} behind #${busy.ref}`,
            metadata: {
              work: work.id,
              ref: work.ref,
              status: work.status,
              to: value.to,
              attachments: work.attachments.map((attachment) => attachment.name),
            },
          };
        }

        await applyWorkToSession(root, work);
        const envelope = renderWorkEnvelope(work, roleLabel(caller.role));
        try {
          await ctx.session.prompt({
            sessionID: target.sessionID,
            text: envelope,
            delivery: "steer",
            ...(work.attachments.length > 0 ? { files: filesFor(work) } : {}),
            metadata: {
              "oh-my-team": {
                work: work.id,
                ref: work.ref,
                role: value.to,
                projectRoot: root,
              },
            },
          });
        } catch (error) {
          const failed = await transitionWork(
            root,
            work.id,
            { status: "failed", result: `prompt failed: ${String(error)}` },
            { expectedStatus: "running" },
          );
          if (failed) await applyWorkToSession(root, failed);
          throw error;
        }
        return {
          content: `delegated #${work.ref} to ${value.to} (${work.status})`,
          metadata: {
            work: work.id,
            ref: work.ref,
            status: work.status,
            to: value.to,
            attachments: work.attachments.map((attachment) => attachment.name),
          },
        };
      },
    });

    editor.add({
      name: "work_ask",
      description:
        "Assignee asks the caller a blocking question for the active Work. Moves the Work to waiting_input and wakes the caller.",
      input: {
        type: "object",
        properties: {
          question: { type: "string" },
          workId: { type: "string" },
        },
        required: ["question"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = ctx.location.project.canonical;
        const caller = await callerRole(root, context, chiefAgentID);
        const value = input as { question: string; workId?: string };
        if (!value.question?.trim()) throw new Error("question is required");
        const work = value.workId
          ? await findWork(root, value.workId)
          : await activeWorkForRole(root, caller.role);
        if (!work) throw new Error("no active work found");
        if (work.toRole !== caller.role) throw new Error("only the assignee can ask");
        if (work.status !== "running" && work.status !== "waiting_input") {
          throw new Error(`work #${work.ref} is ${work.status}`);
        }
        if (work.status === "running") {
          const next = await transitionWork(
            root,
            work.id,
            { status: "waiting_input", question: value.question },
            { expectedStatus: "running" },
          );
          if (!next) throw new Error(`work #${work.ref} changed; retry`);
          await applyWorkToSession(root, next);
          await notifyCaller(
            ctx,
            root,
            next,
            `[Work #${next.ref}] ${roleLabel(caller.role)} asks: ${renderWorkData(
              clip(oneLine(value.question), 500),
            )}`,
          );
          return {
            content: `#${next.ref} ${next.status}`,
            metadata: { work: next.id, ref: next.ref, status: next.status },
          };
        }
        const next = await transitionWork(
          root,
          work.id,
          { question: value.question },
          { expectedStatus: "waiting_input" },
        );
        if (!next) throw new Error(`work #${work.ref} changed; retry`);
        return {
          content: `#${next.ref} ${next.status}`,
          metadata: { work: next.id, ref: next.ref, status: next.status },
        };
      },
    });

    editor.add({
      name: "work_answer",
      description:
        "Caller answers a waiting Work. Moves it back to running and resumes the assignee session.",
      input: {
        type: "object",
        properties: {
          answer: { type: "string" },
          workId: { type: "string" },
        },
        required: ["answer"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = ctx.location.project.canonical;
        const caller = await callerRole(root, context, chiefAgentID);
        const value = input as { answer: string; workId?: string };
        if (!value.answer?.trim()) throw new Error("answer is required");
        const work = value.workId
          ? await findWork(root, value.workId)
          : (await readWorks(root)).works.find(
              (candidate) =>
                candidate.fromRole === caller.role && candidate.status === "waiting_input",
            );
        if (!work) throw new Error("no waiting work found");
        if (work.fromRole !== caller.role) throw new Error("only the caller can answer");
        if (work.status !== "waiting_input") {
          throw new Error(`work #${work.ref} is not waiting_input`);
        }
        const next = await transitionWork(
          root,
          work.id,
          { status: "running", answer: value.answer },
          { expectedStatus: "waiting_input" },
        );
        if (!next) throw new Error(`work #${work.ref} changed; retry`);
        await applyWorkToSession(root, next);
        await promptRole(ctx, root, work.toRole, `[Work #${work.ref}] answer: ${renderWorkData(
          clip(oneLine(value.answer), 800),
        )}`, {
          work: work.id,
          ref: work.ref,
          answer: true,
        });
        return {
          content: `answered #${work.ref}; ${work.toRole} running`,
          metadata: { work: work.id, ref: work.ref, status: "running" },
        };
      },
    });

    editor.add({
      name: "work_accept",
      description:
        "Caller or Chief accepts a review Work, optionally replacing its result, and moves it to done.",
      input: {
        type: "object",
        properties: {
          workId: { type: "string" },
          result: { type: "string" },
        },
        required: ["workId"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = ctx.location.project.canonical;
        const caller = await callerRole(root, context, chiefAgentID);
        const value = input as { workId: string; result?: string };
        const work = await findWork(root, value.workId);
        if (!work) throw new Error(`work not found: ${value.workId}`);
        if (caller.role !== "chief" && caller.role !== work.fromRole) {
          throw new Error("only the caller or Chief can accept a work");
        }
        if (work.status === "done") {
          return {
            content: `#${work.ref} already done`,
            metadata: { work: work.id, ref: work.ref, status: "done" },
          };
        }
        if (work.status !== "review") {
          throw new Error(`work #${work.ref} is ${work.status}, not review`);
        }
        const next = await transitionWork(
          root,
          work.id,
          {
            status: "done",
            ...(value.result !== undefined ? { result: value.result } : {}),
          },
          { expectedStatus: "review" },
        );
        if (!next) throw new Error(`work #${work.ref} changed; retry`);
        await recordSkillOutcome(root, work.toRole, "helpful", {
          ...(work.sessionID ? { sessionID: work.sessionID } : {}),
          onlyRead: true,
        }).catch((error) => {
          log(root, "WARN", "work accept skill outcome failed", { ref: work.ref }, error);
        });
        const active = await activeWorkForRole(root, work.toRole);
        if (!active) {
          await setSession(root, work.toRole, {
            status: "done",
            blocker: "",
            current: `accepted #${work.ref}`,
          });
        }
        await pumpQueuedWork(ctx, root, work.toRole);
        return {
          content: `accepted #${work.ref} for ${work.toRole}`,
          metadata: { work: work.id, ref: work.ref, status: "done" },
        };
      },
    });

    editor.add({
      name: "work_cancel",
      description:
        "Caller or Chief cancels a Work. The assignee is notified but not asked to reply.",
      input: {
        type: "object",
        properties: {
          workId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["workId"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = ctx.location.project.canonical;
        const caller = await callerRole(root, context, chiefAgentID);
        const value = input as { workId: string; reason?: string };
        const work = await findWork(root, value.workId);
        if (!work) throw new Error(`work not found: ${value.workId}`);
        if (caller.role !== "chief" && caller.role !== work.fromRole) {
          throw new Error("only the caller or Chief can cancel a work");
        }
        if (["done", "failed", "cancelled"].includes(work.status)) {
          return {
            content: `#${work.ref} already ${work.status}`,
            metadata: { work: work.id, ref: work.ref, status: work.status },
          };
        }
        const next = await transitionWork(root, work.id, {
          status: "cancelled",
          ...(value.reason ? { result: value.reason } : {}),
        });
        if (!next) throw new Error(`work #${work.ref} changed; retry`);
        const active = await activeWorkForRole(root, work.toRole);
        if (!active) {
          await setSession(root, work.toRole, {
            status: "review",
            blocker: "",
            current: `cancelled #${work.ref}`,
          });
        }
        // Cancelling must not inject a message into the worker's next turn:
        // that text can be mistaken for the next Work's instruction. Stop the
        // running turn instead when the host supports it.
        const interrupt = (
          ctx.session as unknown as {
            interrupt?: (input: { sessionID: string }) => Promise<unknown>;
          }
        ).interrupt;
        if (work.sessionID && work.status === "running" && typeof interrupt === "function") {
          await interrupt({ sessionID: work.sessionID }).catch((error) => {
            log(root, "WARN", "work cancel interrupt failed", { ref: work.ref }, error);
          });
        }
        await pumpQueuedWork(ctx, root, work.toRole);
        return {
          content: `cancelled #${work.ref}`,
          metadata: { work: work.id, ref: work.ref, status: "cancelled" },
        };
      },
    });

    editor.add({
      name: "work_note",
      description:
        "Append a one-way note to the target role's active Work. Does not change status and does not wake anyone.",
      input: {
        type: "object",
        properties: {
          to: { type: "string" },
          text: { type: "string" },
        },
        required: ["to", "text"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = ctx.location.project.canonical;
        const caller = await callerRole(root, context, chiefAgentID);
        const value = input as { to: string; text: string };
        if (!value.text?.trim()) throw new Error("text is required");
        if (caller.role !== "chief" && value.to !== caller.role) {
          throw new Error("workers can only note their own work");
        }
        const work = await activeWorkForRole(root, value.to);
        if (!work) throw new Error(`no active work for ${value.to}`);
        await appendWorkNote(root, work.id, {
          fromRole: caller.role,
          text: value.text,
          at: nowIso(),
        });
        return {
          content: `noted #${work.ref} for ${value.to}`,
          metadata: { work: work.id, ref: work.ref, status: work.status },
        };
      },
    });

    editor.add({
      name: "work_status",
      description: "Show one Work or the current Work board.",
      input: {
        type: "object",
        properties: { workId: { type: "string" } },
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = ctx.location.project.canonical;
        const caller = await callerRole(root, context, chiefAgentID);
        const value = input as { workId?: string };
        if (value.workId) {
          let work = await findWork(root, value.workId);
          let archived = false;
          if (!work) {
            work = await findArchivedWork(root, value.workId);
            archived = Boolean(work);
          }
          if (!work) throw new Error(`work not found: ${value.workId}`);
          if (
            caller.role !== "chief" &&
            work.fromRole !== caller.role &&
            work.toRole !== caller.role
          ) {
            throw new Error("workers can only read their own work");
          }
          return {
            content: `${renderWorkDetail(work)}${
              archived ? "\narchived (read-only)" : ""
            }`,
            metadata: {
              ref: work.ref,
              status: work.status,
              ...(archived ? { archived: true } : {}),
            },
          };
        }
        const state = await teamState(root).catch(() => undefined);
        const works = (await readWorks(root)).works
          .filter(
            (work) =>
              caller.role === "chief" ||
              work.fromRole === caller.role ||
              work.toRole === caller.role,
          )
          .slice(-20);
        return {
          content: renderWorkBoard(works, state?.sessions),
          metadata: { count: works.length },
        };
      },
    });
  });
}
