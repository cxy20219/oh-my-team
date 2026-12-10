import { Plugin } from "@opencode/plugin";
import {
  findSession,
  nowIso,
  publishSessionState,
  readTeamState,
  renderSessionState,
} from "@oh-my-team/core";
import { CHIEF_SYSTEM } from "./chief-prompt.js";
import { registerTools } from "./tools.js";
import {
  ensureRoleAgent,
  getBuildAgent,
  registerRoleHook,
  registerRolesFromState,
} from "./agents.js";
import { STATE_KEY, type Ctx } from "./state-sync.js";
import { updateTeamState } from "./state-queue.js";
import { registerMemoryHooks } from "./memory-hooks.js";
import { registerMemoryTools } from "./memory-tools.js";

function projectRoot(ctx: Ctx): string {
  return ctx.location.project.canonical;
}

function option(ctx: Ctx, key: string, fallback: string): string {
  const value = ctx.options[key];
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

async function registerChief(ctx: Ctx, agentID: string): Promise<void> {
  const build = await getBuildAgent(ctx);
  await ctx.agent.transform((editor) => {
    editor.update(agentID, (agent) => {
      agent.name = "Chief" as typeof agent.name;
      agent.description =
        "Chief 团队总管（仅当前项目）：制定阶段计划，创建并指挥顶层会话，负责分工、跟进、解阻、验收和汇报";
      agent.mode = "primary";
      agent.system = CHIEF_SYSTEM;
      agent.hidden = false;
      agent.color = "#3b82f6";
      agent.permissions = [
        ...(build?.permissions ?? []),
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "skill", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "allow" },
        { action: "shell", resource: "opencode session delete *", effect: "ask" },
        { action: "shell", resource: "opencode api delete /api/session/*", effect: "ask" },
        { action: "shell", resource: "git push *", effect: "ask" },
      ];
      if (build?.request) agent.request = build.request;
      if (build?.model) agent.model = build.model as typeof agent.model;
      if (build?.steps !== undefined) agent.steps = build.steps;
    });
  });
}

type EventLike = {
  type: string;
  data?: { sessionID?: string };
};

async function handleEvent(
  ctx: Ctx,
  root: string,
  event: EventLike,
): Promise<void> {
  const sessionID = event.data?.sessionID;
  if (!sessionID) return;
  const saved = await updateTeamState(root, (state) => {
    const session = state.sessions.find((item) => item.sessionID === sessionID);
    if (!session) return false;
    if (!session.promptedAt) return false;
    if (session.status === "done") return false;

    switch (event.type) {
      case "session.execution.started":
        session.status = "running";
        session.blocker = "";
        break;
      case "session.execution.succeeded":
        session.status = "review";
        session.blocker = "";
        break;
      case "session.execution.failed":
        session.status = "blocked";
        session.blocker = "execution failed";
        break;
      case "session.execution.interrupted":
        session.status = "blocked";
        session.blocker = "execution interrupted";
        break;
      case "session.idle":
        if (session.status === "running") session.status = "review";
        break;
      case "permission.asked":
        session.status = "blocked";
        session.blocker = "permission pending";
        break;
      case "form.created":
        session.status = "blocked";
        session.blocker = "form pending";
        break;
      default:
        return false;
    }
    session.updatedAt = nowIso();
    return true;
  });
  if (!saved) return;
  await publishSessionState(root, saved);
  await ctx.session.instructions.entry.put({
    sessionID,
    key: STATE_KEY,
    value: renderSessionState(saved),
  });
}

async function watchEvents(ctx: Ctx, root: string, controller: AbortController): Promise<void> {
  let queue: Promise<void> = Promise.resolve();
  const events = ctx.event.subscribe({
    types: [
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.idle",
      "permission.asked",
      "form.created",
    ],
    signal: controller.signal,
  });
  for await (const event of events) {
    const typed = event as EventLike;
    queue = queue
      .then(async () => {
        await handleEvent(ctx, root, typed);
      })
      .catch((error) => {
        console.error("[oh-my-team] event sync failed", error);
      });
  }
}

async function bestEffort(label: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(`[oh-my-team] ${label} failed`, error);
  }
}

export default Plugin.define({
  id: "oh-my-team",
  async setup(ctx) {
    const root = projectRoot(ctx);
    const agentID = option(ctx, "agentID", "chief");

    // One broken registration must not fail plugin activation: a failed setup
    // makes every request in the location return "plugins did not finish
    // activating", which the client shows as repeated request failures.
    await bestEffort("chief registration", () => registerChief(ctx, agentID));
    await bestEffort("tool registration", () => registerTools(ctx));
    await bestEffort("memory tool registration", () => registerMemoryTools(ctx, agentID));
    await bestEffort("memory hook registration", () => registerMemoryHooks(ctx, agentID));

    let state;
    try {
      state = await readTeamState(root);
      registerRolesFromState(state);
    } catch {
      // No team state yet.
    }
    for (const session of state?.sessions ?? []) {
      if (!session.role || session.role === "chief") continue;
      await bestEffort(`role agent ${session.role}`, async () => {
        await ensureRoleAgent(ctx, root, {
          role: session.role,
          title: session.title,
          ...(session.agent ? { agent: session.agent } : {}),
        });
      });
    }
    await bestEffort("role hook registration", () => registerRoleHook(ctx));

    const controller = new AbortController();
    void watchEvents(ctx, root, controller).catch((error) => {
      console.error("[oh-my-team] event watcher failed", error);
    });
    return () => controller.abort();
  },
});
