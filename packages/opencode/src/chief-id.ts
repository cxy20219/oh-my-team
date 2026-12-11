import { roleAgentIDForProject } from "@oh-my-team/core";
import {
  ensureProjectInfo,
  upsertProjectChiefAgent,
  type ProjectInfo,
} from "./project-store.js";
import { assertTeamAgentID, isReservedAgentID } from "./team-role.js";
import { log } from "./logger.js";

/**
 * Global Chief agent id used by releases before P2-4.
 *
 * @deprecated Kept only as a compatibility alias for sessions created against
 * the old fixed id. `ctx.agent.transform` is server-wide, so on a shared server
 * the alias is owned by whichever project loaded last. Never use it for
 * isolation, ownership or deletion decisions; the canonical project-scoped id
 * from `resolveChiefAgentID` is the isolation boundary.
 */
export const LEGACY_CHIEF_AGENT_ID = "chief";

export interface ChiefResolution {
  /** Canonical Chief agent id for this project. */
  agentID: string;
  /** Project info after the id was persisted. */
  project: ProjectInfo;
  /** True when an explicit `agentID` option decided the result. */
  explicit: boolean;
  /** True when project.json had no `chiefAgent` before this resolution. */
  migrated: boolean;
}

/** Stable project-scoped Chief id derived from the portable project id. */
export function derivedChiefAgentID(projectID: string): string {
  return roleAgentIDForProject(projectID, "chief");
}

/** Reserved built-in ids and malformed ids can never own a project Chief. */
export function isValidChiefAgentID(agentID: string | undefined): boolean {
  if (!agentID || isReservedAgentID(agentID)) return false;
  try {
    assertTeamAgentID(agentID);
    return true;
  } catch {
    return false;
  }
}

/**
 * Priority: explicit `agentID` option > project.json `chiefAgent` > derived id.
 * An invalid value at either priority level falls back to the derived id rather
 * than letting project.json or plugin options overwrite a built-in agent.
 * Pure so callers can decide whether a project is initialized before writing.
 */
export function chooseChiefAgentID(
  project: Pick<ProjectInfo, "projectID" | "chiefAgent">,
  explicit?: string,
): string {
  const derived = derivedChiefAgentID(project.projectID);
  const explicitID = explicit?.trim();
  if (explicitID) return isValidChiefAgentID(explicitID) ? explicitID : derived;
  const stored = project.chiefAgent?.trim();
  if (stored) return isValidChiefAgentID(stored) ? stored : derived;
  return derived;
}

/**
 * Resolve the canonical Chief id for an initialized project and persist it in
 * project.json. Repeated calls are idempotent: the file is only written when
 * the resolved id differs from the stored one, so the value also travels with
 * portable project.json to other devices.
 */
export async function resolveChiefAgentID(
  root: string,
  explicit?: string,
): Promise<ChiefResolution> {
  const project = await ensureProjectInfo(root);
  const stored = project.chiefAgent?.trim();
  const explicitID = explicit?.trim();
  const derived = derivedChiefAgentID(project.projectID);
  if (explicitID && !isValidChiefAgentID(explicitID)) {
    log(root, "WARN", "ignored invalid chief agent option", {
      agentID: explicitID,
      fallback: derived,
    });
  } else if (!explicitID && stored && !isValidChiefAgentID(stored)) {
    log(root, "WARN", "repaired invalid chiefAgent in project.json", {
      agentID: stored,
      fallback: derived,
    });
  }

  const agentID = chooseChiefAgentID(project, explicitID);
  if (stored !== agentID) {
    await upsertProjectChiefAgent(root, agentID);
  }
  return {
    agentID,
    project: { ...project, chiefAgent: agentID },
    explicit: Boolean(explicitID && isValidChiefAgentID(explicitID)),
    migrated: !stored || !isValidChiefAgentID(stored),
  };
}
