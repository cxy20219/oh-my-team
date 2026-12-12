import {
  createTeamState,
  publishSessionState,
  readTeamState,
  renderSessionStateForInstruction,
  type TeamSession,
  type TeamState,
} from "@oh-my-team/core";
import { Plugin } from "@opencode/plugin";
import { log } from "./logger.js";
import { updateTeamState } from "./state-queue.js";

type PluginDefinition = Parameters<typeof Plugin.define>[0];
export type Ctx = Parameters<PluginDefinition["setup"]>[0];

export const STATE_KEY = "oh-my-team.state";

/**
 * Last value successfully written for a session's state instruction. This is
 * only a process-local hint used to avoid re-putting an identical value (which
 * would churn the prompt cache); callers that need the host's exact value can
 * still use the instruction entry list API.
 */
const stateValues = new Map<string, string>();
const MAX_STATE_VALUES = 500;

function stateValueKey(projectRoot: string, sessionID: string): string {
  return `${projectRoot}\u0000${sessionID}`;
}

export function cachedStateInstruction(
  projectRoot: string,
  sessionID: string,
): string | undefined {
  return stateValues.get(stateValueKey(projectRoot, sessionID));
}

export function rememberStateInstruction(
  projectRoot: string,
  sessionID: string,
  value: string,
): void {
  const key = stateValueKey(projectRoot, sessionID);
  stateValues.delete(key);
  stateValues.set(key, value);
  if (stateValues.size > MAX_STATE_VALUES) {
    const oldest = stateValues.keys().next().value;
    if (oldest !== undefined) stateValues.delete(oldest);
  }
}

interface StateInstructionEntry {
  key: string;
  value: unknown;
}

/**
 * Put STATE_KEY only when its stable value actually changed. The process-local
 * cache is the fast path; when it is cold (for example after a plugin reload)
 * we ask the host for the current entry before writing. Re-putting an identical
 * value would make the host emit another state system message and invalidate
 * the prompt-cache tail for no semantic change.
 */
export async function putStateInstructionIfChanged(
  ctx: Ctx,
  projectRoot: string,
  sessionID: string,
  value: string,
): Promise<boolean> {
  if (cachedStateInstruction(projectRoot, sessionID) === value) return false;
  const list = ctx.session.instructions.entry.list;
  if (typeof list === "function") {
    try {
      const entries = (await list({ sessionID })) as StateInstructionEntry[];
      const current = entries.find((entry) => entry.key === STATE_KEY);
      if (current && typeof current.value === "string") {
        rememberStateInstruction(projectRoot, sessionID, current.value);
        if (current.value === value) return false;
      }
    } catch {
      // The host may not expose list; the process-local cache remains a hint.
    }
  }
  await ctx.session.instructions.entry.put({
    sessionID,
    key: STATE_KEY,
    value,
  });
  rememberStateInstruction(projectRoot, sessionID, value);
  return true;
}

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
 * Sessions whose coordination fields changed. `updatedAt`/`notifiedAt`/
 * `lastActivityAt` are deliberately ignored: rewriting an instruction for
 * those would only break the prompt cache without changing what the model
 * needs to know.
 */
function changedSessionIDs(before: TeamState | undefined, after: TeamState): string[] {
  const previous = new Map<string, TeamSession>();
  for (const session of before?.sessions ?? []) {
    if (session.sessionID) previous.set(session.sessionID, session);
  }
  const ids: string[] = [];
  for (const session of after.sessions) {
    if (!session.sessionID) continue;
    const old = previous.get(session.sessionID);
    if (
      !before ||
      !old ||
      old.status !== session.status ||
      old.current !== session.current ||
      old.blocker !== session.blocker
    ) {
      ids.push(session.sessionID);
    }
  }
  return ids;
}

/**
 * Serialize state changes through the project mutator, then publish the saved
 * state to sessions. Passing `false` publishes the latest state without a
 * write, which is useful for tools that only need to refresh SESSION_STATE.
 *
 * Instructions are written only for the caller IDs plus sessions whose
 * status/current/blocker actually changed. Unchanged sessions keep their old
 * instruction entry so the prompt prefix stays cacheable.
 */
export async function saveAndPublish(
  ctx: Ctx,
  projectRoot: string,
  update: ((state: TeamState) => boolean | void | Promise<boolean | void>) | false,
  sessionIDs: Array<string | undefined> = [],
): Promise<TeamState | undefined> {
  const before =
    update === false ? undefined : await readTeamState(projectRoot).catch(() => undefined);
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
  const ids = new Set(
    sessionIDs.filter((id): id is string => Boolean(id)),
  );
  if (update !== false) {
    for (const sessionID of changedSessionIDs(before, saved)) ids.add(sessionID);
  }
  for (const sessionID of ids) {
    const value = renderSessionStateForInstruction(saved, sessionID);
    try {
      await putStateInstructionIfChanged(ctx, projectRoot, sessionID, value);
    } catch (error) {
      log(projectRoot, "ERROR", "state injection failed", { sessionID }, error);
      console.error(`[oh-my-team] failed to inject state into ${sessionID}`, error);
    }
  }
  return saved;
}
