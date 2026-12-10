import { resolve } from "node:path";
import { readTeamState, writeTeamState, type TeamState } from "@oh-my-team/core";

const writeQueues = new Map<string, Promise<void>>();

/**
 * Serialized read-modify-write for the current plugin runtime. Kept in its own
 * module so OpenCode can hot-reload it without a cached export problem.
 */
export async function updateTeamState(
  projectRoot: string,
  mutate: (state: TeamState) => boolean | void | Promise<boolean | void>,
): Promise<TeamState | undefined> {
  const root = resolve(projectRoot);
  const previous = writeQueues.get(root) ?? Promise.resolve();
  const run = previous.then(async () => {
    let state: TeamState;
    try {
      state = await readTeamState(root);
    } catch {
      return undefined;
    }
    const changed = await mutate(state);
    if (changed === false) return undefined;
    return await writeTeamState(root, state);
  });
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(root, tail);
  try {
    return await run;
  } finally {
    if (writeQueues.get(root) === tail) writeQueues.delete(root);
  }
}
