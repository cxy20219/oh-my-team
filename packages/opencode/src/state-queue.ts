import {
  updateTeamState as updateCoreTeamState,
  type TeamState,
} from "@oh-my-team/core";

/**
 * Serialized read-modify-write for the plugin runtime.
 *
 * Delegates to the core queue so every writer (event hooks, team tools,
 * markSession, cross-device bootstrap) shares the same per-project lock. Never
 * write a full stale snapshot: the mutator re-reads the latest state.
 */
export function updateTeamState(
  projectRoot: string,
  mutate: (state: TeamState) => boolean | void | Promise<boolean | void>,
): Promise<TeamState | undefined> {
  return updateCoreTeamState(projectRoot, mutate);
}
