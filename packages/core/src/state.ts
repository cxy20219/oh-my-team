import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  TEAM_STATUSES,
  type TeamSession,
  type TeamState,
  type TeamStatus,
} from "./types.js";

export const TEAM_DIR = ".oh-my-team";

export const MARK_LIMITS = {
  current: 500,
  blocker: 2_000,
} as const;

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

/**
 * Runtime data can contain user facts, paths and session IDs. Create owned
 * directories as 0700 and correct the mode explicitly instead of trusting the
 * process umask.
 */
export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700).catch(() => undefined);
}

export async function writePrivateFile(path: string, text: string): Promise<void> {
  await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

function isOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * Check both the lexical path and the real filesystem path. The nearest
 * existing ancestor is resolved with realpath so a symlinked .oh-my-team or
 * agents/<role> cannot redirect writes outside the project; an existing leaf
 * that is itself a symlink is rejected outright. Missing paths are allowed
 * once their nearest existing parent has been validated.
 */
export function assertProjectLocal(projectRoot: string, target: string): void {
  const root = resolve(projectRoot);
  const candidate = resolve(isAbsolute(target) ? target : join(root, target));
  if (isOutside(relative(root, candidate))) {
    throw new Error(`path escapes project root ${root}: ${target}`);
  }
  if (candidate === root) return;

  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    // No existing root to resolve (e.g. a pure lexical unit test); the lexical
    // containment check above is the only available baseline.
    return;
  }

  let existing = candidate;
  let leaf = true;
  while (true) {
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(existing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
      leaf = false;
      continue;
    }
    if (leaf && info.isSymbolicLink()) {
      throw new Error(`path is a symbolic link: ${target}`);
    }
    break;
  }

  let realExisting: string;
  try {
    realExisting = realpathSync(existing);
  } catch {
    throw new Error(`cannot resolve path for containment check: ${target}`);
  }
  if (isOutside(relative(realRoot, realExisting))) {
    throw new Error(`path escapes project root ${realRoot}: ${target}`);
  }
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
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writePrivateFile(tmp, `${JSON.stringify(next, null, 2)}\n`);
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
    if (patch.current !== undefined) {
      if (patch.current.length > MARK_LIMITS.current) {
        throw new Error(`current exceeds ${MARK_LIMITS.current} characters`);
      }
      session.current = patch.current;
    }
    if (patch.blocker !== undefined) {
      if (patch.blocker.length > MARK_LIMITS.blocker) {
        throw new Error(`blocker exceeds ${MARK_LIMITS.blocker} characters`);
      }
      session.blocker = patch.blocker;
    }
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

function mdCell(value: string, limit: number): string {
  const flat = value.replaceAll("|", "\\|").replaceAll("\n", " ");
  const chars = Array.from(flat);
  if (chars.length <= limit) return flat;
  return `${chars.slice(0, limit).join("")}…[truncated ${chars.length - limit}]`;
}

function instructionFullRow(session: TeamSession): string {
  return `| ${mdCell(session.role, 120)} | ${mdCell(session.title, 200)} | ${mdCell(
    session.sessionID ?? "",
    128,
  )} | ${session.status} | ${mdCell(session.current, MARK_LIMITS.current)} | ${mdCell(
    session.directory,
    1_000,
  )} | ${mdCell(session.blocker, MARK_LIMITS.blocker)} | ${mdCell(
    session.agent ?? "",
    200,
  )} |`;
}

function instructionLocalRow(session: TeamSession): string {
  return `| ${mdCell(session.role, 120)} | ${session.status} | ${mdCell(
    session.current,
    MARK_LIMITS.current,
  )} | ${mdCell(session.blocker, MARK_LIMITS.blocker)} |`;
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
      `| ${mdCell(session.role, 120)} | ${mdCell(session.title, 200)} | ${mdCell(
        session.sessionID ?? "",
        128,
      )} | ${session.status} | ${mdCell(session.current, MARK_LIMITS.current)} | ${mdCell(
        session.directory,
        1_000,
      )} | ${mdCell(session.blocker, MARK_LIMITS.blocker)} | ${session.updatedAt} | ${mdCell(
        session.agent ?? "",
        200,
      )} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Worker view: own row plus every active (not done) role, with only the fields
 * a worker needs to coordinate. The full table stays in SESSION_STATE.md and
 * Chief injections.
 */
export function renderLocalSessionState(state: TeamState, role: string): string {
  const rows = state.sessions.filter(
    (session) => session.role === role || session.status !== "done",
  );
  const lines = [
    "# Team State",
    "",
    "| role | status | current | blocker |",
    "|---|---|---|---|",
  ];
  for (const session of rows) {
    lines.push(instructionLocalRow(session));
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Pick the view for one target session. Sessions that are not tracked workers
 * (Chief, external callers) keep the full table; workers get the local view.
 */
export function renderSessionStateFor(
  state: TeamState,
  sessionID: string | undefined,
): string {
  const session = sessionID
    ? state.sessions.find((item) => item.sessionID === sessionID)
    : undefined;
  if (!session || session.role === "chief") return renderSessionState(state);
  return renderLocalSessionState(state, session.role);
}

/**
 * Stable full state table for instruction injection: same fields as
 * `renderSessionState` minus the volatile `Updated` header and per-row
 * `updatedAt` values. Those timestamps change on every state write and would
 * otherwise churn STATE_KEY (and its prompt-cache tail) without telling the
 * model anything it needs for coordination. The human-facing
 * `SESSION_STATE.md` keeps the full table with timestamps.
 */
export function renderSessionStateInstruction(state: TeamState): string {
  const lines = [
    "# Team State",
    "",
    `Project: \`${state.projectRoot}\``,
    `Base: ${state.base}`,
    "",
    "| role | title | sessionID | status | current | worktree | blocker | agent |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const session of state.sessions) {
    lines.push(instructionFullRow(session));
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Pick the stable instruction view for one target session. Workers get the
 * already-stable local view; Chief/unknown sessions get the stable full table.
 */
export function renderSessionStateForInstruction(
  state: TeamState,
  sessionID: string | undefined,
): string {
  const session = sessionID
    ? state.sessions.find((item) => item.sessionID === sessionID)
    : undefined;
  if (!session || session.role === "chief") {
    return renderSessionStateInstruction(state);
  }
  return renderLocalSessionState(state, session.role);
}

/**
 * Append-only state delta: only the rows that changed this turn. A worker sees
 * its own row and nothing else; Chief sees the changed rows from the full
 * table. Returns "" when the target has no changed row.
 */
export function renderSessionStateDeltaForInstruction(
  state: TeamState,
  sessionID: string | undefined,
  changedSessionIDs: ReadonlyArray<string>,
): string {
  const changed = new Set(changedSessionIDs);
  const viewer = sessionID
    ? state.sessions.find((item) => item.sessionID === sessionID)
    : undefined;

  if (viewer && viewer.role !== "chief") {
    if (!viewer.sessionID || !changed.has(viewer.sessionID)) return "";
    const lines = [
      "# Team State (delta)",
      "",
      "| role | status | current | blocker |",
      "|---|---|---|---|",
      instructionLocalRow(viewer),
      "",
    ];
    return lines.join("\n");
  }

  const rows = state.sessions.filter(
    (session) => session.sessionID && changed.has(session.sessionID),
  );
  if (rows.length === 0) return "";
  const lines = [
    "# Team State (delta)",
    "",
    "| role | title | sessionID | status | current | worktree | blocker | agent |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const session of rows) lines.push(instructionFullRow(session));
  lines.push("");
  return lines.join("\n");
}

/** One-line state tally for tool results; never echoes the full table. */
export function renderStateSummary(state: TeamState): string {
  const counts = new Map<TeamStatus, number>();
  for (const session of state.sessions) {
    counts.set(session.status, (counts.get(session.status) ?? 0) + 1);
  }
  const tally = TEAM_STATUSES.filter((status) => (counts.get(status) ?? 0) > 0)
    .map((status) => `${status}=${counts.get(status)}`)
    .join(", ");
  return `state: ${state.sessions.length} session(s)${tally ? ` (${tally})` : ""}`;
}

export async function publishSessionState(
  projectRoot: string,
  state: TeamState,
): Promise<string> {
  const path = sessionStateFile(projectRoot);
  assertProjectLocal(projectRoot, path);
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writePrivateFile(tmp, renderSessionState(state));
  await rename(tmp, path);
  return path;
}
