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
import { readRolePrompt, rolePromptFile, assembleRoleSystem } from "./prompts.js";

export const MANAGED_AGENT_PREFIX = "[oh-my-team]";
export const CHIEF_DESCRIPTION =
  "Chief 团队总管（仅当前项目）：制定阶段计划，创建并指挥顶层会话，负责分工、跟进、解阻、验收和汇报";
export const CHIEF_COLOR = "#3b82f6";

type AgentData = Awaited<ReturnType<Ctx["agent"]["get"]>>["data"];

const BASE_AGENT_PERMISSIONS: RolePermission[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  { action: "question", resource: "*", effect: "allow" },
  // Every team agent may request a machine-local secret through the native
  // masked prompt. The wildcard above already allows it; keep this explicit
  // so tightening the wildcard does not silently remove the secret path.
  { action: "request_secret", resource: "*", effect: "allow" },
  { action: "secret_list", resource: "*", effect: "allow" },
  { action: "browser", resource: "*", effect: "deny" },
  { action: "skill", resource: "browser", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "shell", resource: "opencode session delete *", effect: "ask" },
  { action: "shell", resource: "opencode api delete /api/session/*", effect: "ask" },
  { action: "shell", resource: "git push *", effect: "ask" },
];

/** Reserved rules stay last so a team_spawn `permissions` extra cannot override them. */
const RESERVED_DENY_PERMISSIONS: RolePermission[] = [
  { action: "browser", resource: "*", effect: "deny" },
  { action: "skill", resource: "browser", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
];

const RESERVED_AGENT_IDS = new Set(["build", "plan", "general", "explore"]);

export function chiefAgentPermissions(): RolePermission[] {
  return [...BASE_AGENT_PERMISSIONS];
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
  /** Batch callers persist the role once after registering all agents. */
  updateProjectRole?: boolean;
}

function projectRoleNeedsUpdate(
  project: Awaited<ReturnType<typeof ensureProjectInfo>>,
  role: string,
  title: string,
  agentID: string,
): boolean {
  const current = project.roles[role];
  return !current || current.title !== title || current.agent !== agentID;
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

export function managedAgentDescription(description: string): string {
  return `${MANAGED_AGENT_PREFIX} ${description}`.trim();
}

function rolePermissions(extra: RolePermission[] = []): RolePermission[] {
  return [...BASE_AGENT_PERMISSIONS, ...extra, ...RESERVED_DENY_PERMISSIONS];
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
  if (explicitAgent && RESERVED_AGENT_IDS.has(explicitAgent.toLowerCase())) {
    throw new Error(
      `agent ${explicitAgent} is reserved; use a project-owned team agent instead`,
    );
  }
  const agentID = explicitAgent || projectRoleAgent(project, projectRoot, input.role);
  const file = rolePromptFile(projectRoot, input.role);
  const permissions = rolePermissions(input.permissions);

  const existing = await getAgent(ctx, agentID);
  const existingManaged = existing?.description?.startsWith(MANAGED_AGENT_PREFIX) ?? false;
  const customAgent = existing !== undefined && !existingManaged;

  const needsProjectUpdate = projectRoleNeedsUpdate(project, input.role, title, agentID);

  if (customAgent) {
    if (input.updateProjectRole !== false && needsProjectUpdate) {
      await upsertProjectRole(projectRoot, input.role, title, agentID);
    }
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
  const system = assembleRoleSystem(projectRoot, input.role);
  const desiredModel = input.model;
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
    existing.system === system &&
    JSON.stringify(existing.permissions) === JSON.stringify(permissions) &&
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
        agent.system = system;
        agent.permissions = permissions as typeof agent.permissions;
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

  if (input.updateProjectRole !== false && needsProjectUpdate) {
    await upsertProjectRole(projectRoot, input.role, title, agentID);
  }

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
