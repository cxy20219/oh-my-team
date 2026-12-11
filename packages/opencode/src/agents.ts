import {
  getRoleTemplate,
  renderRoleInstructions,
  type RolePermission,
  type RoleSpec,
  type TeamState,
} from "@oh-my-team/core";
import type { Ctx } from "./state-sync.js";
import { ensureAgentWorkspace } from "./memory-store.js";
import { ensureProjectInfo, projectRoleAgent, upsertProjectRole } from "./project-store.js";
import { log } from "./logger.js";
import { readRolePrompt, rolePromptFile } from "./prompts.js";

export const MANAGED_AGENT_PREFIX = "[oh-my-team]";
export const CHIEF_DESCRIPTION =
  "Chief 团队总管（仅当前项目）：制定阶段计划，创建并指挥顶层会话，负责分工、跟进、解阻、验收和汇报";
export const CHIEF_COLOR = "#3b82f6";

type AgentData = Awaited<ReturnType<Ctx["agent"]["get"]>>["data"];

function agentPermissions(build: AgentData | undefined): RolePermission[] {
  return build
    ? build.permissions.map((permission) => ({
        action: permission.action,
        resource: permission.resource,
        effect: permission.effect,
      }))
    : [{ action: "*", resource: "*", effect: "allow" }];
}

export function chiefAgentPermissions(build: AgentData | undefined): RolePermission[] {
  return [
    ...agentPermissions(build),
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "skill", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
    { action: "shell", resource: "opencode session delete *", effect: "ask" },
    { action: "shell", resource: "opencode api delete /api/session/*", effect: "ask" },
    { action: "shell", resource: "git push *", effect: "ask" },
  ];
}

export interface RegisteredRole {
  role: string;
  title: string;
  instructions: string;
  managed: boolean;
  file: string;
}

export interface EnsureRoleInput {
  role: string;
  title?: string;
  agent?: string;
  instructions?: string;
  hidden?: boolean;
  color?: string;
  model?: RoleSpec["model"];
  permissions?: RolePermission[];
}

export interface EnsureRoleResult {
  agentID: string;
  role: string;
  title: string;
  file: string;
  managed: boolean;
  created: boolean;
  warning?: string;
}

const registry = new Map<string, RegisteredRole>();

const TEAM_PERMISSIONS: RolePermission[] = [
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "shell", resource: "opencode session delete *", effect: "ask" },
  { action: "shell", resource: "opencode api delete /api/session/*", effect: "ask" },
  { action: "shell", resource: "git push *", effect: "ask" },
];

export function roleForAgent(agentID: string | undefined): RegisteredRole | undefined {
  if (!agentID) return undefined;
  return registry.get(agentID);
}

export function clearRoleRegistry(): void {
  registry.clear();
}

export function registerRolesFromState(state: TeamState): void {
  for (const session of state.sessions) {
    if (!session.agent) continue;
    if (session.agentManaged === false) continue;
    if (registry.has(session.agent)) continue;
    registry.set(session.agent, {
      role: session.role,
      title: session.title,
      instructions:
        readRolePrompt(state.projectRoot, session.role) ??
        renderRoleInstructions(session.role),
      managed: true,
      file: rolePromptFile(state.projectRoot, session.role),
    });
  }
}

export async function registerRoleHook(ctx: Ctx): Promise<void> {
  await ctx.session.hook("context", (event) => {
    const registered = registry.get(event.agent);
    if (!registered) return;
    event.system.push({ type: "text", text: registered.instructions });
  });
}

/** Remove the plugin-managed Chief from a location that is not initialized. */
export async function removeChiefAgent(ctx: Ctx): Promise<void> {
  await ctx.agent.transform((editor) => {
    const chief = editor.get("chief");
    if (chief && String(chief.description).startsWith("Chief 团队总管")) {
      editor.remove("chief");
    }
  });
}

export function managedAgentDescription(description: string): string {
  return `${MANAGED_AGENT_PREFIX} ${description}`.trim();
}

function rolePermissions(
  build: AgentData | undefined,
  extra: RolePermission[] = [],
): RolePermission[] {
  const base: RolePermission[] = build
    ? build.permissions.map((permission) => ({
        action: permission.action,
        resource: permission.resource,
        effect: permission.effect,
      }))
    : [{ action: "*", resource: "*", effect: "allow" }];
  return [...base, ...TEAM_PERMISSIONS, ...extra];
}

async function getBuild(ctx: Ctx): Promise<AgentData | undefined> {
  try {
    return (await ctx.agent.get({ agentID: "build" })).data;
  } catch {
    return undefined;
  }
}

export async function getBuildAgent(ctx: Ctx): Promise<AgentData | undefined> {
  return getBuild(ctx);
}

async function getAgent(ctx: Ctx, agentID: string): Promise<AgentData | undefined> {
  try {
    return (await ctx.agent.get({ agentID })).data;
  } catch {
    return undefined;
  }
}

export async function ensureRoleAgent(
  ctx: Ctx,
  projectRoot: string,
  input: EnsureRoleInput,
): Promise<EnsureRoleResult> {
  const template = getRoleTemplate(input.role);
  const title = input.title?.trim() || template?.title || input.role;
  const color = input.color ?? template?.color;
  const description = managedAgentDescription(
    template?.description ?? `团队角色：${title}`,
  );
  const project = await ensureProjectInfo(projectRoot);
  const explicitAgent = input.agent?.trim();
  const agentID = explicitAgent || projectRoleAgent(project, projectRoot, input.role);
  const file = rolePromptFile(projectRoot, input.role);
  const build = await getBuild(ctx);
  const permissions = rolePermissions(build, input.permissions);

  const existing = await getAgent(ctx, agentID);
  const existingManaged = existing?.description?.startsWith(MANAGED_AGENT_PREFIX) ?? false;
  const customAgent = existing !== undefined && !existingManaged;

  if (customAgent) {
    await upsertProjectRole(projectRoot, input.role, title, agentID);
    log(projectRoot, "WARN", "agent left unchanged", {
      role: input.role,
      agentID,
      file,
    });
    return {
      agentID,
      role: input.role,
      title,
      file,
      managed: false,
      created: false,
      warning: `agent ${agentID} exists outside ${MANAGED_AGENT_PREFIX}; leaving it unchanged`,
    };
  }

  await ensureAgentWorkspace(projectRoot, input.role, input.instructions);
  const instructions =
    readRolePrompt(projectRoot, input.role) ??
    renderRoleInstructions(input.role, input.instructions);
  const desiredModel = input.model ?? build?.model;
  const modelMatches =
    !desiredModel ||
    (existing?.model !== undefined &&
      existing.model.providerID === desiredModel.providerID &&
      existing.model.id === desiredModel.id &&
      (existing.model.variant ?? "") === (desiredModel.variant ?? ""));
  const unchanged =
    existing !== undefined &&
    String(existing.name) === title &&
    existing.description === description &&
    existing.mode === "primary" &&
    existing.hidden === (input.hidden ?? false) &&
    (!color || existing.color === color) &&
    modelMatches;

  if (!unchanged) {
    await ctx.agent.transform((editor) => {
      editor.update(agentID, (agent) => {
        agent.name = title as typeof agent.name;
        agent.description = description;
        agent.mode = "primary";
        agent.hidden = input.hidden ?? false;
        if (color) agent.color = color;
        if (input.model) agent.model = input.model as typeof agent.model;
        else if (build?.model) agent.model = build.model as typeof agent.model;
        if (build?.system) agent.system = build.system;
        agent.permissions = permissions as typeof agent.permissions;
        if (build?.request) agent.request = build.request;
        if (build?.steps !== undefined) agent.steps = build.steps;
      });
    });
  }

  registry.set(agentID, {
    role: input.role,
    title,
    instructions,
    managed: true,
    file,
  });

  await upsertProjectRole(projectRoot, input.role, title, agentID);

  return {
    agentID,
    role: input.role,
    title,
    file,
    managed: true,
    created: existing === undefined,
  };
}

export function listRegisteredRoles(): RegisteredRole[] {
  return [...registry.values()];
}
