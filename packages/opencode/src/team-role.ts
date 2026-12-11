import { readTeamState, type MemoryScope } from "@oh-my-team/core";

export interface TeamRole {
  role: string;
  scope: MemoryScope;
}

/** Built-in OpenCode agents that plugin registrations must never overwrite. */
export const RESERVED_AGENT_IDS = new Set(["build", "plan", "general"]);

export function isReservedAgentID(agentID: string | undefined): boolean {
  return Boolean(agentID && RESERVED_AGENT_IDS.has(agentID.toLowerCase()));
}

export function isCanonicalChiefAgentID(agentID: string | undefined): boolean {
  return Boolean(agentID && /^team-[0-9a-f]{8}-chief$/.test(agentID));
}

/**
 * Canonical Chief id plus the deprecated global alias for project-derived ids.
 * Explicit custom ids do not inherit the alias.
 */
export function isChiefAgent(
  agentID: string | undefined,
  chiefAgentID: string,
): boolean {
  if (!agentID) return false;
  if (isReservedAgentID(agentID) || isReservedAgentID(chiefAgentID)) return false;
  return (
    agentID === chiefAgentID ||
    (agentID === "chief" && isCanonicalChiefAgentID(chiefAgentID))
  );
}

/** Reject reserved/invalid Chief ids before learning registration/authorization. */
export function assertTeamAgentID(agentID: string): void {
  if (!agentID || !/^[a-z0-9][a-z0-9._-]*$/i.test(agentID)) {
    throw new Error(`invalid team agent id: ${agentID}`);
  }
  if (isReservedAgentID(agentID)) {
    throw new Error(`reserved agent id cannot be used for a team role: ${agentID}`);
  }
}

export function resolveTeamRoleFromState(
  state: Awaited<ReturnType<typeof readTeamState>> | undefined,
  sessionID: string,
  agentID: string,
  chiefAgentID: string,
): TeamRole | undefined {
  if (isChiefAgent(agentID, chiefAgentID)) {
    return { role: "chief", scope: { kind: "agent", role: "chief" } };
  }
  if (isReservedAgentID(agentID)) return undefined;
  const session = state?.sessions.find(
    (item) => item.sessionID === sessionID || item.agent === agentID,
  );
  if (!session || !session.role || isReservedAgentID(session.role)) return undefined;
  return { role: session.role, scope: { kind: "agent", role: session.role } };
}

/** State-loading variant used by hooks; a failed read means "not a team agent". */
export async function resolveTeamRole(
  root: string,
  sessionID: string,
  agentID: string,
  chiefAgentID: string,
): Promise<TeamRole | undefined> {
  if (isChiefAgent(agentID, chiefAgentID)) {
    return { role: "chief", scope: { kind: "agent", role: "chief" } };
  }
  if (isReservedAgentID(agentID)) return undefined;
  try {
    const state = await readTeamState(root);
    return resolveTeamRoleFromState(state, sessionID, agentID, chiefAgentID);
  } catch {
    return undefined;
  }
}
