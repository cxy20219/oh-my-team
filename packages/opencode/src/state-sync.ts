import {
  createTeamState,
  publishSessionState,
  readTeamState,
  renderSessionStateDeltaForInstruction,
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
 * Append-only state deltas sort after STATE_KEY and after the fixed recall
 * entry, so appending one does not shift recall out of the cached prefix. The
 * regex also matches the earlier prefix for cleanup.
 */
export const STATE_DELTA_RE = /^oh-my-team\.(?:zzz\.state|state)\.(\d{10})\.delta$/;
export const STATE_DELTA_PREFIX = "oh-my-team.zzz.state";
/** Bound append-only state history between host compactions. */
export const STATE_DELTA_MAX_ENTRIES = 20;
export const STATE_DELTA_MAX_CHARS = 8_000;

function stateDeltaKey(sequence: number): string {
  return `${STATE_DELTA_PREFIX}.${String(sequence).padStart(10, "0")}.delta`;
}

function maxStateDeltaSequence(entries: StateInstructionEntry[]): number {
  let max = 0;
  for (const entry of entries) {
    const match = STATE_DELTA_RE.exec(entry.key);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

/**
 * Last value successfully written for a session's state instruction. This is
 * only a process-local hint used to avoid re-putting an identical value (which
 * would churn the prompt cache); callers that need the host's exact value can
 * still use the instruction entry list API.
 */
const stateValues = new Map<string, string>();
const stateQueues = new Map<string, Promise<void>>();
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

function stateEntryApi(ctx: Ctx) {
  return ctx.session.instructions.entry;
}

/** Serialize instruction writes per session so delta sequences never collide. */
async function withStateQueue<T>(
  projectRoot: string,
  sessionID: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = stateValueKey(projectRoot, sessionID);
  const previous = stateQueues.get(key) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  stateQueues.set(key, tail);
  try {
    return await run;
  } finally {
    if (stateQueues.get(key) === tail) stateQueues.delete(key);
  }
}

async function removeStateDeltas(
  api: ReturnType<typeof stateEntryApi>,
  sessionID: string,
  entries: StateInstructionEntry[],
): Promise<void> {
  if (typeof api.remove !== "function") return;
  for (const entry of entries) {
    if (!STATE_DELTA_RE.test(entry.key)) continue;
    await api.remove({ sessionID, key: entry.key }).catch(() => undefined);
  }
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
  const api = stateEntryApi(ctx);
  const list = api.list;
  let existing: StateInstructionEntry[] | undefined;
  if (typeof list === "function") {
    try {
      const entries = (await list({ sessionID })) as StateInstructionEntry[];
      existing = entries;
      const current = entries.find((entry) => entry.key === STATE_KEY);
      if (current && typeof current.value === "string") {
        rememberStateInstruction(projectRoot, sessionID, current.value);
        if (current.value === value) return false;
      }
    } catch {
      // The host may not expose list; the process-local cache remains a hint.
    }
  }
  await api.put({
    sessionID,
    key: STATE_KEY,
    value,
  });
  rememberStateInstruction(projectRoot, sessionID, value);
  if (existing) await removeStateDeltas(api, sessionID, existing);
  return true;
}

/**
 * Append a state delta when the host can list and remove instruction entries.
 * First write (or host without list/remove) falls back to the full baseline.
 *
 * The sequence is derived from every existing STATE_KEY.NNNNNNNNNN.delta key,
 * so it survives reloads and never reuses a key on the same host. Delta keys
 * sort after STATE_KEY and are thereby rendered after the baseline.
 */
export async function appendStateInstruction(
  ctx: Ctx,
  projectRoot: string,
  sessionID: string,
  baseline: string,
  delta: string | undefined,
): Promise<void> {
  await withStateQueue(projectRoot, sessionID, async () => {
    const api = stateEntryApi(ctx);
    if (typeof api.list !== "function" || typeof api.remove !== "function") {
      await putStateInstructionIfChanged(ctx, projectRoot, sessionID, baseline);
      return;
    }
    let entries: StateInstructionEntry[];
    try {
      entries = (await api.list({ sessionID })) as StateInstructionEntry[];
    } catch {
      await putStateInstructionIfChanged(ctx, projectRoot, sessionID, baseline);
      return;
    }
    const baselineEntry = entries.find((entry) => entry.key === STATE_KEY);
    if (!baselineEntry) {
      await api.put({ sessionID, key: STATE_KEY, value: baseline });
      rememberStateInstruction(projectRoot, sessionID, baseline);
      await removeStateDeltas(api, sessionID, entries);
      return;
    }
    if (!delta) return;
    // Tools such as team_publish re-publish without a coordination change;
    // do not append an identical delta on every call.
    const lastDelta = entries
      .filter((entry) => STATE_DELTA_RE.test(entry.key))
      .sort((a, b) => a.key.localeCompare(b.key))
      .at(-1)?.value;
    if (typeof lastDelta === "string" && lastDelta === delta) return;
    const sequence = maxStateDeltaSequence(entries) + 1;
    const nextKey = stateDeltaKey(sequence);
    await api.put({
      sessionID,
      key: nextKey,
      value: delta,
    });
    const stateDeltas = [
      ...entries.filter((entry) => STATE_DELTA_RE.test(entry.key)),
      { key: nextKey, value: delta },
    ];
    const chars = stateDeltas.reduce(
      (total, entry) => total + Array.from(String(entry.value ?? "")).length,
      0,
    );
    if (
      stateDeltas.length >= STATE_DELTA_MAX_ENTRIES ||
      chars > STATE_DELTA_MAX_CHARS
    ) {
      // Fold the history into the baseline before it dominates the context.
      await api.put({ sessionID, key: STATE_KEY, value: baseline });
      rememberStateInstruction(projectRoot, sessionID, baseline);
      for (const entry of stateDeltas) {
        await api.remove({ sessionID, key: entry.key }).catch(() => undefined);
      }
    }
  });
}

/**
 * Host compaction invalidated the cache: replace the baseline with the current
 * full view and drop every delta so the next turn starts from one snapshot.
 */
export async function rebuildStateInstructionAfterCompaction(
  ctx: Ctx,
  projectRoot: string,
  sessionID: string,
): Promise<void> {
  const state = await readTeamState(projectRoot).catch(() => undefined);
  if (!state) return;
  const baseline = renderSessionStateForInstruction(state, sessionID);
  await withStateQueue(projectRoot, sessionID, async () => {
    const api = stateEntryApi(ctx);
    await api.put({ sessionID, key: STATE_KEY, value: baseline });
    rememberStateInstruction(projectRoot, sessionID, baseline);
    if (typeof api.list !== "function") return;
    let entries: StateInstructionEntry[];
    try {
      entries = (await api.list({ sessionID })) as StateInstructionEntry[];
    } catch {
      return;
    }
    await removeStateDeltas(api, sessionID, entries);
  });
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
  const explicit = sessionIDs.filter((id): id is string => Boolean(id));
  // update=false is used after markSession/send changed the target outside the
  // mutator; treat the explicit target IDs as this turn's deltas.
  const changed = update === false ? explicit : changedSessionIDs(before, saved);
  const ids = new Set(explicit);
  for (const sessionID of changed) ids.add(sessionID);
  for (const sessionID of ids) {
    const baseline = renderSessionStateForInstruction(saved, sessionID);
    const delta = renderSessionStateDeltaForInstruction(saved, sessionID, changed);
    try {
      await appendStateInstruction(ctx, projectRoot, sessionID, baseline, delta);
    } catch (error) {
      log(projectRoot, "ERROR", "state injection failed", { sessionID }, error);
      console.error(`[oh-my-team] failed to inject state into ${sessionID}`, error);
    }
  }
  return saved;
}
