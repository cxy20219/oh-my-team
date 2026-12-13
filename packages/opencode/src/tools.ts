import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  assertProjectLocal,
  createProjectWorktree,
  DEFAULT_ROLE_TEMPLATES,
  findSession,
  MARK_LIMITS,
  markSession,
  migrateLegacyState,
  readPlan,
  nowIso,
  readTeamState,
  renderSessionState,
  renderSessionStateForInstruction,
  renderStateSummary,
  sessionStateFile,
  worktreePath,
  worktreesDir,
  writePlan,
  type RolePermission,
  type TeamPlan,
  type TeamSession,
  type TeamState,
  type TeamStatus,
} from "@oh-my-team/core";
import { ensureRoleAgent, MANAGED_AGENT_PREFIX } from "./agents.js";
import { recordSkillOutcome } from "./learning-usage.js";
import { log } from "./logger.js";
import {
  clipText,
  gitEvidence,
  TOOL_OUTPUT_MAX_CHARS,
} from "./bounded-output.js";
import { formatAge, liveTool } from "./live-tools.js";
import {
  readAssistantSnapshot,
  recordAssistantSnapshot,
} from "./session-latest.js";
import { rolePromptFile } from "./prompts.js";
import { attachmentsByName, attachmentNames, callerAttachments, forwardPrompt } from "./attachments.js";
import { readWorks } from "./works-store.js";
import { renderWorkBoard } from "./work-board.js";
import { ensureProjectInfo, projectRoleAgent } from "./project-store.js";
import {
  commitsAhead,
  currentBranch,
  deleteBranch,
  isClean,
  mergeNoFf,
  removeWorktree,
  runCommand,
} from "./git.js";
import {
  loadOrCreateState,
  putStateInstructionIfChanged,
  saveAndPublish,
  type Ctx,
} from "./state-sync.js";

const fileSchema = {
  type: "object",
  properties: {
    uri: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
  },
  required: ["uri"],
  additionalProperties: false,
} as const;

const planSchema = {
  type: "object",
  properties: {
    base: { type: "string" },
    goal: { type: "string" },
    acceptance: { type: "array", items: { type: "string" }, maxItems: 20 },
    nonGoals: { type: "array", items: { type: "string" } },
    milestones: { type: "array", items: { type: "string" } },
    communication: { type: "string" },
    risks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          risk: { type: "string" },
          signal: { type: "string" },
          response: { type: "string" },
          owner: { type: "string" },
        },
        required: ["risk", "response"],
        additionalProperties: false,
      },
    },
    workstreams: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        properties: {
          role: { type: "string" },
          title: { type: "string" },
          agent: { type: "string" },
          deliverable: { type: "string" },
          files: { type: "array", items: { type: "string" } },
          dependencies: { type: "array", items: { type: "string" } },
          acceptance: { type: "array", items: { type: "string" } },
        },
        required: ["role", "title", "deliverable", "files", "acceptance"],
        additionalProperties: false,
      },
    },
  },
  required: ["goal", "acceptance", "workstreams"],
  additionalProperties: false,
} as const;

const spawnSchema = {
  type: "object",
  properties: {
    base: { type: "string" },
    sessions: {
      type: "array",
      maxItems: 20,
      items: {
        type: "object",
        properties: {
          role: { type: "string" },
          title: { type: "string" },
          agent: { type: "string" },
          instructions: { type: "string" },
          hidden: { type: "boolean" },
          color: { type: "string" },
          model: {
            type: "object",
            properties: {
              providerID: { type: "string" },
              id: { type: "string" },
              variant: { type: "string" },
            },
            required: ["providerID", "id"],
            additionalProperties: false,
          },
          permissions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                action: { type: "string" },
                resource: { type: "string" },
                effect: {
                  type: "string",
                  enum: ["allow", "deny", "ask"],
                },
              },
              required: ["action", "resource", "effect"],
              additionalProperties: false,
            },
          },
          branch: { type: "string" },
          task: { type: "string" },
          prompt: {
            type: "string",
            description:
              "Task for the worker. When files are forwarded, include a short background, confirmed conclusion, and the task.",
          },
          files: { type: "array", items: fileSchema },
          attachmentNames: {
            type: "array",
            items: { type: "string" },
            description:
              "Named attachments from recent user messages; use when one message has several tasks or attachments.",
          },
        },
        required: ["role", "title", "branch", "prompt"],
        additionalProperties: false,
      },
    },
    forwardAttachments: { type: "boolean" },
  },
  required: ["base", "sessions"],
  additionalProperties: false,
} as const;

const sendSchema = {
  type: "object",
  properties: {
    role: { type: "string" },
    text: {
      type: "string",
      description:
        "Task for the worker. When files are forwarded, include a short background, confirmed conclusion, and the task.",
    },
    task: { type: "string" },
    forwardAttachments: { type: "boolean" },
    files: { type: "array", items: fileSchema },
    attachmentNames: {
      type: "array",
      items: { type: "string" },
      description:
        "Named attachments from recent user messages; use when one message has several tasks or attachments.",
    },
  },
  required: ["role", "text"],
  additionalProperties: false,
} as const;

const markSchema = {
  type: "object",
  properties: {
    role: { type: "string" },
    status: {
      type: "string",
      enum: ["planned", "running", "blocked", "review", "done"],
    },
    current: { type: "string", maxLength: MARK_LIMITS.current },
    blocker: { type: "string", maxLength: MARK_LIMITS.blocker },
  },
  required: ["role", "status"],
  additionalProperties: false,
} as const;

const statusSchema = {
  type: "object",
  properties: {
    role: { type: "string" },
    detail: { type: "string", enum: ["compact", "full"] },
    maxChars: { type: "number" },
  },
  additionalProperties: false,
} as const;

const emptySchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

const reportSchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
    maxChars: { type: "number" },
  },
  additionalProperties: false,
} as const;

const collectSchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
    maxChars: { type: "number" },
  },
  additionalProperties: false,
} as const;

const verifySchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
    commands: { type: "array", items: { type: "string" }, maxItems: 50 },
    timeoutMs: { type: "number" },
    maxChars: { type: "number" },
  },
  required: ["commands"],
  additionalProperties: false,
} as const;

const mergeSchema = {
  type: "object",
  properties: {
    order: { type: "array", items: { type: "string" } },
    testCommand: { type: "string" },
    testTimeoutMs: { type: "number" },
  },
  additionalProperties: false,
} as const;

const COLLECT_DEFAULT_MAX_CHARS = 6_000;
const REPORT_DEFAULT_MAX_CHARS = 12_000;
const VERIFY_DEFAULT_MAX_CHARS = 8_000;
const STATUS_FULL_DEFAULT_MAX_CHARS = 12_000;

function charLimit(value: unknown, fallback: number): number {
  const number =
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(Math.max(Math.trunc(number), 200), TOOL_OUTPUT_MAX_CHARS);
}

const cleanupSchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
    force: { type: "boolean" },
    deleteBranches: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

const migrateSchema = {
  type: "object",
  properties: {
    source: { type: "string" },
    force: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

const permissionSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "reply"] },
    role: { type: "string" },
    requestID: { type: "string" },
    decision: { type: "string", enum: ["once", "always", "reject"] },
    message: { type: "string" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const formSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "reply", "cancel"] },
    role: { type: "string" },
    formID: { type: "string" },
    answer: { type: "object", additionalProperties: true },
    message: { type: "string" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const MANAGEMENT_TOOLS = [
  "plan",
  "spawn",
  "send",
  "mark",
  "merge",
  "cleanup",
  "verify",
  "permission",
  "form",
  "publish",
  "migrate",
] as const;

function requireChief(
  context: { agent?: string },
  chiefAgentID: string,
  tool: (typeof MANAGEMENT_TOOLS)[number],
): void {
  // The legacy "chief" id is kept as a compatibility alias for sessions created
  // before P2-4, but only when the canonical id is the project-derived form.
  // An explicitly configured custom id must not accept the literal "chief".
  const derivedChief = /^team-[0-9a-f]{8}-chief$/.test(chiefAgentID);
  if (
    context.agent !== chiefAgentID &&
    !(derivedChief && context.agent === "chief")
  ) {
    throw new Error(
      `team.${tool} is only available to the Chief agent (${chiefAgentID})`,
    );
  }
}

function projectRoot(ctx: Ctx): string {
  return resolve(ctx.location.project.canonical);
}

function projectID(ctx: Ctx): string {
  return ctx.location.project.id;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

function files(value: unknown): Array<{ uri: string; name?: string }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({
      uri: text(item.uri),
      ...(typeof item.name === "string" ? { name: item.name } : {}),
    }))
    .filter((item) => item.uri.length > 0);
}

const LIVE_STALE_MS = 5 * 60 * 1000;

interface LiveStatus {
  running: boolean;
  /** Prompted but no idle/final event yet: the worker is still working. */
  awaiting: boolean;
  final: boolean;
  blocked: boolean;
  /** Not running and no state update for LIVE_STALE_MS. Never true while running. */
  stale: boolean;
  outcome?: string;
  idle?: number;
  busy?: number;
  updatedAt?: number;
}

async function liveStatus(ctx: Ctx, session: TeamSession): Promise<LiveStatus> {
  if (!session.sessionID) {
    return {
      running: false,
      awaiting: false,
      final: false,
      blocked: false,
      stale: false,
    };
  }
  const info = await ctx.session.get({ sessionID: session.sessionID });
  const busy = info.time.busy;
  const idle = info.time.idle;
  const promptedAt = session.promptedAt ? Date.parse(session.promptedAt) : 0;
  const updatedAt = session.updatedAt ? Date.parse(session.updatedAt) : 0;
  const busyActive = busy !== undefined && (idle === undefined || idle < busy);
  const awaiting = promptedAt > 0 && (idle === undefined || idle < promptedAt);
  const running = busyActive || awaiting;
  const stale = !running && updatedAt > 0 && Date.now() - updatedAt > LIVE_STALE_MS;
  if (session.status === "done") {
    return {
      running: false,
      awaiting: false,
      final: true,
      blocked: false,
      stale: false,
      ...(info.outcome ? { outcome: info.outcome } : {}),
      ...(idle !== undefined ? { idle } : {}),
      ...(busy !== undefined ? { busy } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  }
  const final =
    !running &&
    Boolean(info.outcome) &&
    (promptedAt === 0 || (idle !== undefined && idle >= promptedAt));
  const blocked = session.status === "blocked" && !running;
  return {
    running,
    awaiting,
    final,
    blocked,
    stale,
    ...(info.outcome ? { outcome: info.outcome } : {}),
    ...(idle !== undefined ? { idle } : {}),
    ...(busy !== undefined ? { busy } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function dedupeFiles(items: Array<{ uri: string; name?: string }>): Array<{ uri: string; name?: string }> {
  const seen = new Set<string>();
  const result: Array<{ uri: string; name?: string }> = [];
  for (const item of items) {
    if (!item.uri || seen.has(item.uri)) continue;
    seen.add(item.uri);
    result.push(item);
  }
  return result;
}

/**
 * Deletion is limited to a direct child of .oh-my-team/worktrees/, and the leaf
 * itself must not be a symlink. Lexical project-local checks alone would still
 * allow removing .oh-my-team or another directory inside the project.
 */
function assertWorktreeChild(root: string, directory: string): void {
  const worktrees = resolve(worktreesDir(root));
  const target = resolve(directory);
  const rel = relative(worktrees, target);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    rel.includes("/") ||
    rel.includes("\\")
  ) {
    throw new Error(`refusing worktree path ${target}: not a direct child of ${worktrees}`);
  }
}

function assertRemovableWorktree(root: string, directory: string): void {
  assertWorktreeChild(root, directory);
  const target = resolve(directory);
  const info = lstatSync(target);
  if (info.isSymbolicLink()) {
    throw new Error(`refusing to remove symlink worktree ${target}`);
  }
}

/**
 * State paths are untrusted input. Only an existing worktree leaf that is a
 * direct child of worktrees/ may be moved or removed; symlinks are rejected
 * before any git/session side effect so the target is left intact.
 */
function assertSafeWorktreePath(root: string, directory: string): void {
  assertWorktreeChild(root, directory);
  const target = resolve(directory);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new Error(`refusing symlinked worktree ${target}`);
  }
}

async function ensureProjectSession(
  ctx: Ctx,
  sessionID: string,
  root: string,
): Promise<Awaited<ReturnType<Ctx["session"]["get"]>>> {
  const info = await ctx.session.get({ sessionID });
  if (info.projectID !== projectID(ctx)) {
    throw new Error(
      `session ${sessionID} belongs to project ${info.projectID}, not ${projectID(ctx)}`,
    );
  }
  const directory = info.location.directory;
  assertProjectLocal(root, directory);
  return info;
}

/**
 * Persist and publish a state change, then return a short tally for the tool
 * result. Full state stays in SESSION_STATE.md and team_status.
 */
async function sync(
  ctx: Ctx,
  root: string,
  update: ((state: TeamState) => boolean | void) | false,
  callerSessionID: string,
  alsoInject: Array<string | undefined> = [],
): Promise<string> {
  const saved = await saveAndPublish(ctx, root, update, [
    callerSessionID,
    ...alsoInject,
  ]);
  if (!saved) throw new Error(`team state is missing at ${root}`);
  return renderStateSummary(saved);
}

export async function registerTools(
  ctx: Ctx,
  chiefAgentID = "chief",
): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "team",
      description: "oh-my-team project-local team orchestration",
    });

    editor.add({
      name: "plan",
      description:
        "Validate an oh-my-team plan before spawning sessions. Checks goal, acceptance, workstreams, agent mappings, boundaries and duplicate roles.",
      input: planSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "plan");
        const root = projectRoot(ctx);
        const bounds = input as { acceptance?: unknown; workstreams?: unknown };
        if (Array.isArray(bounds.acceptance) && bounds.acceptance.length > 20) {
          throw new Error("acceptance supports at most 20 items");
        }
        if (Array.isArray(bounds.workstreams) && bounds.workstreams.length > 50) {
          throw new Error("workstreams supports at most 50 items");
        }
        const { validatePlan } = await import("@oh-my-team/core");
        const errors = validatePlan(input);
        if (errors.length > 0) {
          return {
            content: `plan: ${errors.length} error(s)\n- ${errors.join("\n- ")}`,
            metadata: { errors },
          };
        }
        const value = input as {
          base?: string;
          goal: string;
          acceptance: string[];
          workstreams: Array<Record<string, unknown>>;
        } & Record<string, unknown>;
        const base = value.base ?? (await currentBranch(root));
        const { base: _base, ...plan } = value;
        await writePlan(root, plan as unknown as TeamPlan, base);
        return {
          content: `plan: ok\nbase=${base}\nworkstreams=${value.workstreams.length}\nplan=${root}/.oh-my-team/plan.json`,
          metadata: { base, workstreams: value.workstreams.length },
        };
      },
    });

    editor.add({
      name: "spawn",
      description:
        "Create or reuse project-local worktrees and top-level sessions, send prompts, and publish SESSION_STATE.md. When forwarding attachments, write a 2-3 sentence background, confirmed conclusion, and task in each prompt; the plugin forwards only the files. Auto-forward uses only the latest user message; use per-session attachmentNames when tasks differ.",
      input: spawnSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "spawn");
        const root = projectRoot(ctx);
        const value = input as {
          base: string;
          forwardAttachments?: boolean;
          sessions: Array<{
            role: string;
            title: string;
            agent?: string;
            instructions?: string;
            hidden?: boolean;
            color?: string;
            model?: {
              providerID: string;
              id: string;
              variant?: string;
            };
            permissions?: RolePermission[];
            branch: string;
            task?: string;
            prompt: string;
            files?: unknown;
            attachmentNames?: unknown;
          }>;
        };
        if (!value.base || !Array.isArray(value.sessions) || value.sessions.length === 0) {
          throw new Error("base and at least one session are required");
        }
        if (value.sessions.length > 20) {
          throw new Error("spawn supports at most 20 sessions");
        }
        const state = await loadOrCreateState(root, value.base);
        if (state.base !== value.base) {
          throw new Error(`state base ${state.base} != ${value.base}`);
        }

        type Prepared = {
          role: string;
          sessionID: string;
          agentID: string;
          prompt: string;
          files: Array<{ uri: string; name?: string }>;
          task: string;
        };

        const lines: string[] = [];
        const prepared: Prepared[] = [];
        const plannedEntries = new Map<string, TeamSession>();
        const warnings: string[] = [];
        const caller = await ctx.session.get({ sessionID: context.sessionID });
        const inheritedModel = caller.model;
        const plan = await readPlan(root);
        if (plan?.base && plan.base !== value.base) {
          warnings.push(`plan base ${plan.base} != spawn base ${value.base}`);
        }
        const plannedRoles = new Set(
          plan?.plan.workstreams.map((workstream) => workstream.role) ?? [],
        );
        const forwarded =
          value.forwardAttachments === false
            ? []
            : await callerAttachments(ctx, context.sessionID, root, 5, {
                latestOnly: true,
              });
        const unbound = value.sessions.filter(
          (spec) =>
            stringList(spec.attachmentNames).length === 0 &&
            files(spec.files).length === 0,
        ).length;
        if (value.sessions.length > 1 && forwarded.length > 0 && unbound > 0) {
          warnings.push(
            `forwarded the latest attachments to ${unbound} unbound session(s); use attachmentNames per session when tasks differ`,
          );
        }

        for (const spec of value.sessions) {
          if (!spec.role || !spec.title || !spec.branch || !spec.prompt) {
            throw new Error("each session needs role, title, branch and prompt");
          }
          // Validate the role before ensureRoleAgent writes prompt/memory files.
          const directory = worktreePath(root, spec.role);
          const ensured = await ensureRoleAgent(ctx, root, {
            role: spec.role,
            title: spec.title,
            ...(spec.agent ? { agent: spec.agent } : {}),
            ...(spec.instructions ? { instructions: spec.instructions } : {}),
            ...(spec.hidden !== undefined ? { hidden: spec.hidden } : {}),
            ...(spec.color ? { color: spec.color } : {}),
            ...(spec.model ? { model: spec.model } : {}),
            ...(spec.permissions ? { permissions: spec.permissions } : {}),
          });
          if (ensured.warning) warnings.push(ensured.warning);
          if (plan && !plannedRoles.has(spec.role)) {
            warnings.push(`role ${spec.role} is not in the saved plan`);
          }

          const existing = findSession(state, spec.role);
          if (!existsSync(directory) || !existsSync(join(directory, ".git"))) {
            if (existsSync(directory)) {
              assertRemovableWorktree(root, directory);
              rmSync(directory, { recursive: true, force: true });
            }
            await createProjectWorktree({
              projectRoot: root,
              base: value.base,
              branch: spec.branch,
              role: spec.role,
            });
          }

          const model = spec.model ?? inheritedModel;
          let sessionID = existing?.sessionID;
          if (sessionID) {
            try {
              const info = await ensureProjectSession(ctx, sessionID, root);
              await ctx.session.move({ sessionID, directory });
              await ctx.session.update({ sessionID, title: spec.title });
              if (info.agent !== ensured.agentID) {
                await ctx.session.switchAgent({ sessionID, agent: ensured.agentID });
              }
              if (
                model &&
                (info.model?.providerID !== model.providerID ||
                  info.model?.id !== model.id ||
                  info.model?.variant !== model.variant)
              ) {
                await ctx.session.switchModel({ sessionID, model });
              }
            } catch {
              sessionID = undefined;
            }
          }
          if (!sessionID) {
            const created = await ctx.session.create({
              title: spec.title,
              location: { directory },
              agent: ensured.agentID,
              ...(model ? { model } : {}),
              metadata: {
                "oh-my-team": {
                  role: spec.role,
                  agent: ensured.agentID,
                  projectRoot: root,
                },
              },
            });
            sessionID = created.id;
            await ensureProjectSession(ctx, sessionID, root);
          }

          const entry: TeamSession = {
            role: spec.role,
            title: spec.title,
            agent: ensured.agentID,
            agentManaged: ensured.managed,
            branch: spec.branch,
            directory,
            sessionID,
            status: "planned",
            current: (spec.task ?? spec.prompt.split("\n")[0] ?? "").slice(
              0,
              MARK_LIMITS.current,
            ),
            blocker: "",
            updatedAt: nowIso(),
          };
          plannedEntries.set(spec.role, entry);
          const explicit = files(spec.files);
          const named = stringList(spec.attachmentNames);
          if (explicit.length > 0 && named.length > 0) {
            throw new Error(`${spec.role}: use files or attachmentNames, not both`);
          }
          const selected =
            explicit.length > 0
              ? explicit
              : named.length > 0
                ? await attachmentsByName(ctx, context.sessionID, root, named)
                : forwarded;
          const promptFiles = dedupeFiles(selected);
          if (promptFiles.length > 0 && spec.prompt.trim().length < 30) {
            warnings.push(
              `${spec.role}: short prompt with attachments; add a background and conclusion`,
            );
          }
          const fileSuffix =
            promptFiles.length > 0
              ? `, attachments: ${attachmentNames(promptFiles).join(", ")}`
              : "";
          lines.push(
            `${spec.role} -> ${sessionID} (agent=${ensured.agentID}${fileSuffix})`,
          );
          prepared.push({
            role: spec.role,
            sessionID,
            agentID: ensured.agentID,
            prompt: forwardPrompt(spec.prompt, promptFiles),
            files: promptFiles,
            task: entry.current,
          });
        }

        // Publish before prompting so every worker sees the state on its first call.
        await sync(
          ctx,
          root,
          (latest) => {
            if (latest.base !== value.base) {
              throw new Error(`state base ${latest.base} != ${value.base}`);
            }
            // Wake the session that spawned the workers when they finish.
            latest.managerSessionID = context.sessionID;
            for (const entry of plannedEntries.values()) {
              const index = latest.sessions.findIndex((item) => item.role === entry.role);
              if (index === -1) latest.sessions.push(entry);
              else latest.sessions[index] = { ...latest.sessions[index], ...entry };
            }
            return true;
          },
          context.sessionID,
        );

        const errors: string[] = [];
        const failedRoles = new Map<string, string>();
        const ready: Array<{ item: Prepared; busy: boolean }> = [];
        for (const item of prepared) {
          try {
            const info = await ctx.session.get({ sessionID: item.sessionID });
            const busy =
              info.time.busy !== undefined &&
              (info.time.idle === undefined || info.time.idle < info.time.busy);
            ready.push({ item, busy });
          } catch (error) {
            failedRoles.set(item.role, String(error));
            errors.push(`${item.role}: ${String(error)}`);
          }
        }

        // Mark running before prompting so a fast worker completion cannot be
        // overwritten by a stale spawn snapshot.
        if (ready.length > 0) {
          const promptedAt = nowIso();
          await sync(
            ctx,
            root,
            (latest) => {
              let changed = false;
              for (const { item } of ready) {
                const entry = findSession(latest, item.role);
                if (!entry) continue;
                entry.promptedAt = promptedAt;
                entry.status = "running";
                entry.current = item.task;
                entry.blocker = "";
                entry.updatedAt = promptedAt;
                changed = true;
              }
              return changed;
            },
            context.sessionID,
          );
        }

        for (const { item } of ready) {
          try {
            await ctx.session.prompt({
              sessionID: item.sessionID,
              text: item.prompt,
              delivery: "steer",
              ...(item.files.length > 0 ? { files: item.files } : {}),
              metadata: {
                "oh-my-team": {
                  role: item.role,
                  agent: item.agentID,
                  projectRoot: root,
                },
              },
            });
          } catch (error) {
            failedRoles.set(item.role, String(error));
            errors.push(`${item.role}: ${String(error)}`);
          }
        }

        if (failedRoles.size > 0) {
          await sync(
            ctx,
            root,
            (latest) => {
              let changed = false;
              for (const [role, blocker] of failedRoles) {
                const entry = findSession(latest, role);
                if (!entry) continue;
                entry.status = "blocked";
                entry.blocker = blocker.slice(0, MARK_LIMITS.blocker);
                entry.updatedAt = nowIso();
                changed = true;
              }
              return changed;
            },
            context.sessionID,
          );
        }

        const summary = await sync(ctx, root, false, context.sessionID);
        const warningText = warnings.length > 0 ? `\nwarnings:\n${warnings.join("\n")}` : "";
        const errorText = errors.length > 0 ? `\nerrors:\n${errors.join("\n")}` : "";
        return {
          content: `spawned:\n${lines.join("\n")}${warningText}${errorText}\n${summary}`,
          metadata: { sessions: lines, errors, warnings },
        };
      },
    });

    editor.add({
      name: "status",
      description:
        "Read project team state and live session status. Returns compact role lines by default; detail=full also returns and injects the full state table.",
      input: statusSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const value = input as {
          role?: unknown;
          detail?: unknown;
          maxChars?: unknown;
        };
        const role = text(value.role);
        const detail = value.detail === "full" ? "full" : "compact";
        const maxChars = charLimit(value.maxChars, STATUS_FULL_DEFAULT_MAX_CHARS);
        const selected = role
          ? state.sessions.filter((session) => session.role === role)
          : state.sessions;
        const lines: string[] = [];
        for (const session of selected) {
          if (!session.sessionID) {
            lines.push(`${session.role}: no sessionID`);
            continue;
          }
          try {
            await ensureProjectSession(ctx, session.sessionID, root);
            const live = await liveStatus(ctx, session);
            const liveLabel = live.running
              ? "running"
              : live.blocked
                ? "blocked"
                : live.final
                  ? "done"
                  : "idle";
            const tool = live.running ? liveTool(session.sessionID) : undefined;
            const toolText = tool
              ? ` tool=${tool.name} age=${formatAge(Date.now() - tool.startedAt)}`
              : "";
            lines.push(
              `${session.role}: agent=${session.agent ?? "-"} state=${session.status} live=${liveLabel} running=${live.running} awaiting=${live.awaiting} final=${live.final} blocked=${live.blocked} stale=${live.stale} outcome=${live.outcome ?? "-"}${toolText} updated=${session.updatedAt}`,
            );
          } catch (error) {
            lines.push(`${session.role}: session error: ${String(error)}`);
          }
        }
        const summary = `state: ${selected.length} session(s), active=${selected.filter((session) => session.status !== "done").length}`;
        const works = await readWorks(root).catch(() => undefined);
        const board = works ? renderWorkBoard(works.works, state.sessions) : "";
        if (detail === "compact") {
          return {
            content: clipText(
              `${lines.join("\n")}\n${summary}${board ? `\n\n${board}` : ""}`,
              maxChars,
              "status truncated",
            ),
            metadata: { detail },
          };
        }
        const markdown = renderSessionState(state);
        await putStateInstructionIfChanged(
          ctx,
          root,
          context.sessionID,
          renderSessionStateForInstruction(state, context.sessionID),
        );
        return {
          content: clipText(
            `${lines.join("\n")}\n\n${board ? `${board}\n\n` : ""}${markdown}`,
            maxChars,
            "status truncated",
          ),
          metadata: { detail },
        };
      },
    });

    editor.add({
      name: "report",
      description:
        "Build a final markdown report from state, live status, branch commits, diffstat, and blockers.",
      input: reportSchema,
      options: { codemode: true },
      execute: async (input) => {
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const value = input as { roles?: string[]; maxChars?: unknown };
        const maxChars = charLimit(value.maxChars, REPORT_DEFAULT_MAX_CHARS);
        const selected =
          value.roles && value.roles.length > 0
            ? state.sessions.filter((session) => value.roles!.includes(session.role))
            : state.sessions;
        const plan = await readPlan(root);
        const lines = [
          "# Team Report",
          "",
          `Project: \`${state.projectRoot}\``,
          `Base: ${state.base}`,
          `Updated: ${state.updatedAt}`,
        ];
        if (plan) {
          lines.push("", `Goal: ${plan.plan.goal}`, "", "Acceptance:");
          for (const item of plan.plan.acceptance) lines.push(`- ${item}`);
        }
        lines.push(
          "",
          "| role | status | agent | live | commits | blocker |",
          "|---|---|---|---|---|---|",
        );
        const details: string[] = [];
        const results = await Promise.all(
          selected.map(async (session) => {
            let live = "-";
            try {
              if (session.sessionID) {
                await ensureProjectSession(ctx, session.sessionID, root);
              }
              const status = await liveStatus(ctx, session);
              live = status.blocked
                ? "blocked"
                : status.final
                  ? `final:${status.outcome ?? "-"}`
                  : status.running
                    ? "running"
                    : "waiting";
            } catch (error) {
              live = `error:${String(error).slice(0, 80)}`;
            }
            let commits = "-";
            let stat = "";
            try {
              const range = `${state.base}..${session.branch}`;
              const evidence = await gitEvidence(root, range, { includeLog: false });
              commits = String(evidence.commits);
              stat = evidence.stat;
            } catch {
              commits = "?";
            }
            return {
              line: `| ${session.role} | ${session.status} | ${session.agent ?? "-"} | ${live} | ${commits} | ${session.blocker.replaceAll("|", "\\|") || "-"} |`,
              detail: `## ${session.role}\nstatus=${session.status} live=${live} branch=${session.branch}\n\n${
                stat ? `\`\`\`\n${stat}\n\`\`\`` : "(no diffstat)"
              }`,
            };
          }),
        );
        for (const result of results) {
          lines.push(result.line);
          details.push(result.detail);
        }
        return {
          content: clipText(
            `${lines.join("\n")}\n\n${details.join("\n\n")}`,
            maxChars,
            "report truncated",
          ),
        };
      },
    });

    editor.add({
      name: "collect",
      description:
        "Read each role's latest assistant text and tool finishes without asking the model to summarize.",
      input: collectSchema,
      options: { codemode: true },
      execute: async (input) => {
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const value = input as { roles?: string[]; maxChars?: number };
        const selected =
          value.roles && value.roles.length > 0
            ? state.sessions.filter((session) => value.roles!.includes(session.role))
            : state.sessions;
        if (selected.length === 0) throw new Error("no team sessions to collect");
        const maxChars = Math.min(Math.max(value.maxChars ?? COLLECT_DEFAULT_MAX_CHARS, 200), 20_000);
        const sections = await Promise.all(
          selected.map(async (session) => {
            if (!session.sessionID) {
              return `## ${session.role}\nno sessionID`;
            }
            const info = await ensureProjectSession(ctx, session.sessionID, root);
            const directory = info.location.directory;
            // The context hook records the latest assistant message for each
            // team session, so the normal collect path avoids re-requesting the
            // full history. Fall back to context only on a cold cache.
            let assistant = readAssistantSnapshot(session.sessionID);
            if (!assistant) {
              const messages = await ctx.session.context({ sessionID: session.sessionID });
              recordAssistantSnapshot(session.sessionID, messages);
              assistant = readAssistantSnapshot(session.sessionID);
            }
            if (!assistant) {
              return `## ${session.role}\nno assistant message`;
            }
            const text = assistant.text;
            const tools = assistant.tools;
            const live = liveTool(session.sessionID);
            const liveText = live
              ? ` liveTool=${live.name} age=${formatAge(Date.now() - live.startedAt)}`
              : "";
            const clipped = clipText(text, maxChars, "assistant truncated");
            let evidence = "";
            if (existsSync(directory)) {
              try {
                const range = `${state.base}..HEAD`;
                const value = await gitEvidence(directory, range, { includeLog: true });
                evidence = `\ncommits: ${value.commits} total\nrecent:\n${value.log || "(none)"}\ndiffstat:\n${value.stat || "(none)"}`;
              } catch {
                evidence = "\ncommits: (unavailable)";
              }
            }
            return `## ${session.role}\nfinish=${assistant.finish ?? "-"} tools=${tools.length > 0 ? tools.join(", ") : "-"}${liveText}${evidence}\n${clipped || "(no text)"}`;
          }),
        );
        return {
          content: clipText(
            sections.join("\n\n"),
            maxChars,
            "collect truncated",
          ),
        };
      },
    });

    editor.add({
      name: "verify",
      description:
        "Run acceptance commands in each role worktree and mark it review or blocked.",
      input: verifySchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "verify");
        const root = projectRoot(ctx);
        const value = input as {
          roles?: string[];
          commands: string[];
          timeoutMs?: number;
          maxChars?: unknown;
        };
        const maxChars = charLimit(value.maxChars, VERIFY_DEFAULT_MAX_CHARS);
        if (!Array.isArray(value.commands) || value.commands.length === 0) {
          throw new Error("commands must be a non-empty array");
        }
        if (value.commands.length > 50) {
          throw new Error("verify supports at most 50 commands");
        }
        const state = await readTeamState(root);
        const selected =
          value.roles && value.roles.length > 0
            ? state.sessions.filter((session) => value.roles!.includes(session.role))
            : state.sessions;
        if (selected.length === 0) throw new Error("no team sessions to verify");
        const timeoutMs = Math.min(Math.max(value.timeoutMs ?? 300_000, 1_000), 1_800_000);
        const notes: string[] = [];
        const issues: string[] = [];
        const patches: Array<{ role: string; status: TeamStatus; blocker: string }> = [];
        for (const session of selected) {
          if (!existsSync(session.directory)) {
            const blocker = `verify: directory missing ${session.directory}`;
            patches.push({ role: session.role, status: "blocked", blocker });
            issues.push(`${session.role}: ${blocker}`);
            continue;
          }
          const failures: string[] = [];
          for (const command of value.commands) {
            const result = await runCommand(session.directory, command, timeoutMs);
            if (!result.ok) {
              failures.push(
                `${command} (timedOut=${result.timedOut}): ${result.stderr.slice(0, 1_000)}`,
              );
            }
          }
          if (failures.length === 0) {
            patches.push({ role: session.role, status: "review", blocker: "" });
            notes.push(`${session.role}: verify ok (${value.commands.length} command(s))`);
          } else {
            patches.push({
              role: session.role,
              status: "blocked",
              blocker: `verify failed: ${failures[0]}`,
            });
            issues.push(`${session.role}: ${failures.join("; ")}`);
          }
          await recordSkillOutcome(
            root,
            session.role,
            failures.length === 0 ? "success" : "failure",
            {
              ...(session.sessionID ? { sessionID: session.sessionID } : {}),
              onlyRead: true,
            },
          ).catch((error) => {
            log(root, "WARN", "skill outcome record failed", { role: session.role }, error);
          });
          if (failures.length > 0) {
            await recordSkillOutcome(
              root,
              session.role,
              "harmful",
              {
                ...(session.sessionID ? { sessionID: session.sessionID } : {}),
                onlyRead: true,
              },
            ).catch((error) => {
              log(root, "WARN", "automatic harmful feedback failed", { role: session.role }, error);
            });
          }
        }
        const summary = await sync(
          ctx,
          root,
          (latest) => {
            for (const patch of patches) {
              const entry = findSession(latest, patch.role);
              if (!entry) continue;
              entry.status = patch.status;
              entry.blocker = patch.blocker;
              entry.updatedAt = nowIso();
            }
            return patches.length > 0;
          },
          context.sessionID,
        );
        return {
          content: clipText(
            `verify:${issues.length === 0 ? " ok" : " issues"}\n${notes.join("\n")}${
              issues.length > 0 ? `\nissues:\n${issues.join("\n")}` : ""
            }\n${summary}`,
            maxChars,
            "verify truncated",
          ),
          metadata: { notes, issues },
        };
      },
    });

    editor.add({
      name: "merge",
      description:
        "Merge role branches into the current base in order, after checking worktree cleanliness and commits.",
      input: mergeSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "merge");
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const value = input as {
          order?: string[];
          testCommand?: string;
          testTimeoutMs?: number;
        };
        const roles =
          value.order && value.order.length > 0
            ? value.order
            : state.sessions.map((session) => session.role);
        if (roles.length === 0) throw new Error("no roles to merge");
        const checkedOut = await currentBranch(root);
        if (checkedOut !== state.base) {
          throw new Error(
            `project root is on branch ${checkedOut}, expected base ${state.base}; ` +
              `switch back with \`git switch ${state.base}\` before team_merge`,
          );
        }
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          action: "team.merge",
          resources: roles,
        });
        if (!(await isClean(root))) {
          throw new Error(`project root is dirty: ${root}`);
        }

        const notes: string[] = [];
        const issues: string[] = [];
        const merged: string[] = [];
        const patches = new Map<string, { status: TeamStatus; blocker: string }>();

        for (const role of roles) {
          const session = findSession(state, role);
          if (!session) {
            issues.push(`${role}: no team session`);
            continue;
          }
          if (!existsSync(session.directory)) {
            issues.push(`${role}: worktree missing: ${session.directory}`);
            continue;
          }
          if (!(await isClean(session.directory))) {
            issues.push(`${role}: worktree dirty`);
            continue;
          }
          const branch = await currentBranch(session.directory);
          if (branch !== session.branch) {
            issues.push(`${role}: branch ${branch} != ${session.branch}`);
            continue;
          }
          const ahead = await commitsAhead(session.directory, state.base);
          if (ahead === 0) {
            patches.set(role, { status: "done", blocker: "" });
            notes.push(`${role}: no commits ahead of ${state.base}`);
            continue;
          }
          try {
            await mergeNoFf(root, branch, `merge ${role} (${branch})`);
            patches.set(role, { status: "review", blocker: "" });
            merged.push(role);
            notes.push(`${role}: merged ${branch} (${ahead} commit(s))`);
          } catch (error) {
            patches.set(role, { status: "blocked", blocker: String(error) });
            issues.push(`${role}: ${String(error)}`);
            break;
          }
        }

        if (issues.length === 0 && value.testCommand) {
          const result = await runCommand(
            root,
            value.testCommand,
            Math.min(Math.max(value.testTimeoutMs ?? 300_000, 1_000), 1_800_000),
          );
          if (!result.ok) {
            for (const role of merged) {
              patches.set(role, {
                status: "blocked",
                blocker: `test command failed: ${value.testCommand}`,
              });
            }
            issues.push(
              `test command failed (timedOut=${result.timedOut}): ${result.stderr.slice(0, 2_000)}`,
            );
          } else {
            notes.push(`tests: ok (${value.testCommand})`);
          }
        }

        if (issues.length === 0) {
          for (const role of merged) {
            patches.set(role, { status: "done", blocker: "" });
          }
        }

        const summary = await sync(
          ctx,
          root,
          (latest) => {
            for (const [role, patch] of patches) {
              const entry = findSession(latest, role);
              if (!entry) continue;
              entry.status = patch.status;
              entry.blocker = patch.blocker;
              entry.updatedAt = nowIso();
            }
            return patches.size > 0;
          },
          context.sessionID,
        );
        return {
          content: `merge:${issues.length === 0 ? " ok" : " issues"}\n${notes.join("\n")}${
            issues.length > 0 ? `\nissues:\n${issues.join("\n")}` : ""
          }\n${summary}`,
          metadata: { notes, issues },
        };
      },
    });

    editor.add({
      name: "cleanup",
      description:
        "Move sessions back to the project root and remove worktrees. Sessions are retained.",
      input: cleanupSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "cleanup");
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const value = input as {
          roles?: string[];
          force?: boolean;
          deleteBranches?: boolean;
        };
        const selected =
          value.roles && value.roles.length > 0
            ? state.sessions.filter((session) => value.roles!.includes(session.role))
            : state.sessions;
        if (selected.length === 0) throw new Error("no team sessions to clean up");
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          action: "team.cleanup",
          resources: selected.map((session) => session.role),
        });

        const notes: string[] = [];
        const issues: string[] = [];
        const cleaned: string[] = [];
        for (const session of selected) {
          const force = value.force === true;
          if (!force && session.status !== "done" && session.status !== "review") {
            issues.push(`${session.role}: status ${session.status}; use force`);
            continue;
          }
          if (resolve(session.directory) === root) {
            notes.push(`${session.role}: already at project root`);
            continue;
          }
          try {
            assertSafeWorktreePath(root, session.directory);
          } catch (error) {
            issues.push(`${session.role}: ${String(error)}`);
            continue;
          }
          if (existsSync(session.directory) && !(await isClean(session.directory)) && !force) {
            issues.push(`${session.role}: worktree dirty; use force`);
            continue;
          }
          if (session.sessionID) {
            try {
              await ensureProjectSession(ctx, session.sessionID, root);
              await ctx.session.move({ sessionID: session.sessionID, directory: root });
            } catch (error) {
              issues.push(`${session.role}: session move failed: ${String(error)}`);
              continue;
            }
          }
          const oldDirectory = session.directory;
          if (existsSync(oldDirectory)) {
            try {
              await removeWorktree(root, oldDirectory, force);
            } catch (error) {
              issues.push(`${session.role}: worktree remove failed: ${String(error)}`);
            }
          }
          // Keep an empty placeholder for OpenCode reload: old session events may
          // still point here. team_spawn removes it before creating a real worktree.
          try {
            mkdirSync(oldDirectory, { recursive: true, mode: 0o700 });
          } catch {
            // best effort
          }
          if (value.deleteBranches) {
            try {
              await deleteBranch(root, session.branch, force);
            } catch (error) {
              issues.push(`${session.role}: branch delete failed: ${String(error)}`);
            }
          }
          cleaned.push(session.role);
          notes.push(`${session.role}: worktree removed, session retained`);
        }

        const summary = await sync(
          ctx,
          root,
          (latest) => {
            for (const role of cleaned) {
              const entry = findSession(latest, role);
              if (!entry) continue;
              entry.directory = root;
              entry.status = "done";
              entry.blocker = "";
              entry.updatedAt = nowIso();
            }
            return cleaned.length > 0;
          },
          context.sessionID,
        );
        return {
          content: `cleanup:${issues.length === 0 ? " ok" : " issues"}\n${notes.join("\n")}${
            issues.length > 0 ? `\nissues:\n${issues.join("\n")}` : ""
          }\n${summary}`,
          metadata: { notes, issues },
        };
      },
    });

    editor.add({
      name: "permission",
      description:
        "List or answer pending permission requests for team roles, so the Chief can decide without the user.",
      input: permissionSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "permission");
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const value = input as {
          action: "list" | "reply";
          role?: string;
          requestID?: string;
          decision?: "once" | "always" | "reject";
          message?: string;
        };
        if (value.action === "list") {
          const selected = value.role
            ? state.sessions.filter((session) => session.role === value.role)
            : state.sessions;
          const lines: string[] = [];
          for (const session of selected) {
            if (!session.sessionID) continue;
            await ensureProjectSession(ctx, session.sessionID, root);
            const requests = await ctx.permission.list({ sessionID: session.sessionID });
            for (const request of requests) {
              lines.push(
                `${session.role}: request=${request.id} action=${request.action} resources=${request.resources.join(",")}${request.message ? ` message=${request.message}` : ""}`,
              );
            }
          }
          return { content: lines.length > 0 ? lines.join("\n") : "permission: none pending" };
        }
        if (!value.role || !value.requestID || !value.decision) {
          throw new Error("reply needs role, requestID and decision");
        }
        const session = findSession(state, value.role);
        if (!session?.sessionID) throw new Error(`role ${value.role} has no session`);
        await ensureProjectSession(ctx, session.sessionID, root);
        await ctx.permission.reply({
          sessionID: session.sessionID,
          requestID: value.requestID,
          decision: value.decision,
          ...(value.message ? { message: value.message } : {}),
        });
        return { content: `permission: replied ${value.role} ${value.requestID} ${value.decision}` };
      },
    });

    editor.add({
      name: "form",
      description:
        "List, answer, or cancel pending forms for team roles, so the Chief can decide without the user.",
      input: formSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "form");
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const formsApi = (ctx.session as unknown as { form?: typeof ctx.session.form }).form;
        if (!formsApi) {
          return { content: "form: not supported by this OpenCode server" };
        }
        const value = input as {
          action: "list" | "reply" | "cancel";
          role?: string;
          formID?: string;
          answer?: Record<string, string | number | boolean | string[]>;
          message?: string;
        };
        if (value.action === "list") {
          const selected = value.role
            ? state.sessions.filter((session) => session.role === value.role)
            : state.sessions;
          const lines: string[] = [];
          for (const session of selected) {
            if (!session.sessionID) continue;
            await ensureProjectSession(ctx, session.sessionID, root);
            const forms = await formsApi.list({ sessionID: session.sessionID });
            for (const form of forms) {
              lines.push(
                `${session.role}: form=${form.id} title=${form.title} fields=${form.fields.map((field) => field.key).join(",")}`,
              );
            }
          }
          return { content: lines.length > 0 ? lines.join("\n") : "form: none pending" };
        }
        if (!value.role || !value.formID) {
          throw new Error("reply/cancel needs role and formID");
        }
        const session = findSession(state, value.role);
        if (!session?.sessionID) throw new Error(`role ${value.role} has no session`);
        await ensureProjectSession(ctx, session.sessionID, root);
        if (value.action === "reply") {
          if (!value.answer) throw new Error("reply needs answer");
          await formsApi.reply({
            sessionID: session.sessionID,
            formID: value.formID,
            answer: value.answer,
          });
          return { content: `form: replied ${value.role} ${value.formID}` };
        }
        await formsApi.cancel({
          sessionID: session.sessionID,
          formID: value.formID,
          ...(value.message ? { message: value.message } : {}),
        });
        return { content: `form: cancelled ${value.role} ${value.formID}` };
      },
    });

    editor.add({
      name: "send",
      description:
        "Send a follow-up task to one existing role and mark it running. When forwarding attachments, write a 2-3 sentence background, confirmed conclusion, and task in text; the plugin forwards only the files. Auto-forward uses only the latest user message; use attachmentNames to pick specific files when a message has several tasks or attachments.",
      input: sendSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "send");
        const root = projectRoot(ctx);
        const value = input as {
          role: string;
          text: string;
          task?: string;
          forwardAttachments?: boolean;
          files?: unknown;
          attachmentNames?: unknown;
        };
        const state = await readTeamState(root);
        const session = findSession(state, value.role);
        if (!session?.sessionID) throw new Error(`role ${value.role} has no session`);
        await ensureProjectSession(ctx, session.sessionID, root);
        const explicit = files(value.files);
        const named = stringList(value.attachmentNames);
        if (explicit.length > 0 && named.length > 0) {
          throw new Error("use files or attachmentNames, not both");
        }
        const forwarded =
          explicit.length === 0 && named.length === 0 && value.forwardAttachments !== false
            ? await callerAttachments(ctx, context.sessionID, root, 5, {
                latestOnly: true,
              })
            : [];
        const selected =
          explicit.length > 0
            ? explicit
            : named.length > 0
              ? await attachmentsByName(ctx, context.sessionID, root, named)
              : forwarded;
        const promptFiles = dedupeFiles(selected);
        const shortBrief = promptFiles.length > 0 && value.text.trim().length < 30;
        const promptText = forwardPrompt(value.text, promptFiles);
        const promptedAt = nowIso();
        // Mark running before sending so an immediate completion event is not
        // overwritten by a later write based on this call's earlier snapshot.
        await markSession(root, state, value.role, {
          status: "running",
          current: value.task ?? value.text.split("\n")[0]?.slice(0, 120) ?? "",
          blocker: "",
          promptedAt,
        });
        try {
          await ctx.session.prompt({
            sessionID: session.sessionID,
            text: promptText,
            delivery: "steer",
            ...(promptFiles.length > 0 ? { files: promptFiles } : {}),
            metadata: {
              "oh-my-team": {
                role: value.role,
                agent: session.agent ?? null,
                projectRoot: root,
              },
            },
          });
        } catch (error) {
          await markSession(root, state, value.role, {
            status: "blocked",
            blocker: String(error),
            promptedAt,
          }).catch(() => undefined);
          throw error;
        }
        const summary = await sync(ctx, root, false, context.sessionID, [
          session.sessionID,
        ]);
        const filesLine =
          promptFiles.length > 0
            ? `\nattachments: ${attachmentNames(promptFiles).join(", ")}`
            : "";
        const warning = shortBrief
          ? "\nwarning: attachment task text is short; add a background and conclusion"
          : "";
        return { content: `sent: ${value.role}${filesLine}${warning}\n${summary}` };
      },
    });

    editor.add({
      name: "mark",
      description: "Update one role's status, current task, and blocker.",
      input: markSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "mark");
        const root = projectRoot(ctx);
        const value = input as {
          role: string;
          status: TeamStatus;
          current?: string;
          blocker?: string;
        };
        if (value.current !== undefined && value.current.length > MARK_LIMITS.current) {
          throw new Error(`current exceeds ${MARK_LIMITS.current} characters`);
        }
        if (value.blocker !== undefined && value.blocker.length > MARK_LIMITS.blocker) {
          throw new Error(`blocker exceeds ${MARK_LIMITS.blocker} characters`);
        }
        const state = await readTeamState(root);
        const target = findSession(state, value.role);
        await markSession(root, state, value.role, {
          status: value.status,
          ...(value.current !== undefined ? { current: value.current } : {}),
          ...(value.blocker !== undefined
            ? { blocker: value.blocker }
            : value.status === "blocked"
              ? {}
              : { blocker: "" }),
        });
        const summary = await sync(ctx, root, false, context.sessionID, [
          target?.sessionID,
        ]);
        const automatic =
          value.status === "done"
            ? ("helpful" as const)
            : value.status === "blocked"
              ? ("harmful" as const)
              : undefined;
        if (automatic) {
          const latest = await readTeamState(root).catch(() => undefined);
          const session = latest?.sessions.find((item) => item.role === value.role);
          if (session?.sessionID) {
            await recordSkillOutcome(root, value.role, automatic, {
              sessionID: session.sessionID,
              onlyRead: true,
            }).catch((error) => {
              log(root, "WARN", "automatic feedback failed", {
                role: value.role,
                feedback: automatic,
              }, error);
            });
          }
        }
        return { content: `marked: ${value.role} -> ${value.status}\n${summary}` };
      },
    });

    editor.add({
      name: "publish",
      description: "Write .oh-my-team/SESSION_STATE.md and inject it into this session.",
      input: emptySchema,
      options: { codemode: true },
      execute: async (_input, context) => {
        requireChief(context, chiefAgentID, "publish");
        const root = projectRoot(ctx);
        const summary = await sync(ctx, root, false, context.sessionID);
        return { content: `published: ${sessionStateFile(root)}\n${summary}` };
      },
    });

    editor.add({
      name: "agents",
      description:
        "List built-in role agent templates, project prompts, and current role assignments.",
      input: emptySchema,
      options: { codemode: true },
      execute: async () => {
        const root = projectRoot(ctx);
        const project = await ensureProjectInfo(root);
        let sessions: TeamSession[] = [];
        try {
          sessions = (await readTeamState(root)).sessions;
        } catch {
          sessions = [];
        }
        const lines = ["| role | agent | prompt | status |", "|---|---|---|---|"];
        for (const template of DEFAULT_ROLE_TEMPLATES) {
          const session = sessions.find((item) => item.role === template.role);
          const agentID = session?.agent ?? projectRoleAgent(project, root, template.role);
          lines.push(
            `| ${template.role} | ${agentID} | ${existsSync(rolePromptFile(root, template.role)) ? "yes" : "no"} | ${session?.status ?? "-"} |`,
          );
        }
        return { content: lines.join("\n") };
      },
    });

    editor.add({
      name: "migrate",
      description:
        "Import a legacy .opencode-team.json state into .oh-my-team/state.json without deleting the old file.",
      input: migrateSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        requireChief(context, chiefAgentID, "migrate");
        const root = projectRoot(ctx);
        const value = input as { source?: string; force?: boolean };
        const candidates = [
          join(root, ".opencode-team.json"),
          join(root, ".opencode-team", "state.json"),
        ];
        const source = value.source
          ? resolve(root, value.source)
          : candidates.find((path) => existsSync(path));
        if (!source) throw new Error("legacy state not found");
        assertProjectLocal(root, source);
        const target = join(root, ".oh-my-team", "state.json");
        if (existsSync(target) && !value.force) {
          throw new Error(`${target} already exists; use force to replace it`);
        }
        const raw = JSON.parse(readFileSync(source, "utf8")) as unknown;
        const state = migrateLegacyState(root, raw);
        for (const session of state.sessions) {
          const ensured = await ensureRoleAgent(ctx, root, {
            role: session.role,
            title: session.title,
            ...(session.agent ? { agent: session.agent } : {}),
          });
          session.agent = ensured.agentID;
          session.agentManaged = ensured.managed;
        }
        const summary = await sync(
          ctx,
          root,
          (latest) => {
            latest.base = state.base;
            latest.projectRoot = state.projectRoot;
            latest.sessions = state.sessions;
            if (state.decisions) latest.decisions = state.decisions;
            return true;
          },
          context.sessionID,
        );
        return {
          content: `migrate: ok\nsource=${source}\nsessions=${state.sessions.length}\nold state retained\n${summary}`,
          metadata: { source, sessions: state.sessions.length },
        };
      },
    });

    editor.add({
      name: "doctor",
      description:
        "Check project scope, state, worktrees, and session project IDs before spawning.",
      input: emptySchema,
      options: { codemode: true },
      execute: async () => {
        const root = projectRoot(ctx);
        const issues: string[] = [];
        let state: TeamState | undefined;
        try {
          state = await readTeamState(root);
        } catch {
          return { content: `doctor: no state at ${root}/.oh-my-team/state.json` };
        }
        if (resolve(state.projectRoot) !== root) {
          issues.push(`state projectRoot ${state.projectRoot} != ${root}`);
        }
        for (const legacy of [".opencode-team.json", ".opencode-team"]) {
          if (existsSync(join(root, legacy))) {
            issues.push(`legacy team state found: ${legacy}; migrate it to .oh-my-team/`);
          }
        }
        for (const session of state.sessions) {
          const directory = join(root, ".oh-my-team", "worktrees", session.role);
          if (resolve(session.directory) !== root) {
            if (!existsSync(directory)) {
              issues.push(`${session.role}: worktree missing: ${directory}`);
            } else {
              try {
                if (!(await isClean(directory))) {
                  issues.push(`${session.role}: worktree dirty: ${directory}`);
                }
                const branch = await currentBranch(directory);
                if (branch !== session.branch) {
                  issues.push(`${session.role}: branch ${branch} != ${session.branch}`);
                }
              } catch (error) {
                issues.push(`${session.role}: worktree check failed: ${String(error)}`);
              }
            }
          }
          if (!session.agent) {
            issues.push(`${session.role}: no agent`);
          } else {
            try {
              const agent = (await ctx.agent.get({ agentID: session.agent })).data;
              if (agent.mode !== "primary" && agent.mode !== "all") {
                issues.push(`${session.role}: agent ${session.agent} mode=${agent.mode}`);
              }
              if (
                agent.description?.startsWith(MANAGED_AGENT_PREFIX) &&
                !existsSync(rolePromptFile(root, session.role))
              ) {
                issues.push(
                  `${session.role}: prompt missing: ${rolePromptFile(root, session.role)}`,
                );
              }
            } catch (error) {
              issues.push(`${session.role}: agent ${session.agent} check failed: ${String(error)}`);
            }
          }
          if (!session.sessionID) {
            issues.push(`${session.role}: no sessionID`);
            continue;
          }
          try {
            const info = await ctx.session.get({ sessionID: session.sessionID });
            if (info.projectID !== projectID(ctx)) {
              issues.push(
                `${session.role}: session project ${info.projectID} != ${projectID(ctx)}`,
              );
            }
            assertProjectLocal(root, info.location.directory);
            const tool = liveTool(session.sessionID);
            if (tool && Date.now() - tool.startedAt > 5 * 60_000) {
              issues.push(
                `${session.role}: tool ${tool.name} running ${formatAge(Date.now() - tool.startedAt)}`,
              );
            }
            const assistant = readAssistantSnapshot(session.sessionID);
            if (
              !tool &&
              assistant?.finish === "stop" &&
              info.time.idle === undefined &&
              !info.outcome
            ) {
              issues.push(
                `${session.role}: final message completed but session has no idle/outcome`,
              );
            }
          } catch (error) {
            issues.push(`${session.role}: session check failed: ${String(error)}`);
          }
        }
        return {
          content:
            issues.length === 0
              ? `doctor: ok\nproject=${projectID(ctx)}\nstate=${root}/.oh-my-team/state.json`
              : `doctor: ${issues.length} issue(s)\n- ${issues.join("\n- ")}`,
        };
      },
    });
  });
}
