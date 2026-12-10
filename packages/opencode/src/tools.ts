import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  assertProjectLocal,
  createProjectWorktree,
  findSession,
  markSession,
  nowIso,
  readTeamState,
  renderSessionState,
  sessionStateFile,
  worktreePath,
  type RolePermission,
  type TeamSession,
  type TeamState,
  type TeamStatus,
} from "@oh-my-team/core";
import { agentFile, ensureRoleAgent, MANAGED_AGENT_PREFIX } from "./agents.js";
import {
  loadOrCreateState,
  saveAndPublish,
  STATE_KEY,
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

const spawnSchema = {
  type: "object",
  properties: {
    base: { type: "string" },
    sessions: {
      type: "array",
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
          prompt: { type: "string" },
          files: { type: "array", items: fileSchema },
        },
        required: ["role", "title", "branch", "prompt"],
        additionalProperties: false,
      },
    },
  },
  required: ["base", "sessions"],
  additionalProperties: false,
} as const;

const sendSchema = {
  type: "object",
  properties: {
    role: { type: "string" },
    text: { type: "string" },
    task: { type: "string" },
    files: { type: "array", items: fileSchema },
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
    current: { type: "string" },
    blocker: { type: "string" },
  },
  required: ["role", "status"],
  additionalProperties: false,
} as const;

const statusSchema = {
  type: "object",
  properties: {
    role: { type: "string" },
  },
  additionalProperties: false,
} as const;

const emptySchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

function projectRoot(ctx: Ctx): string {
  return resolve(ctx.location.project.canonical);
}

function projectID(ctx: Ctx): string {
  return ctx.location.project.id;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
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

async function sync(
  ctx: Ctx,
  state: TeamState,
  root: string,
  callerSessionID: string,
): Promise<string> {
  const saved = await saveAndPublish(ctx, root, state, [callerSessionID]);
  return renderSessionState(saved);
}

export async function registerTools(ctx: Ctx): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "team",
      description: "oh-my-team project-local team orchestration",
    });

    editor.add({
      name: "plan",
      description:
        "Validate an oh-my-team plan before spawning sessions. Checks goal, acceptance, workstreams, boundaries and duplicate roles.",
      input: { type: "object", additionalProperties: true } as const,
      options: { codemode: true },
      execute: async (input) => {
        const { validatePlan } = await import("@oh-my-team/core");
        const errors = validatePlan(input);
        return {
          content:
            errors.length === 0
              ? "plan: ok"
              : `plan: ${errors.length} error(s)\n- ${errors.join("\n- ")}`,
        };
      },
    });

    editor.add({
      name: "spawn",
      description:
        "Create or reuse project-local worktrees and top-level sessions, send prompts, and publish SESSION_STATE.md.",
      input: spawnSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = projectRoot(ctx);
        const value = input as {
          base: string;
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
          }>;
        };
        if (!value.base || !Array.isArray(value.sessions) || value.sessions.length === 0) {
          throw new Error("base and at least one session are required");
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
        const warnings: string[] = [];

        for (const spec of value.sessions) {
          if (!spec.role || !spec.title || !spec.branch || !spec.prompt) {
            throw new Error("each session needs role, title, branch and prompt");
          }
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

          const existing = findSession(state, spec.role);
          const directory = worktreePath(root, spec.role);
          if (!existsSync(directory)) {
            await createProjectWorktree({
              projectRoot: root,
              base: value.base,
              branch: spec.branch,
              role: spec.role,
            });
          }

          let sessionID = existing?.sessionID;
          if (sessionID) {
            try {
              const info = await ensureProjectSession(ctx, sessionID, root);
              await ctx.session.move({ sessionID, directory });
              await ctx.session.update({ sessionID, title: spec.title });
              if (info.agent !== ensured.agentID) {
                await ctx.session.switchAgent({ sessionID, agent: ensured.agentID });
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
            current: spec.task ?? spec.prompt.split("\n")[0]?.slice(0, 120) ?? "",
            blocker: "",
            updatedAt: nowIso(),
          };
          const index = state.sessions.findIndex((item) => item.role === spec.role);
          if (index === -1) state.sessions.push(entry);
          else state.sessions[index] = { ...state.sessions[index], ...entry };
          lines.push(`${spec.role} -> ${sessionID} (agent=${ensured.agentID})`);
          prepared.push({
            role: spec.role,
            sessionID,
            agentID: ensured.agentID,
            prompt: spec.prompt,
            files: files(spec.files),
            task: entry.current,
          });
        }

        // Publish before prompting so every worker sees the state on its first call.
        await sync(ctx, state, root, context.sessionID);

        const errors: string[] = [];
        for (const item of prepared) {
          try {
            const info = await ctx.session.get({ sessionID: item.sessionID });
            const busy =
              info.time.busy !== undefined &&
              (info.time.idle === undefined || info.time.idle < info.time.busy);
            const entry = findSession(state, item.role);
            if (entry) {
              entry.promptedAt = nowIso();
              entry.status = "running";
              entry.current = item.task;
              entry.blocker = "";
              entry.updatedAt = nowIso();
            }
            await ctx.session.prompt({
              sessionID: item.sessionID,
              text: item.prompt,
              delivery: busy ? "queue" : "steer",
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
            const entry = findSession(state, item.role);
            if (entry) {
              entry.status = "blocked";
              entry.blocker = String(error);
              entry.updatedAt = nowIso();
            }
            errors.push(`${item.role}: ${String(error)}`);
          }
        }

        const markdown = await sync(ctx, state, root, context.sessionID);
        const warningText = warnings.length > 0 ? `\nwarnings:\n${warnings.join("\n")}` : "";
        const errorText = errors.length > 0 ? `\nerrors:\n${errors.join("\n")}` : "";
        return {
          content: `spawned:\n${lines.join("\n")}${warningText}${errorText}\n\n${markdown}`,
          metadata: { sessions: lines, errors, warnings },
        };
      },
    });

    editor.add({
      name: "status",
      description:
        "Read project team state and live session status, then inject the current state into this session.",
      input: statusSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const role = text((input as { role?: unknown }).role);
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
            const info = await ctx.session.get({ sessionID: session.sessionID });
            const busy = info.time.busy;
            const idle = info.time.idle;
            const running = busy !== undefined && (idle === undefined || idle < busy);
            const final = !running && Boolean(info.outcome);
            lines.push(
              `${session.role}: agent=${session.agent ?? "-"} state=${session.status} running=${running} final=${final} outcome=${info.outcome ?? "-"}`,
            );
          } catch (error) {
            lines.push(`${session.role}: session error: ${String(error)}`);
          }
        }
        const markdown = renderSessionState(state);
        await ctx.session.instructions.entry.put({
          sessionID: context.sessionID,
          key: STATE_KEY,
          value: markdown,
        });
        return { content: `${lines.join("\n")}\n\n${markdown}` };
      },
    });

    editor.add({
      name: "send",
      description: "Send a follow-up task to one existing role and mark it running.",
      input: sendSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = projectRoot(ctx);
        const value = input as {
          role: string;
          text: string;
          task?: string;
          files?: unknown;
        };
        const state = await readTeamState(root);
        const session = findSession(state, value.role);
        if (!session?.sessionID) throw new Error(`role ${value.role} has no session`);
        const info = await ensureProjectSession(ctx, session.sessionID, root);
        const busy =
          info.time.busy !== undefined &&
          (info.time.idle === undefined || info.time.idle < info.time.busy);
        session.promptedAt = nowIso();
        await ctx.session.prompt({
          sessionID: session.sessionID,
          text: value.text,
          delivery: busy ? "queue" : "steer",
          ...(files(value.files).length > 0 ? { files: files(value.files) } : {}),
          metadata: {
            "oh-my-team": {
              role: value.role,
              agent: session.agent ?? null,
              projectRoot: root,
            },
          },
        });
        await markSession(root, state, value.role, {
          status: "running",
          current: value.task ?? value.text.split("\n")[0]?.slice(0, 120) ?? "",
          blocker: "",
        });
        const markdown = await sync(ctx, state, root, context.sessionID);
        return { content: `sent: ${value.role}\n\n${markdown}` };
      },
    });

    editor.add({
      name: "mark",
      description: "Update one role's status, current task, and blocker.",
      input: markSchema,
      options: { codemode: true },
      execute: async (input, context) => {
        const root = projectRoot(ctx);
        const value = input as {
          role: string;
          status: TeamStatus;
          current?: string;
          blocker?: string;
        };
        const state = await readTeamState(root);
        await markSession(root, state, value.role, {
          status: value.status,
          ...(value.current !== undefined ? { current: value.current } : {}),
          ...(value.blocker !== undefined
            ? { blocker: value.blocker }
            : value.status === "blocked"
              ? {}
              : { blocker: "" }),
        });
        const markdown = await sync(ctx, state, root, context.sessionID);
        return { content: `marked: ${value.role} -> ${value.status}\n\n${markdown}` };
      },
    });

    editor.add({
      name: "publish",
      description: "Write .oh-my-team/SESSION_STATE.md and inject it into this session.",
      input: emptySchema,
      options: { codemode: true },
      execute: async (_input, context) => {
        const root = projectRoot(ctx);
        const state = await readTeamState(root);
        const markdown = await sync(ctx, state, root, context.sessionID);
        return { content: `published: ${sessionStateFile(root)}\n\n${markdown}` };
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
        for (const session of state.sessions) {
          const directory = join(root, ".oh-my-team", "worktrees", session.role);
          if (!existsSync(directory)) {
            issues.push(`${session.role}: worktree missing: ${directory}`);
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
                !existsSync(agentFile(root, session.agent))
              ) {
                issues.push(`${session.role}: agent file missing: ${agentFile(root, session.agent)}`);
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
