import {
  createTeamState,
  publishSessionState,
  readTeamState,
  renderSessionState,
  writeTeamState,
  type TeamState,
} from "@oh-my-team/core";
import { Plugin } from "@opencode/plugin";
import { log } from "./logger.js";

type PluginDefinition = Parameters<typeof Plugin.define>[0];
export type Ctx = Parameters<PluginDefinition["setup"]>[0];

export const STATE_KEY = "oh-my-team.state";

export async function loadOrCreateState(
  projectRoot: string,
  base: string,
): Promise<TeamState> {
  try {
    return await readTeamState(projectRoot);
  } catch {
    return createTeamState(projectRoot, base);
  }
}

export async function saveAndPublish(
  ctx: Ctx,
  projectRoot: string,
  state: TeamState,
  sessionIDs: Array<string | undefined> = [],
): Promise<TeamState> {
  const saved = await writeTeamState(projectRoot, state);
  await publishSessionState(projectRoot, saved);
  const markdown = renderSessionState(saved);
  const ids = new Set(
    sessionIDs.filter((id): id is string => Boolean(id)),
  );
  for (const session of saved.sessions) {
    if (session.sessionID) ids.add(session.sessionID);
  }
  for (const sessionID of ids) {
    try {
      await ctx.session.instructions.entry.put({
        sessionID,
        key: STATE_KEY,
        value: markdown,
      });
    } catch (error) {
      log(projectRoot, "ERROR", "state injection failed", { sessionID }, error);
      console.error(`[oh-my-team] failed to inject state into ${sessionID}`, error);
    }
  }
  return saved;
}
