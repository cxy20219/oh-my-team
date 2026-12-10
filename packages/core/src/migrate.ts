import { resolve } from "node:path";
import { TEAM_STATUSES, type TeamSession, type TeamState, type TeamStatus } from "./types.js";
import { nowIso } from "./state.js";

interface LegacySession {
  role?: unknown;
  title?: unknown;
  branch?: unknown;
  directory?: unknown;
  sessionID?: unknown;
  agent?: unknown;
  status?: unknown;
  current?: unknown;
  blocker?: unknown;
  promptedAt?: unknown;
  updatedAt?: unknown;
}

interface LegacyState {
  base?: unknown;
  sessions?: unknown;
  decisions?: unknown;
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function migrateLegacyState(projectRoot: string, raw: unknown): TeamState {
  if (!raw || typeof raw !== "object") {
    throw new Error("legacy state must be an object");
  }
  const value = raw as LegacyState;
  if (typeof value.base !== "string" || !value.base.trim()) {
    throw new Error("legacy state needs a base branch");
  }
  if (!Array.isArray(value.sessions)) {
    throw new Error("legacy state needs a sessions array");
  }
  const roles = new Set<string>();
  const sessions: TeamSession[] = [];
  for (const [index, item] of value.sessions.entries()) {
    if (!item || typeof item !== "object") {
      throw new Error(`legacy sessions[${index}] must be an object`);
    }
    const session = item as LegacySession;
    const role = text(session.role).trim();
    if (!role) throw new Error(`legacy sessions[${index}].role is required`);
    if (roles.has(role)) throw new Error(`legacy duplicate role: ${role}`);
    roles.add(role);
    const branch = text(session.branch).trim();
    if (!branch) throw new Error(`legacy sessions[${index}].branch is required`);
    const directory = text(session.directory).trim();
    if (!directory) throw new Error(`legacy sessions[${index}].directory is required`);
    const status = TEAM_STATUSES.includes(session.status as TeamStatus)
      ? (session.status as TeamStatus)
      : "planned";
    sessions.push({
      role,
      title: text(session.title, role),
      ...(typeof session.agent === "string" && session.agent
        ? { agent: session.agent, agentManaged: false }
        : {}),
      ...(typeof session.sessionID === "string" && session.sessionID
        ? { sessionID: session.sessionID }
        : {}),
      branch,
      directory,
      status,
      current: text(session.current),
      blocker: text(session.blocker),
      ...(typeof session.promptedAt === "string"
        ? { promptedAt: session.promptedAt }
        : {}),
      updatedAt: text(session.updatedAt, nowIso()),
    });
  }
  return {
    version: 1,
    base: value.base,
    projectRoot: resolve(projectRoot),
    updatedAt: nowIso(),
    sessions,
    ...(Array.isArray(value.decisions)
      ? { decisions: value.decisions as Array<Record<string, unknown>> }
      : {}),
  };
}
