import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  TEAM_STATUSES,
  type TeamSession,
  type TeamState,
  type TeamStatus,
} from "./types.js";

export const TEAM_DIR = ".oh-my-team";

export function nowIso(): string {
  return new Date().toISOString();
}

export function teamRoot(projectRoot: string): string {
  return join(projectRoot, TEAM_DIR);
}

export function stateFile(projectRoot: string): string {
  return join(teamRoot(projectRoot), "state.json");
}

export function sessionStateFile(projectRoot: string): string {
  return join(teamRoot(projectRoot), "SESSION_STATE.md");
}

export function worktreesDir(projectRoot: string): string {
  return join(teamRoot(projectRoot), "worktrees");
}

export function assertProjectLocal(projectRoot: string, target: string): void {
  const root = resolve(projectRoot);
  const candidate = resolve(isAbsolute(target) ? target : join(root, target));
  const rel = relative(root, candidate);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return;
  }
  throw new Error(`path escapes project root ${root}: ${target}`);
}

export function createTeamState(projectRoot: string, base: string): TeamState {
  return {
    version: 1,
    base,
    projectRoot: resolve(projectRoot),
    updatedAt: nowIso(),
    sessions: [],
  };
}

export async function readTeamState(projectRoot: string): Promise<TeamState> {
  const path = stateFile(projectRoot);
  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw) as TeamState;
  if (parsed.version !== 1 || !Array.isArray(parsed.sessions)) {
    throw new Error(`invalid team state: ${path}`);
  }
  return parsed;
}

export async function writeTeamState(
  projectRoot: string,
  state: TeamState,
): Promise<TeamState> {
  assertProjectLocal(projectRoot, stateFile(projectRoot));
  const next: TeamState = { ...state, updatedAt: nowIso() };
  const path = stateFile(projectRoot);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(tmp, path);
  return next;
}

const writeQueues = new Map<string, Promise<void>>();

/**
 * Serialize a read-modify-write cycle per project. Event and tool writers can
 * overlap; a mutator always sees the latest state and returns false to skip a
 * write when nothing changed.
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

export function findSession(
  state: TeamState,
  role: string,
): TeamSession | undefined {
  return state.sessions.find((session) => session.role === role);
}

/**
 * Patch one session inside the serialized state mutator.
 *
 * `_state` is retained for callers that still hold a snapshot, but it is never
 * written back: the mutation is applied to the latest state read under the
 * project lock, so concurrent event updates are preserved.
 */
export async function markSession(
  projectRoot: string,
  _state: TeamState,
  role: string,
  patch: {
    status?: TeamStatus;
    current?: string;
    blocker?: string;
    promptedAt?: string;
    sessionID?: string;
    directory?: string;
    branch?: string;
    agent?: string;
  },
): Promise<TeamState> {
  const saved = await updateTeamState(projectRoot, (state) => {
    const session = findSession(state, role);
    if (!session) {
      throw new Error(`no session with role ${role}`);
    }
    if (patch.status !== undefined) {
      if (!TEAM_STATUSES.includes(patch.status)) {
        throw new Error(`invalid status: ${patch.status}`);
      }
      session.status = patch.status;
    }
    if (patch.current !== undefined) session.current = patch.current;
    if (patch.blocker !== undefined) session.blocker = patch.blocker;
    if (patch.promptedAt !== undefined) session.promptedAt = patch.promptedAt;
    if (patch.sessionID !== undefined) session.sessionID = patch.sessionID;
    if (patch.directory !== undefined) session.directory = patch.directory;
    if (patch.branch !== undefined) session.branch = patch.branch;
    if (patch.agent !== undefined) session.agent = patch.agent;
    session.updatedAt = nowIso();
    return true;
  });
  if (!saved) throw new Error(`no team state at ${stateFile(projectRoot)}`);
  return saved;
}

function mdCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderSessionState(state: TeamState): string {
  const lines = [
    "# Team State",
    "",
    `Project: \`${state.projectRoot}\``,
    `Updated: ${state.updatedAt}`,
    `Base: ${state.base}`,
    "",
    "| role | title | sessionID | status | current | worktree | blocker | updatedAt | agent |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const session of state.sessions) {
    lines.push(
      `| ${mdCell(session.role)} | ${mdCell(session.title)} | ${mdCell(
        session.sessionID ?? "",
      )} | ${session.status} | ${mdCell(session.current)} | ${mdCell(
        session.directory,
      )} | ${mdCell(session.blocker)} | ${session.updatedAt} | ${mdCell(
        session.agent ?? "",
      )} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export async function publishSessionState(
  projectRoot: string,
  state: TeamState,
): Promise<string> {
  const path = sessionStateFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, renderSessionState(state), "utf8");
  await rename(tmp, path);
  return path;
}
