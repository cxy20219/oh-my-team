import {
  createTeamState,
  publishSessionState,
  readTeamState,
  renderSessionState,
  type TeamState,
} from "@oh-my-team/core";
import { Plugin } from "@opencode/plugin";
import { log } from "./logger.js";
import { updateTeamState } from "./state-queue.js";

type PluginDefinition = Parameters<typeof Plugin.define>[0];
export type Ctx = Parameters<PluginDefinition["setup"]>[0];

export const STATE_KEY = "oh-my-team.state";

export async function loadOrCreateState(
  projectRoot: string,
  base: string,
): Promise<TeamState> {
  try {
    return await readTeamState(projectRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      log(projectRoot, "ERROR", "team state read failed", undefined, error);
      throw error;
    }
    return createTeamState(projectRoot, base);
  }
}

/**
 * Serialize state changes through the project mutator, then publish the saved
 * state to sessions. Passing `false` publishes the latest state without a
 * write, which is useful for tools that only need to refresh SESSION_STATE.
 */
export async function saveAndPublish(
  ctx: Ctx,
  projectRoot: string,
  update: ((state: TeamState) => boolean | void | Promise<boolean | void>) | false,
  sessionIDs: Array<string | undefined> = [],
): Promise<TeamState | undefined> {
  let saved =
    update === false
      ? await readTeamState(projectRoot).catch(() => undefined)
      : await updateTeamState(projectRoot, update);
  if (!saved) {
    // A mutator may legitimately skip the write (no role patch). Still publish
    // the latest state for tools such as merge/cleanup that only report issues.
    saved = await readTeamState(projectRoot).catch(() => undefined);
  }
  if (!saved) return undefined;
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
