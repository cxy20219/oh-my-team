import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import {
  assertProjectLocal,
  getRoleTemplate,
  nowIso,
  readTeamState,
  stateFile,
  writeTeamState,
  type TeamSession,
  type TeamState,
} from "@oh-my-team/core";
import {
  ensureDeviceID,
  ensureProjectInfo,
  projectFile,
  projectRoleAgent,
  upsertProjectRoles,
  type ProjectInfo,
  type ProjectRoleUpdate,
} from "./project-store.js";
import { loadOrCreateState, type Ctx } from "./state-sync.js";
import { ensureRoleAgent } from "./agents.js";
import { log } from "./logger.js";
import { updateTeamState } from "./state-queue.js";

const BOOTSTRAP_EXCLUDED = new Set(["build", "plan", "general"]);
const locks = new Map<string, Promise<void>>();
const bootstrapped = new Map<string, string>();
const MAX_BOOTSTRAP_CACHE = 100;

/** Clear the role-session bootstrap cache after team-init or reload. */
export function invalidateRoleSessionCache(root?: string): void {
  if (root === undefined) {
    bootstrapped.clear();
    return;
  }
  bootstrapped.delete(resolve(root));
}

async function bootstrapSignature(root: string): Promise<string> {
  let projectStamp = "missing";
  try {
    const info = await stat(projectFile(root));
    projectStamp = `${info.mtimeMs}:${info.size}`;
  } catch {
    // A missing project file invalidates any cached bootstrap.
  }
  let bindings = "";
  try {
    const state = await readTeamState(root);
    bindings = state.sessions
      .map((session) => `${session.role}:${session.sessionID ?? ""}:${session.agent ?? ""}`)
      .sort()
      .join("|");
  } catch {
    bindings = "no-state";
  }
  return `${projectStamp}:${bindings}`;
}

export interface EnsureRoleSessionsOptions {
  /** Agent of the session that triggered bootstrap. */
  agent?: string;
  /** Alias for callers that name the current session agent separately. */
  sessionAgent?: string;
  /** Alias for callers that pass the current role in this field. */
  role?: string;
  /** Configured Chief agent id, when it is not the default `chief`. */
  chiefAgentID?: string;
  /** Chief session that triggered bootstrap, used to inherit its model. */
  sessionID?: string;
}

type SessionInfo = Awaited<ReturnType<Ctx["session"]["get"]>>;

function configuredChief(ctx: Ctx): string {
  const value = ctx.options?.agentID;
  return typeof value === "string" && value.length > 0 ? value : "chief";
}

function isChiefAgent(agent: string, chiefAgentID: string): boolean {
  if (BOOTSTRAP_EXCLUDED.has(agent)) return false;
  return (
    agent === chiefAgentID ||
    agent === "chief" ||
    /(^|[-_.])chief($|[-_.])/i.test(agent)
  );
}

function shouldBootstrap(
  ctx: Ctx,
  input?: string | EnsureRoleSessionsOptions,
): boolean {
  if (input === undefined) return true;
  if (typeof input === "string") {
    if (!input || BOOTSTRAP_EXCLUDED.has(input)) return false;
    return isChiefAgent(input, configuredChief(ctx));
  }
  const chiefAgentID = input.chiefAgentID ?? configuredChief(ctx);
  const agent = input.agent ?? input.sessionAgent ?? input.role;
  if (!agent) return true;
  return isChiefAgent(agent, chiefAgentID);
}

function withProjectLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);
  return run.finally(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
}

function insideProject(root: string, directory: string | undefined): boolean {
  if (!directory) return false;
  try {
    assertProjectLocal(root, directory);
    return true;
  } catch {
    return false;
  }
}

async function validSession(
  ctx: Ctx,
  root: string,
  projectID: string | undefined,
  sessionID: string,
  agent: string,
): Promise<SessionInfo | undefined> {
  try {
    const info = await ctx.session.get({ sessionID });
    if (info.parentID) return undefined;
    if (projectID && info.projectID !== projectID) return undefined;
    if (!insideProject(root, info.location?.directory)) return undefined;
    if (info.agent !== agent) {
      await ctx.session.switchAgent({ sessionID, agent });
    }
    return info;
  } catch {
    return undefined;
  }
}

function binding(input: {
  role: string;
  title: string;
  agent: string;
  project: ProjectInfo;
  root: string;
  sessionID: string;
}): TeamSession {
  return {
    role: input.role,
    title: input.title,
    agent: input.agent,
    branch: input.project.base || "main",
    directory: input.root,
    sessionID: input.sessionID,
    status: "planned",
    current: "",
    blocker: "",
    updatedAt: nowIso(),
  };
}

function roleTitle(role: string, title: string | undefined): string {
  return title?.trim() || getRoleTemplate(role)?.title || role;
}

function upsertSession(state: TeamState, entry: TeamSession): void {
  const index = state.sessions.findIndex((session) => session.role === entry.role);
  if (index === -1) state.sessions.push(entry);
  else state.sessions[index] = entry;
}

export interface EnsureRoleSessionsResult {
  created: number;
  reused: number;
  warnings: string[];
  roles: Array<{ role: string; sessionID: string; created: boolean }>;
}

function emptySessionResult(): EnsureRoleSessionsResult {
  return { created: 0, reused: 0, warnings: [], roles: [] };
}

async function bootstrap(
  ctx: Ctx,
  root: string,
  sessionID?: string,
  skipAgentSetup = false,
): Promise<EnsureRoleSessionsResult> {
  const projectRoot = resolve(root);
  const project = await ensureProjectInfo(projectRoot);
  const result = emptySessionResult();
  let inheritedModel: SessionInfo["model"] | undefined;
  if (sessionID) {
    try {
      inheritedModel = (await ctx.session.get({ sessionID })).model;
    } catch {
      inheritedModel = undefined;
    }
  }
  const roles = Object.entries(project.roles).filter(
    ([role]) => role && role !== "chief" && !BOOTSTRAP_EXCLUDED.has(role),
  );
  if (roles.length === 0) return result;

  const deviceID = await ensureDeviceID(projectRoot);
  const state = await loadOrCreateState(projectRoot, project.base);
  if (!existsSync(stateFile(projectRoot))) {
    await writeTeamState(projectRoot, state);
  }
  const currentProjectID = ctx.location?.project?.id;
  const createdEntries: TeamSession[] = [];
  const roleUpdates: ProjectRoleUpdate[] = [];
  const patches = new Map<
    string,
    { title: string; agent: string; sessionID: string; directory?: string }
  >();

  for (const [role, settings] of roles) {
    const title = roleTitle(role, settings.title);
    let agent: string;
    if (skipAgentSetup) {
      // Cached hot path: keep validating sessions, but skip agent RPC,
      // prompt reads and agent transforms.
      agent = projectRoleAgent(project, projectRoot, role);
    } else {
      try {
        const ensured = await ensureRoleAgent(ctx, projectRoot, {
          role,
          title,
          agent: projectRoleAgent(project, projectRoot, role),
          updateProjectRole: false,
        });
        agent = ensured.agentID;
        roleUpdates.push({ role, title, agent });
      } catch (error) {
        result.warnings.push(`${role}: ${String(error)}`);
        log(projectRoot, "WARN", "role agent setup failed", { role }, error);
        continue;
      }
    }
    const bound = state.sessions.find((session) => session.role === role);
    const boundSessionID = bound?.sessionID;
    const info = boundSessionID
      ? await validSession(ctx, projectRoot, currentProjectID, boundSessionID, agent)
      : undefined;

    if (!info) {
      const replaced = bound?.sessionID;
      let created: { id: string };
      try {
        created = await ctx.session.create({
          title,
          location: { directory: projectRoot },
          agent,
          ...(inheritedModel ? { model: inheritedModel } : {}),
          metadata: {
            "oh-my-team": {
              projectID: project.projectID,
              role,
              deviceID,
            },
          },
        });
      } catch (error) {
        result.warnings.push(`${role}: ${String(error)}`);
        log(projectRoot, "WARN", "role session creation failed", { role }, error);
        continue;
      }
      log(projectRoot, replaced ? "WARN" : "INFO", "role session created", {
        role,
        sessionID: created.id,
        agent,
        directory: projectRoot,
        ...(replaced ? { replaced } : {}),
      });
      const entry = binding({
        role,
        title,
        agent,
        project,
        root: projectRoot,
        sessionID: created.id,
      });
      upsertSession(state, entry);
      createdEntries.push(entry);
      result.created += 1;
      result.roles.push({ role, sessionID: created.id, created: true });
      continue;
    }

    result.reused += 1;
    result.roles.push({ role, sessionID: boundSessionID ?? "", created: false });
    if (!bound || !boundSessionID) continue;
    let entryChanged = false;
    if (bound.title !== title) {
      bound.title = title;
      entryChanged = true;
    }
    if (bound.agent !== agent) {
      bound.agent = agent;
      entryChanged = true;
    }
    if (bound.sessionID !== boundSessionID) {
      bound.sessionID = boundSessionID;
      entryChanged = true;
    }
    if (info.location?.directory && bound.directory !== info.location.directory) {
      bound.directory = info.location.directory;
      entryChanged = true;
    }
    if (entryChanged) {
      bound.updatedAt = nowIso();
      patches.set(role, {
        title,
        agent,
        sessionID: boundSessionID,
        ...(info.location?.directory ? { directory: info.location.directory } : {}),
      });
    }
  }

  // One lock and one write for all role metadata the bootstrap touched.
  if (roleUpdates.length > 0) {
    await upsertProjectRoles(projectRoot, roleUpdates);
  }

  if (createdEntries.length === 0 && patches.size === 0 && state.base === project.base && resolve(state.projectRoot) === projectRoot) {
    return result;
  }
  const saved = await updateTeamState(projectRoot, (latest) => {
    let changed = false;
    if (latest.base !== project.base) {
      latest.base = project.base;
      changed = true;
    }
    if (resolve(latest.projectRoot) !== projectRoot) {
      latest.projectRoot = projectRoot;
      changed = true;
    }
    for (const entry of createdEntries) {
      const index = latest.sessions.findIndex((item) => item.role === entry.role);
      if (index === -1) latest.sessions.push(entry);
      else latest.sessions[index] = { ...latest.sessions[index], ...entry };
      changed = true;
    }
    for (const [role, patch] of patches) {
      const entry = latest.sessions.find((item) => item.role === role);
      if (!entry) continue;
      entry.title = patch.title;
      entry.agent = patch.agent;
      entry.sessionID = patch.sessionID;
      if (patch.directory) entry.directory = patch.directory;
      entry.updatedAt = nowIso();
      changed = true;
    }
    return changed;
  });
  if (!saved) {
    result.warnings.push("state write failed");
    log(projectRoot, "ERROR", "role session bootstrap could not persist state", {
      root: projectRoot,
    });
  }
  return result;
}

/**
 * Ensure that every role from project.json has a usable local session.
 *
 * Chief sessions call this before memory injection. Concurrent Chief sessions
 * are serialized per project so they never create the same role twice.
 */
export async function ensureRoleSessions(
  ctx: Ctx,
  root: string,
  input?: string | EnsureRoleSessionsOptions,
): Promise<EnsureRoleSessionsResult> {
  if (!shouldBootstrap(ctx, input)) return emptySessionResult();
  const projectRoot = resolve(root);
  const sessionID =
    input && typeof input === "object" ? input.sessionID : undefined;
  let result: EnsureRoleSessionsResult = emptySessionResult();
  await withProjectLock(projectRoot, async () => {
    const signature = await bootstrapSignature(projectRoot);
    const cached = bootstrapped.get(projectRoot) === signature;
    result = await bootstrap(ctx, projectRoot, sessionID, cached);
    bootstrapped.delete(projectRoot);
    bootstrapped.set(projectRoot, await bootstrapSignature(projectRoot));
    if (bootstrapped.size > MAX_BOOTSTRAP_CACHE) {
      const oldest = bootstrapped.keys().next().value;
      if (oldest !== undefined) bootstrapped.delete(oldest);
    }
  });
  return result;
}
