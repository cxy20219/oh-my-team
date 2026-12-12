import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  nowIso,
  publishSessionState,
  readTeamState,
  renderSessionStateDeltaForInstruction,
  renderSessionStateForInstruction,
  type TeamSession,
} from "@oh-my-team/core";
import { CHIEF_SYSTEM } from "./chief-prompt.js";
import { registerTools } from "./tools.js";
import {
  CHIEF_COLOR,
  CHIEF_DESCRIPTION,
  chiefAgentPermissions,
  ensureRoleAgent,
  registerRolesFromState,
} from "./agents.js";
import {
  isValidChiefAgentID,
  LEGACY_CHIEF_AGENT_ID,
  resolveChiefAgentID,
} from "./chief-id.js";
import {
  ensureProjectInfo,
  isProjectInitialized,
  type ProjectInfo,
} from "./project-store.js";
import { appendStateInstruction, rebuildStateInstructionAfterCompaction, type Ctx } from "./state-sync.js";
import { updateTeamState } from "./state-queue.js";
import { log } from "./logger.js";
import { readRolePrompt } from "./prompts.js";
import {
  deleteSnapshot,
  ensureProjectWorkspace,
  ensureAgentWorkspace,
  invalidateProjectWorkspaceCache,
  mutateMemory,
  readEntries,
} from "./memory-store.js";
import {
  ensureRoleSessions,
  invalidateRoleSessionCache,
  type EnsureRoleSessionsResult,
} from "./cross-device.js";
import { recordSkillOutcome } from "./learning-usage.js";
import { forgetAssistantSnapshot } from "./session-latest.js";
import { maybeCompactMemory, registerMemoryHooks, removeRecallInstruction, type TeamRole } from "./memory-hooks.js";
import { registerMemoryTools } from "./memory-tools.js";
import { registerLearningTools } from "./learning-tools.js";
import { registerVaultTools } from "./vault-tools.js";
import { registerSecretPolicy, registerSecretTools } from "./secret-policy.js";
import { recoverMissingWorktrees } from "./worktree-recovery.js";
import { syncRuntimePrompts } from "./prompt-sync.js";
import { publishPolicyInstructions, removePolicyInstruction } from "./policy-instruction.js";
import { WakeNotifier, wakeOnDoneEnabled } from "./wake.js";
import { clearLiveTools, liveTool, trackToolEvent } from "./live-tools.js";
import {
  cancelCompletion,
  clearCompletionTimers,
  lastAssistantFinal,
  scheduleCompletion,
  type CompletionMessage,
} from "./completion.js";

function projectRoot(ctx: Ctx): string {
  return ctx.location.project.canonical;
}

function optionalOption(ctx: Ctx, key: string): string | undefined {
  const value = ctx.options[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

export interface TeamInitResult {
  agentID: string;
  roles: EnsureRoleSessionsResult;
}

async function registerCommands(
  ctx: Ctx,
  root: string,
  explicitAgentID?: string,
  acquireWatcher?: () => void,
): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "team-init",
      description:
        "Initialize oh-my-team in this project and register the project-local Chief agent.",
      execute: async (input) => {
        const result = await runTeamInit(ctx, root, explicitAgentID, input.sessionID);
        acquireWatcher?.();
        log(root, "INFO", "team-init completed", {
          agentID: result.agentID,
          created: result.roles.created,
          reused: result.roles.reused,
          warnings: result.roles.warnings.length,
        });
      },
    });
  });
}

async function initializeLanguage(
  ctx: Ctx,
  root: string,
  sessionID?: string,
): Promise<"zh" | "en"> {
  if (sessionID) {
    try {
      const messages = await ctx.session.context({ sessionID });
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index] as {
          type?: string;
          text?: string;
          content?: Array<{ type?: string; text?: string }>;
        };
        if (message.type !== "user") continue;
        const text =
          message.text ??
          (message.content ?? [])
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join(" ");
        if (!text) continue;
        return /[\u4e00-\u9fff]/.test(text) ? "zh" : "en";
      }
    } catch {
      // Fall through to the project documents.
    }
  }
  for (const name of ["docs/plans/self-improve-final.md", "README.md"]) {
    try {
      const text = readFileSync(join(root, name), "utf8");
      if (text.trim()) return /[\u4e00-\u9fff]/.test(text) ? "zh" : "en";
    } catch {
      // Try the next project document.
    }
  }
  return "en";
}

async function reconcileRoleAgents(
  ctx: Ctx,
  root: string,
  logEnabled: boolean,
): Promise<void> {
  let state;
  try {
    state = await readTeamState(root);
    registerRolesFromState(state);
  } catch {
    // No team state yet.
  }

  // Project roles are the portable source of role agents. Reconcile them on
  // load so an agent added to project.json exists before any session uses it.
  let project: ProjectInfo | undefined;
  try {
    if (state || isProjectInitialized(root)) {
      project = await ensureProjectInfo(root, state?.base);
    }
  } catch (error) {
    log(root, "ERROR", "project role read failed", undefined, error);
    console.error("[oh-my-team] project role read failed", error);
    throw error;
  }

  const roles = new Map<string, { title?: string; agent?: string }>();
  for (const [role, settings] of Object.entries(project?.roles ?? {})) {
    roles.set(role, { title: settings.title, agent: settings.agent });
  }
  for (const session of state?.sessions ?? []) {
    if (!session.role || roles.has(session.role)) continue;
    roles.set(session.role, {
      title: session.title,
      ...(session.agent ? { agent: session.agent } : {}),
    });
  }
  const failures: string[] = [];
  for (const [role, settings] of roles) {
    if (!role || role === "chief") continue;
    try {
      await ensureRoleAgent(ctx, root, {
        role,
        ...(settings.title ? { title: settings.title } : {}),
        ...(settings.agent ? { agent: settings.agent } : {}),
      });
    } catch (error) {
      if (logEnabled) log(root, "ERROR", `role agent ${role} failed`, { role }, error);
      console.error(`[oh-my-team] role agent ${role} failed`, error);
      failures.push(`${role}: ${String(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`role agent registration failed: ${failures.join("; ")}`);
  }
}

interface WatcherEntry {
  controller: AbortController;
  refs: number;
}

const watchers = new Map<string, WatcherEntry>();

/**
 * Location-level event subscriptions share one controller per canonical root.
 * A watcher started this way has no owner and is kept until an explicit
 * acquire or an uninitialized location cleanup.
 */
function ensureEventWatcher(ctx: Ctx, root: string): void {
  if (watchers.has(root)) return;
  const controller = new AbortController();
  const entry: WatcherEntry = { controller, refs: 0 };
  watchers.set(root, entry);
  void watchEvents(ctx, root, controller)
    .catch((error) => {
      log(root, "ERROR", "event watcher failed", undefined, error);
      console.error("[oh-my-team] event watcher failed", error);
    })
    .finally(() => {
      if (watchers.get(root) === entry) watchers.delete(root);
    });
}

function releaseWatcher(root: string, entry: WatcherEntry): void {
  if (watchers.get(root) !== entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs === 0) {
    watchers.delete(root);
    entry.controller.abort();
  }
}

/** Acquire one setup-owned reference; release is idempotent. */
function acquireEventWatcher(ctx: Ctx, root: string): () => void {
  ensureEventWatcher(ctx, root);
  const entry = watchers.get(root);
  if (!entry) return () => undefined;
  entry.refs += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseWatcher(root, entry);
  };
}

/** A setup that never initialized owns no ref; stop only an unowned watcher. */
function releaseUnownedEventWatcher(root: string): void {
  const entry = watchers.get(root);
  if (entry && entry.refs === 0) releaseWatcher(root, entry);
}

/** Test/diagnostic helper for the shared watcher refcount. */
export function watcherRefCount(root: string): number {
  return watchers.get(root)?.refs ?? 0;
}

/**
 * Register everything a running project needs: tools, memory hooks, Chief and
 * role agents, plus the state event watcher. Shared by plugin setup and
 * /team-init so a project never ends up initialized but unwatched.
 */
async function installRuntime(
  ctx: Ctx,
  root: string,
  agentID: string,
  options: { logEnabled: boolean; strict: boolean },
): Promise<void> {
  ensureEventWatcher(ctx, root);
  const errors: string[] = [];
  const run = async (label: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (options.logEnabled) log(root, "ERROR", `${label} failed`, undefined, error);
      console.error(`[oh-my-team] ${label} failed`, error);
      errors.push(`${label}: ${String(error)}`);
    }
  };

  await run("prompt sync", async () => {
    await syncRuntimePrompts(root);
  });
  await run("worktree recovery", async () => {
    await recoverMissingWorktrees(ctx, root);
  });
  await run("tool registration", () => registerTools(ctx, agentID));
  await run("secret policy registration", () => registerSecretPolicy(ctx));
  await run("secret tool registration", () => registerSecretTools(ctx));
  await run("memory tool registration", () => registerMemoryTools(ctx, agentID));
  await run("learning tool registration", () => registerLearningTools(ctx, agentID));
  // The vault stores secrets inside the project. Keep it as an explicit
  // legacy/offline opt-in; the native Secrets path is machine-local.
  if (process.env.OH_MY_TEAM_VAULT === "1") {
    await run("vault tool registration", () => registerVaultTools(ctx, agentID));
  }
  await run("memory hook registration", () => registerMemoryHooks(ctx, agentID));
  await run("chief registration", () => registerChief(ctx, root, agentID));
  await run("role agent registration", () =>
    reconcileRoleAgents(ctx, root, options.logEnabled),
  );
  await run("policy instruction", async () => {
    const state = await readTeamState(root).catch(() => undefined);
    if (state) await publishPolicyInstructions(ctx, root, state);
  });
  if (options.strict && errors.length > 0) {
    throw new Error(`oh-my-team runtime setup incomplete: ${errors.join("; ")}`);
  }
}

export async function initializeProject(
  ctx: Ctx,
  root: string,
  explicitAgentID?: string,
  sessionID?: string,
): Promise<string> {
  invalidateProjectWorkspaceCache(root);
  invalidateRoleSessionCache(root);
  if (isProjectInitialized(root)) {
    // Resolve first: an old project.json may need the Chief id migration, and
    // an explicit option may change the canonical id. project.json can exist
    // after a partial init; re-run the runtime assembly (including the
    // watcher) instead of returning early.
    const { agentID } = await resolveChiefAgentID(root, explicitAgentID);
    await installRuntime(ctx, root, agentID, { logEnabled: true, strict: false });
    return agentID;
  }
  await ensureProjectWorkspace(root);
  const { agentID } = await resolveChiefAgentID(root, explicitAgentID);
  const state = await readTeamState(root).catch(() => undefined);
  if (state) await publishSessionState(root, state);
  const teamEntries = await readEntries(root, { kind: "team" });
  if (teamEntries.length === 0) {
    const language = await initializeLanguage(ctx, root, sessionID);
    const text =
      language === "zh"
        ? "项目已用 oh-my-team 初始化；Chief 负责任务规划、分工和验收，角色从 project.json 的 roles 创建。"
        : "Project initialized with oh-my-team; Chief plans, delegates, and verifies while roles come from project.json.";
    await mutateMemory(
      root,
      { kind: "team" },
      () => ({ ops: [{ op: "add", text }], reason: "init" }),
      "init",
    );
  }
  // Strict: surface a partial init so a follow-up /team-init or reload can
  // retry. The watcher starts first and survives a failed later step.
  await installRuntime(ctx, root, agentID, { logEnabled: true, strict: true });
  log(root, "INFO", "project initialized", { root, agentID });
  return agentID;
}

export async function runTeamInit(
  ctx: Ctx,
  root: string,
  explicitAgentID?: string,
  sessionID?: string,
): Promise<TeamInitResult> {
  const agentID = await initializeProject(ctx, root, explicitAgentID, sessionID);
  let roles: EnsureRoleSessionsResult = { created: 0, reused: 0, warnings: [], roles: [] };
  try {
    roles = await ensureRoleSessions(ctx, root, {
      agent: agentID,
      chiefAgentID: agentID,
      ...(sessionID ? { sessionID } : {}),
    });
  } catch (error) {
    const warning = String(error);
    roles.warnings.push(warning);
    log(root, "WARN", "role session bootstrap failed during team-init", undefined, error);
  }
  if (sessionID) {
    try {
      await ctx.session.switchAgent({ sessionID, agent: agentID });
    } catch (error) {
      roles.warnings.push(`chief switch: ${String(error)}`);
      console.error("[oh-my-team] team-init agent switch failed", error);
    }
  }
  return { agentID, roles };
}

async function registerChief(ctx: Ctx, root: string, agentID: string): Promise<void> {
  if (!isValidChiefAgentID(agentID)) {
    log(root, "WARN", "refused to register chief under an invalid agent id", {
      agentID,
    });
    return;
  }
  await ensureAgentWorkspace(root, "chief");
  const system = readRolePrompt(root, "chief") ?? CHIEF_SYSTEM;
  await ctx.agent.transform((editor) => {
    const applyChief = (id: string): void => {
      editor.update(id, (agent) => {
        agent.name = "Chief" as typeof agent.name;
        agent.description = CHIEF_DESCRIPTION;
        agent.mode = "primary";
        agent.system = system;
        agent.hidden = false;
        agent.color = CHIEF_COLOR;
        agent.permissions = chiefAgentPermissions() as typeof agent.permissions;
      });
    };
    applyChief(agentID);
    // @deprecated Legacy compatibility alias for sessions created before
    // P2-4. On a shared server it points at the most recently loaded project;
    // canonical project-scoped ids are the isolation boundary.
    if (agentID !== LEGACY_CHIEF_AGENT_ID) applyChief(LEGACY_CHIEF_AGENT_ID);
  });
}

type EventLike = {
  type: string;
  data?: { sessionID?: string } & Record<string, unknown>;
};

/**
 * Compaction already invalidates the prompt cache. Use that boundary to replace
 * the old agent system prompt with the current runtime prompt and drop the
 * append-only policy delta once the full prompt carries the same rules.
 */
async function refreshPromptAfterCompaction(
  ctx: Ctx,
  root: string,
  sessionID: string,
): Promise<void> {
  try {
    const state = await readTeamState(root);
    const manager = sessionID === state.managerSessionID;
    const session = state.sessions.find((item) => item.sessionID === sessionID);
    if (!manager && !session) return;
    const role = session?.role ?? "chief";
    await syncRuntimePrompts(root);
    if (role === "chief") {
      const resolved = await resolveChiefAgentID(root);
      await registerChief(ctx, root, resolved.agentID);
      await removePolicyInstruction(ctx, sessionID, "chief");
      return;
    }
    if (!session) return;
    const result = await ensureRoleAgent(ctx, root, {
      role: session.role,
      ...(session.title ? { title: session.title } : {}),
      ...(session.agent ? { agent: session.agent } : {}),
      updateProjectRole: false,
    });
    if (result.managed) {
      await removePolicyInstruction(ctx, sessionID, "worker");
    }
  } catch (error) {
    log(root, "WARN", "compaction prompt refresh failed", { sessionID }, error);
  }
}

/**
 * A worker that was marked review/blocked can start another turn without an
 * execution.started event (steer continuation). Activity after the last wake
 * is the signal that a later idle/succeeded is a new completion, not a repeat.
 */
function activityAfterNotify(session: TeamSession): boolean {
  if (!session.lastActivityAt) return false;
  if (!session.notifiedAt) return true;
  return Date.parse(session.lastActivityAt) > Date.parse(session.notifiedAt);
}

/**
 * Host compaction is the one safe point to replace append-only context:
 * refresh the system prompt, rebuild memory/skills/state snapshots, and drop
 * recall so the next turn recomputes it.
 */
async function refreshContextAfterCompaction(
  ctx: Ctx,
  root: string,
  sessionID: string,
): Promise<void> {
  await refreshPromptAfterCompaction(ctx, root, sessionID);
  const state = await readTeamState(root).catch(() => undefined);
  if (!state) return;
  const manager = sessionID === state.managerSessionID;
  const session = state.sessions.find((item) => item.sessionID === sessionID);
  if (!manager && !session) return;
  const role: TeamRole | undefined =
    manager || session?.role === "chief"
      ? { role: "chief", scope: { kind: "agent", role: "chief" } }
      : session?.role
        ? { role: session.role, scope: { kind: "agent", role: session.role } }
        : undefined;
  if (!role) return;

  try {
    // Compaction has already invalidated the prompt; replace the append-only
    // history even when the host still reports the session as busy.
    const result = await maybeCompactMemory(ctx, root, sessionID, role, {
      force: true,
      assumeIdle: true,
    });
    if (!result.compacted) {
      log(root, "INFO", "compaction memory rebuild skipped", {
        sessionID,
        reason: result.reason,
      });
    }
  } catch (error) {
    log(root, "WARN", "compaction memory rebuild failed", { sessionID }, error);
  }
  try {
    await rebuildStateInstructionAfterCompaction(ctx, root, sessionID);
  } catch (error) {
    log(root, "WARN", "compaction state rebuild failed", { sessionID }, error);
  }
  try {
    await removeRecallInstruction(ctx, root, sessionID);
  } catch (error) {
    log(root, "WARN", "compaction recall cleanup failed", { sessionID }, error);
  }
}

/**
 * Fallback for hosts that finish a worker's final message without emitting
 * session.idle/execution.succeeded. The normal event path still wins; this only
 * fills the gap after a short debounce and only while the worker is running.
 */
async function checkCompletion(
  ctx: Ctx,
  root: string,
  sessionID: string,
  wake?: WakeNotifier,
): Promise<void> {
  const state = await readTeamState(root).catch(() => undefined);
  const session = state?.sessions.find((item) => item.sessionID === sessionID);
  if (!state || !session || session.status === "done") return;
  if (session.role === "chief" || sessionID === state.managerSessionID) return;
  // A review/blocked session may have continued without an execution.started
  // event; activity after the last wake reopens it for completion.
  if (session.status !== "running" && !activityAfterNotify(session)) return;
  if (liveTool(sessionID)) return;
  const info = await ctx.session.get({ sessionID }).catch(() => undefined);
  if (!info) return;
  // A stale outcome from the previous run must not complete a session that is
  // busy again; the host's busy/idle pair is the only reliable current signal.
  const idle = info.time?.idle;
  const busy = info.time?.busy;
  if (busy !== undefined && (idle === undefined || idle < busy)) return;
  if (info.outcome === "succeeded") {
    return handleEvent(ctx, root, { type: "session.execution.succeeded", data: { sessionID } }, wake);
  }
  if (info.outcome === "failed") {
    return handleEvent(ctx, root, { type: "session.execution.failed", data: { sessionID } }, wake);
  }
  if (info.outcome === "interrupted") {
    return handleEvent(ctx, root, { type: "session.execution.interrupted", data: { sessionID } }, wake);
  }
  const promptedAt = session.promptedAt ? Date.parse(session.promptedAt) : 0;
  if (info.time.idle !== undefined && (promptedAt === 0 || info.time.idle >= promptedAt)) {
    return handleEvent(ctx, root, { type: "session.idle", data: { sessionID } }, wake);
  }
  const messages = await ctx.session.context({ sessionID }).catch(() => undefined);
  if (messages && lastAssistantFinal(messages as CompletionMessage[])) {
    return handleEvent(ctx, root, { type: "session.idle", data: { sessionID } }, wake);
  }
}

async function handleEvent(
  ctx: Ctx,
  root: string,
  event: EventLike,
  wake?: WakeNotifier,
): Promise<void> {
  const sessionID = event.data?.sessionID;
  if (!sessionID) return;
  trackToolEvent(event);
  if (event.type === "session.deleted") {
    cancelCompletion(sessionID);
    forgetAssistantSnapshot(sessionID);
    invalidateRoleSessionCache(root);
    await deleteSnapshot(root, sessionID).catch((error) => {
      log(root, "ERROR", "snapshot cleanup failed", { sessionID }, error);
    });
    return;
  }
  if (event.type === "session.compaction.ended") {
    await refreshContextAfterCompaction(ctx, root, sessionID);
    return;
  }
  if (
    event.type === "session.execution.started" ||
    event.type === "session.step.started" ||
    event.type === "session.text.started" ||
    event.type === "session.tool.input.started" ||
    event.type === "session.tool.called" ||
    event.type === "session.execution.succeeded" ||
    event.type === "session.execution.failed" ||
    event.type === "session.execution.interrupted" ||
    event.type === "session.idle"
  ) {
    cancelCompletion(sessionID);
  }
  if (
    event.type === "session.text.ended" ||
    event.type === "session.step.ended" ||
    event.type === "session.tool.success" ||
    event.type === "session.tool.failed"
  ) {
    scheduleCompletion(sessionID, () => {
      void checkCompletion(ctx, root, sessionID, wake);
    });
  }
  let notify = false;
  const saved = await updateTeamState(root, (state) => {
    const session = state.sessions.find((item) => item.sessionID === sessionID);
    if (!session) return false;
    if (!session.promptedAt) return false;
    if (session.status === "done") return false;

    const previous = session.status;
    const reopened = activityAfterNotify(session);
    switch (event.type) {
      case "session.execution.started":
        session.status = "running";
        session.blocker = "";
        // A new run is a new wake episode.
        delete session.notifiedAt;
        delete session.notifiedStatus;
        session.lastActivityAt = nowIso();
        break;
      case "session.step.started":
      case "session.text.started":
      case "session.tool.input.started":
      case "session.tool.called":
        if (session.role === "chief" || session.sessionID === state.managerSessionID) {
          return false;
        }
        // A steer continuation may skip execution.started. Any started step or
        // tool is a new turn, so reopen the wake episode without touching the
        // state instruction while running.
        if (session.status !== "review" && session.status !== "blocked") return false;
        session.status = "running";
        session.blocker = "";
        delete session.notifiedAt;
        delete session.notifiedStatus;
        session.lastActivityAt = nowIso();
        break;
      case "session.execution.succeeded":
        session.status = "review";
        session.blocker = "";
        notify = previous === "running" || session.notifiedStatus !== "review" || reopened;
        break;
      case "session.execution.failed":
        session.status = "blocked";
        session.blocker = "execution failed";
        notify = previous === "running" || session.notifiedStatus !== "blocked" || reopened;
        break;
      case "session.execution.interrupted":
        session.status = "blocked";
        session.blocker = "execution interrupted";
        notify = previous === "running" || session.notifiedStatus !== "blocked" || reopened;
        break;
      case "session.idle":
        if (session.status === "running") {
          session.status = "review";
          notify = true;
        } else if (session.status === "review" && reopened) {
          notify = true;
        }
        break;
      case "permission.asked":
        session.status = "blocked";
        session.blocker = "permission pending";
        notify = previous === "running" || session.notifiedStatus !== "blocked" || reopened;
        break;
      case "form.created":
        session.status = "blocked";
        session.blocker = "form pending";
        notify = previous === "running" || session.notifiedStatus !== "blocked" || reopened;
        break;
      default:
        return false;
    }
    if (notify) {
      session.notifiedStatus = session.status === "blocked" ? "blocked" : "review";
      session.notifiedAt = nowIso();
    }
    session.updatedAt = nowIso();
    return true;
  });
  if (!saved) return;
  const outcome =
    event.type === "session.execution.succeeded"
      ? ("success" as const)
      : event.type === "session.execution.failed" ||
          event.type === "session.execution.interrupted"
        ? ("failure" as const)
        : undefined;
  if (outcome) {
    const session = saved.sessions.find((item) => item.sessionID === sessionID);
    if (session) {
      await recordSkillOutcome(root, session.role, outcome, {
        sessionID,
        onlyRead: true,
      }).catch((error) => {
        log(root, "WARN", "skill outcome record failed", { sessionID, outcome }, error);
      });
    }
  }
  await publishSessionState(root, saved);
  const updated = saved.sessions.find((item) => item.sessionID === sessionID);
  if (!updated) return;
  // Worker timers flip running→review/blocked, and each write busts the
  // prompt prefix cache. `execution.started` only updates state and the
  // published file; review/blocked/done still refresh the instruction.
  // A chief-role session (legacy state) keeps every status write.
  if (updated.role === "chief" || updated.status !== "running") {
    await appendStateInstruction(
      ctx,
      root,
      sessionID,
      renderSessionStateForInstruction(saved, sessionID),
      renderSessionStateDeltaForInstruction(saved, sessionID, [sessionID]),
    );
  }
  if (!notify || !wake) return;
  try {
    wake.record([updated], saved.managerSessionID);
  } catch (error) {
    log(root, "ERROR", "wake notification enqueue failed", { sessionID }, error);
  }
}

export function createWakeNotifier(
  ctx: Ctx,
  root: string,
  windowMs?: number,
): WakeNotifier | undefined {
  if (!wakeOnDoneEnabled(ctx.options as Record<string, unknown>)) return undefined;
  return new WakeNotifier({
    root,
    ...(windowMs !== undefined ? { windowMs } : {}),
    send: async ({ managerSessionID, text }) => {
      await ctx.session.prompt({
        sessionID: managerSessionID,
        text,
        delivery: "steer",
        metadata: { "oh-my-team": { wake: true } },
      });
    },
  });
}

export async function watchEvents(
  ctx: Ctx,
  root: string,
  controller: AbortController,
  wake?: WakeNotifier,
): Promise<void> {
  let queue: Promise<void> = Promise.resolve();
  const notifier = wake ?? createWakeNotifier(ctx, root);
  const events = ctx.event.subscribe({
    types: [
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.idle",
      "session.deleted",
      "permission.asked",
      "form.created",
      "session.compaction.ended",
      "session.tool.input.started",
      "session.tool.called",
      "session.tool.success",
      "session.tool.failed",
      "session.step.started",
      "session.step.ended",
      "session.text.started",
      "session.text.ended",
    ],
    signal: controller.signal,
  });
  try {
    for await (const event of events) {
      const typed = event as EventLike;
      queue = queue
        .then(async () => {
          await handleEvent(ctx, root, typed, notifier);
        })
        .catch((error) => {
          log(root, "ERROR", "event sync failed", undefined, error);
          console.error("[oh-my-team] event sync failed", error);
        });
    }
  } finally {
    notifier?.dispose();
  }
}

async function bestEffort(
  root: string,
  label: string,
  work: () => Promise<void>,
  logEnabled = true,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (logEnabled) log(root, "ERROR", `${label} failed`, undefined, error);
    console.error(`[oh-my-team] ${label} failed`, error);
  }
}

export default Plugin.define({
  id: "oh-my-team",
  async setup(ctx) {
    const root = projectRoot(ctx);
    const explicitAgentID = optionalOption(ctx, "agentID");
    const initialized = isProjectInitialized(root);

    let releaseWatcher: (() => void) | undefined;
    const acquireWatcher = (): void => {
      if (!releaseWatcher) releaseWatcher = acquireEventWatcher(ctx, root);
    };
    const cleanup = (): void => {
      clearCompletionTimers();
      clearLiveTools();
      if (releaseWatcher) {
        releaseWatcher();
        releaseWatcher = undefined;
      } else {
        releaseUnownedEventWatcher(root);
      }
    };

    // One broken registration must not fail plugin activation: a failed setup
    // makes every request in the location return "plugins did not finish
    // activating", which the client shows as repeated request failures.
    await bestEffort(
      root,
      "command registration",
      () => registerCommands(ctx, root, explicitAgentID, acquireWatcher),
      initialized,
    );

    if (!initialized) {
      // Never remove agents for an uninitialized location: the server-wide
      // registry may hold another project's Chief, and without project.json
      // this project cannot prove ownership of any id. A /team-init command
      // later acquires a watcher reference through acquireWatcher.
      return cleanup;
    }

    // Resolve the project-owned Chief id (explicit option > project.json >
    // derived). Keep setup best-effort: a failed resolution falls back to the
    // legacy id instead of failing the whole location.
    let agentID =
      explicitAgentID && isValidChiefAgentID(explicitAgentID)
        ? explicitAgentID
        : LEGACY_CHIEF_AGENT_ID;
    try {
      agentID = (await resolveChiefAgentID(root, explicitAgentID)).agentID;
    } catch (error) {
      log(root, "ERROR", "chief id resolution failed", { root, explicitAgentID }, error);
      console.error("[oh-my-team] chief id resolution failed", error);
    }
    log(root, "INFO", "plugin setup", { root, agentID });

    acquireWatcher();
    await installRuntime(ctx, root, agentID, { logEnabled: true, strict: false });
    return cleanup;
  },
});
