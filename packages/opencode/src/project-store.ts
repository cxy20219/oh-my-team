import { existsSync } from "node:fs";
import { readFile, readdir, rename } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  assertProjectLocal,
  DEFAULT_ROLE_TEMPLATES,
  ensurePrivateDir,
  readTeamState,
  roleAgentID,
  roleAgentIDForProject,
  sanitizeAgentPart,
  writePrivateFile,
} from "@oh-my-team/core";
import { currentBranch, git } from "./git.js";

export interface ProjectRole {
  title: string;
  agent: string;
  skills?: string[];
  instructions?: string;
}

export interface ProjectInfo {
  version: 1;
  projectID: string;
  base: string;
  roles: Record<string, ProjectRole>;
  /**
   * Canonical project-owned Chief agent id. Portable: it travels with
   * project.json so other devices resolve the same agent. Added for P2-4;
   * older project.json files omit it and are migrated on first setup.
   */
  chiefAgent?: string;
}

export function projectFile(root: string): string {
  return join(root, ".oh-my-team", "project.json");
}

/** A project is initialized once team-init has written project.json. */
export function isProjectInitialized(root: string): boolean {
  return existsSync(projectFile(root));
}

async function readProject(root: string): Promise<ProjectInfo | undefined> {
  try {
    const value = JSON.parse(await readFile(projectFile(root), "utf8")) as Partial<ProjectInfo>;
    if (!value || typeof value !== "object") return undefined;
    if (typeof value.projectID !== "string" || !value.projectID) return undefined;
    const roles: Record<string, ProjectRole> = {};
    if (value.roles && typeof value.roles === "object") {
      for (const [role, entry] of Object.entries(value.roles)) {
        if (!entry || typeof entry !== "object") continue;
        const roleValue = entry as Partial<ProjectRole>;
        const agent =
          typeof roleValue.agent === "string" ? roleValue.agent.trim() : "";
        roles[role] = {
          title:
            typeof roleValue.title === "string" && roleValue.title
              ? roleValue.title
              : templateTitle(role),
          agent: agent || roleAgentIDForProject(value.projectID, role),
          ...(Array.isArray(roleValue.skills)
            ? { skills: roleValue.skills.filter((item) => typeof item === "string") }
            : {}),
          ...(typeof roleValue.instructions === "string"
            ? { instructions: roleValue.instructions }
            : {}),
        };
      }
    }
    return {
      version: 1,
      projectID: value.projectID,
      base: typeof value.base === "string" ? value.base : "main",
      roles,
      ...(typeof value.chiefAgent === "string" && value.chiefAgent.trim()
        ? { chiefAgent: value.chiefAgent.trim() }
        : {}),
    };
  } catch {
    return undefined;
  }
}

async function remoteProjectID(root: string): Promise<string | undefined> {
  try {
    const remote = await git(root, ["config", "--get", "remote.origin.url"]);
    if (!remote) return undefined;
    return createHash("sha256").update(remote).digest("hex").slice(0, 32);
  } catch {
    return undefined;
  }
}

async function directoryRoles(root: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, ".oh-my-team", "agents"), {
      withFileTypes: true,
    });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function templateTitle(role: string): string {
  return DEFAULT_ROLE_TEMPLATES.find((template) => template.role === role)?.title ?? role;
}

function isPathDerivedAgent(agent: string, root: string, role: string): boolean {
  if (agent === roleAgentID(root, role)) return true;
  // Older checkouts generated team-<sha1(path)[0..6]>-<role>. Treat that
  // shape as generated so the id can move to the project-id namespace.
  return (
    /^team-[0-9a-f]{6}-/i.test(agent) &&
    agent.slice("team-123456-".length) === sanitizeAgentPart(role)
  );
}

export function projectRoleAgent(
  project: ProjectInfo,
  root: string,
  role: string,
): string {
  const configured = project.roles[role]?.agent;
  if (configured && !isPathDerivedAgent(configured, root, role)) return configured;
  return roleAgentIDForProject(project.projectID, role);
}

function compact(info: ProjectInfo): ProjectInfo {
  return {
    version: 1,
    projectID: info.projectID,
    base: info.base,
    ...(info.chiefAgent ? { chiefAgent: info.chiefAgent } : {}),
    roles: Object.fromEntries(
      Object.entries(info.roles).map(([role, value]) => [
        role,
        {
          title: value.title,
          agent: value.agent,
          ...(value.skills ? { skills: value.skills } : {}),
          ...(value.instructions ? { instructions: value.instructions } : {}),
        },
      ]),
    ),
  };
}

const projectLocks = new Map<string, Promise<void>>();

function withProjectLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(root);
  const previous = projectLocks.get(key) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  projectLocks.set(key, tail);
  return run.finally(() => {
    if (projectLocks.get(key) === tail) projectLocks.delete(key);
  });
}

async function loadProjectInfo(root: string, base?: string): Promise<ProjectInfo> {
  const existing = await readProject(root);
  return {
    version: 1,
    projectID: existing?.projectID ?? (await remoteProjectID(root)) ?? randomUUID(),
    base: existing?.base ?? base ?? (await currentBranch(root).catch(() => "main")),
    ...(existing?.chiefAgent ? { chiefAgent: existing.chiefAgent } : {}),
    roles: { ...(existing?.roles ?? {}) },
  };
}

async function writeProjectInfo(root: string, info: ProjectInfo): Promise<void> {
  const path = projectFile(root);
  assertProjectLocal(root, path);
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writePrivateFile(tmp, `${JSON.stringify(compact(info), null, 2)}\n`);
  await rename(tmp, path);
}

async function mergeDerivedRoles(root: string, info: ProjectInfo): Promise<void> {
  const state = await readTeamState(root).catch(() => undefined);
  for (const session of state?.sessions ?? []) {
    if (!session.role || session.role === "chief") continue;
    const current = info.roles[session.role];
    const currentAgent =
      current?.agent && !isPathDerivedAgent(current.agent, root, session.role)
        ? current.agent
        : undefined;
    const stateAgent =
      session.agent && !isPathDerivedAgent(session.agent, root, session.role)
        ? session.agent
        : undefined;
    info.roles[session.role] = {
      title: current?.title ?? session.title ?? templateTitle(session.role),
      agent: currentAgent ?? stateAgent ?? roleAgentIDForProject(info.projectID, session.role),
      ...(current?.skills ? { skills: current.skills } : {}),
      ...(current?.instructions ? { instructions: current.instructions } : {}),
    };
  }
  for (const role of await directoryRoles(root)) {
    if (role === "chief") continue;
    const current = info.roles[role];
    const currentAgent =
      current?.agent && !isPathDerivedAgent(current.agent, root, role)
        ? current.agent
        : undefined;
    info.roles[role] = {
      title: current?.title ?? templateTitle(role),
      agent: currentAgent ?? roleAgentIDForProject(info.projectID, role),
      ...(current?.skills ? { skills: current.skills } : {}),
      ...(current?.instructions ? { instructions: current.instructions } : {}),
    };
  }
  for (const [role, current] of Object.entries(info.roles)) {
    if (role === "chief" || !current.agent) continue;
    if (!isPathDerivedAgent(current.agent, root, role)) continue;
    info.roles[role] = { ...current, agent: roleAgentIDForProject(info.projectID, role) };
  }
}

/**
 * Serialized project.json read-modify-write. The mutator always sees the latest
 * file inside the lock; a no-op change does not touch disk.
 */
export async function updateProjectInfo(
  root: string,
  mutate: (info: ProjectInfo) => boolean | void | Promise<boolean | void>,
  options: { base?: string } = {},
): Promise<ProjectInfo> {
  const projectRoot = resolve(root);
  return withProjectLock(projectRoot, async () => {
    const path = projectFile(projectRoot);
    const existed = existsSync(path);
    const info = await loadProjectInfo(projectRoot, options.base);
    const before = JSON.stringify(compact(info));
    const changed = await mutate(info);
    const after = JSON.stringify(compact(info));
    if (changed !== false && (!existed || before !== after)) {
      await writeProjectInfo(projectRoot, info);
    }
    return info;
  });
}

export async function ensureProjectInfo(
  root: string,
  base?: string,
): Promise<ProjectInfo> {
  return updateProjectInfo(
    root,
    async (info) => {
      await mergeDerivedRoles(root, info);
    },
    { ...(base !== undefined ? { base } : {}) },
  );
}

export async function upsertProjectRole(
  root: string,
  role: string,
  title: string,
  agent?: string,
): Promise<ProjectInfo> {
  return updateProjectInfo(root, async (info) => {
    await mergeDerivedRoles(root, info);
    const current = info.roles[role];
    const next: ProjectRole = {
      title: title || current?.title || templateTitle(role),
      agent: agent || current?.agent || roleAgentIDForProject(info.projectID, role),
      ...(current?.skills ? { skills: current.skills } : {}),
      ...(current?.instructions ? { instructions: current.instructions } : {}),
    };
    info.roles[role] = next;
    // mergeDerivedRoles may have added roles that are not on disk yet; let the
    // compact before/after comparison in updateProjectInfo decide the write.
    return true;
  });
}

export interface ProjectRoleUpdate {
  role: string;
  title: string;
  agent?: string;
}

/** Batch role upsert: one lock and at most one project.json write. */
export async function upsertProjectRoles(
  root: string,
  updates: ProjectRoleUpdate[],
): Promise<ProjectInfo> {
  const deduped = new Map<string, ProjectRoleUpdate>();
  for (const update of updates) deduped.set(update.role, update);
  if (deduped.size === 0) return ensureProjectInfo(root);
  return updateProjectInfo(root, async (info) => {
    await mergeDerivedRoles(root, info);
    for (const update of deduped.values()) {
      const current = info.roles[update.role];
      info.roles[update.role] = {
        title: update.title || current?.title || templateTitle(update.role),
        agent:
          update.agent || current?.agent || roleAgentIDForProject(info.projectID, update.role),
        ...(current?.skills ? { skills: current.skills } : {}),
        ...(current?.instructions ? { instructions: current.instructions } : {}),
      };
    }
    // updateProjectInfo compares compact JSON, so unchanged roles do not write.
    return true;
  });
}

/**
 * Persist the canonical Chief id in project.json. No-op when unchanged so
 * repeated plugin setup does not rewrite the file. The id is portable and
 * shared with other devices through project.json.
 */
export async function upsertProjectChiefAgent(
  root: string,
  agentID: string,
): Promise<ProjectInfo> {
  const value = agentID.trim();
  return updateProjectInfo(root, (info) => {
    if (!value || info.chiefAgent === value) return false;
    info.chiefAgent = value;
    return true;
  });
}

export async function ensureDeviceID(root: string): Promise<string> {
  const path = join(root, ".oh-my-team", "runtime", "device.json");
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as { deviceID?: string };
    if (typeof value.deviceID === "string" && value.deviceID) return value.deviceID;
  } catch {
    // create below
  }
  const deviceID = randomUUID();
  assertProjectLocal(root, path);
  await ensurePrivateDir(dirname(path));
  await writePrivateFile(
    path,
    `${JSON.stringify({ deviceID, createdAt: new Date().toISOString() }, null, 2)}\n`,
  );
  return deviceID;
}
