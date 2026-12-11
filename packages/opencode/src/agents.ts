import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  assertProjectLocal,
  ensureGitExclude,
  getRoleTemplate,
  renderAgentMarkdown,
  renderRoleInstructions,
  type RolePermission,
  type RoleSpec,
  type TeamState,
} from "@oh-my-team/core";
import type { Ctx } from "./state-sync.js";
import { ensureAgentWorkspace } from "./memory-store.js";
import { ensureProjectInfo, projectRoleAgent, upsertProjectRole } from "./project-store.js";
import { log } from "./logger.js";
import { readRolePrompt } from "./prompts.js";
import { CHIEF_SYSTEM } from "./chief-prompt.js";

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
      file: join(state.projectRoot, ".opencode", "agents", `${session.agent}.md`),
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

export function agentFile(projectRoot: string, agentID: string): string {
  return join(projectRoot, ".opencode", "agents", `${agentID}.md`);
}

export async function ensureChiefAgentFile(ctx: Ctx, projectRoot: string): Promise<string> {
  const file = agentFile(projectRoot, "chief");
  if (existsSync(file)) return file;
  await ensureAgentWorkspace(projectRoot, "chief");
  const build = await getBuild(ctx);
  const markdown = renderAgentMarkdown({
    description: CHIEF_DESCRIPTION,
    mode: "primary",
    hidden: false,
    color: CHIEF_COLOR,
    permissions: chiefAgentPermissions(build),
    system: readRolePrompt(projectRoot, "chief") ?? CHIEF_SYSTEM,
  });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, markdown, "utf8");
  try {
    await ensureGitExclude(projectRoot, [
      ".oh-my-team/",
      ".opencode/agents/chief.md",
      ".opencode/agents/team-*.md",
    ]);
  } catch {
    // A project without a git repository still gets the agent file.
  }
  log(projectRoot, "INFO", "chief agent file written", { file });
  return file;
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

function fileIsManaged(file: string): boolean {
  if (!existsSync(file)) return false;
  try {
    return readFileSync(file, "utf8").includes(MANAGED_AGENT_PREFIX);
  } catch {
    return false;
  }
}

/**
 * Compare generated agent files without depending on permission rule order.
 * OpenCode can merge the same rules in a different order for different
 * locations; treating that as a change causes repeated writes and watcher
 * churn on every activation.
 */
export function normalizeAgentMarkdown(markdown: string): string {
  const start = markdown.indexOf("---\n");
  if (start !== 0) return markdown;
  const end = markdown.indexOf("\n---", 4);
  if (end === -1) return markdown;

  const head = markdown.slice(4, end).split("\n");
  const body = markdown.slice(end + 4);
  const lines: string[] = [];
  const blocks: string[][] = [];
  let hasPermissions = false;

  for (let index = 0; index < head.length; index += 1) {
    const line = head[index]!;
    if (line === "permissions:") {
      hasPermissions = true;
      continue;
    }
    if (line.startsWith("  - ")) {
      const block = [line];
      while (index + 1 < head.length && head[index + 1]!.startsWith("    ")) {
        block.push(head[index + 1]!);
        index += 1;
      }
      blocks.push(block);
      continue;
    }
    lines.push(line);
  }

  if (hasPermissions) {
    if (blocks.length === 0) {
      lines.push("permissions: []");
    } else {
      lines.push("permissions:");
      blocks
        .sort((left, right) => left.join("\n").localeCompare(right.join("\n")))
        .forEach((block) => lines.push(...block));
    }
  }

  return `---\n${lines.join("\n")}\n---${body}`;
}

async function writeAgentFile(input: {
  projectRoot: string;
  location?: string;
  agentID: string;
  description: string;
  hidden: boolean;
  color?: string;
  model?: RoleSpec["model"];
  permissions: RolePermission[];
  system?: string;
}): Promise<{ file: string; created: boolean; changed: boolean }> {
  const file = agentFile(input.projectRoot, input.agentID);
  const markdown = renderAgentMarkdown({
    description: input.description,
    mode: "primary",
    hidden: input.hidden,
    ...(input.color ? { color: input.color } : {}),
    ...(input.model ? { model: input.model } : {}),
    permissions: input.permissions,
    ...(input.system ? { system: input.system } : {}),
  });
  const roots = [input.projectRoot];
  if (input.location && resolve(input.location) !== resolve(input.projectRoot)) {
    try {
      assertProjectLocal(input.projectRoot, input.location);
      roots.push(input.location);
    } catch {
      // The plugin may be running from a global location outside the project.
    }
  }
  let created = false;
  let changed = false;
  for (const root of roots) {
    const target = agentFile(root, input.agentID);
    const exists = existsSync(target);
    if (exists) {
      const current = readFileSync(target, "utf8");
      if (!current.includes(MANAGED_AGENT_PREFIX)) continue;
      if (
        current === markdown ||
        normalizeAgentMarkdown(current) === normalizeAgentMarkdown(markdown)
      ) {
        continue;
      }
    } else {
      created = true;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, markdown, "utf8");
    changed = true;
  }
  try {
    await ensureGitExclude(input.projectRoot, [
      ".oh-my-team/",
      ".opencode/agents/team-*.md",
    ]);
  } catch {
    // A project without a git repository still gets the agent file.
  }
  return { file, created, changed };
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
  const file = agentFile(projectRoot, agentID);
  const build = await getBuild(ctx);
  const permissions = rolePermissions(build, input.permissions);

  const existing = await getAgent(ctx, agentID);
  const existingManaged = existing?.description?.startsWith(MANAGED_AGENT_PREFIX) ?? false;
  const fileManaged = fileIsManaged(file);
  const customFile = existsSync(file) && !fileManaged;
  const customAgent = existing !== undefined && !existingManaged;

  if (customFile || customAgent) {
    await upsertProjectRole(projectRoot, input.role, title, agentID);
    log(projectRoot, "WARN", "agent left unchanged", {
      role: input.role,
      agentID,
      file,
      customFile,
      customAgent,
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

  // During location activation the build agent may not be readable yet. Keep
  // the existing managed file instead of rewriting it with fallback
  // permissions and triggering another watcher cycle.
  if (!build && fileManaged) {
    await ensureAgentWorkspace(projectRoot, input.role, input.instructions);
    const instructions =
      readRolePrompt(projectRoot, input.role) ??
      renderRoleInstructions(input.role, input.instructions);
    registry.set(agentID, {
      role: input.role,
      title,
      instructions,
      managed: true,
      file,
    });
    await upsertProjectRole(projectRoot, input.role, title, agentID);
    log(projectRoot, "WARN", "agent kept while build is unavailable", {
      role: input.role,
      agentID,
      file,
    });
    return {
      agentID,
      role: input.role,
      title,
      file,
      managed: true,
      created: false,
      warning: "build agent unavailable; kept existing managed agent file",
    };
  }

  await ensureAgentWorkspace(projectRoot, input.role, input.instructions);
  const written = fileManaged
    ? { file, created: false, changed: false }
    : await writeAgentFile({
        projectRoot,
        location: ctx.location?.directory,
        agentID,
        description,
        hidden: input.hidden ?? false,
        ...(color ? { color } : {}),
        ...(input.model ? { model: input.model } : {}),
        permissions,
        ...(build?.system ? { system: build.system } : {}),
      });
  if (written.created || written.changed) {
    log(projectRoot, "INFO", "agent file written", {
      role: input.role,
      agentID,
      file: written.file,
      created: written.created,
      changed: written.changed,
    });
  }

  const desiredModel = input.model ?? build?.model;
  const modelMatches =
    !desiredModel ||
    (existing?.model !== undefined &&
      existing.model.providerID === desiredModel.providerID &&
      existing.model.id === desiredModel.id &&
      (existing.model.variant ?? "") === (desiredModel.variant ?? ""));
  const unchanged =
    !written.created &&
    !written.changed &&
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
    instructions:
      readRolePrompt(projectRoot, input.role) ??
      renderRoleInstructions(input.role, input.instructions),
    managed: true,
    file: written.file,
  });

  await upsertProjectRole(projectRoot, input.role, title, agentID);

  return {
    agentID,
    role: input.role,
    title,
    file: written.file,
    managed: true,
    created: written.created,
  };
}

export function listRegisteredRoles(): RegisteredRole[] {
  return [...registry.values()];
}
