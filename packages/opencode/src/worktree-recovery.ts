import { existsSync, mkdirSync } from "node:fs";
import { resolve, sep } from "node:path";
import { assertProjectLocal, nowIso, readTeamState } from "@oh-my-team/core";
import type { Ctx } from "./state-sync.js";
import { log } from "./logger.js";
import { assertNoSymlinkPath } from "./skill-files.js";
import { updateTeamState } from "./state-queue.js";

export interface WorktreeRecoveryResult {
  moved: string[];
  failed: string[];
}

/**
 * A session can outlive its worktree: cleanup may remove the directory, or a
 * user may delete it manually. OpenCode then fails to reload that location.
 * Move such sessions back to the project root and leave an empty placeholder so
 * old event locations still resolve.
 */
export async function recoverMissingWorktrees(
  ctx: Ctx,
  root: string,
): Promise<WorktreeRecoveryResult> {
  const projectRoot = resolve(root);
  const worktrees = resolve(projectRoot, ".oh-my-team", "worktrees");
  assertProjectLocal(projectRoot, worktrees);
  await assertNoSymlinkPath(projectRoot, worktrees);
  const state = await readTeamState(projectRoot).catch(() => undefined);
  if (!state) return { moved: [], failed: [] };

  const moved: string[] = [];
  const movedIDs: Array<{ role: string; sessionID: string }> = [];
  const failed: string[] = [];
  for (const session of state.sessions) {
    if (!session.sessionID) continue;
    const directory = resolve(projectRoot, session.directory);
    if (directory === projectRoot) continue;
    if (!directory.startsWith(`${worktrees}${sep}`)) continue;
    try {
      assertProjectLocal(projectRoot, directory);
      await assertNoSymlinkPath(projectRoot, directory);
    } catch (error) {
      failed.push(`${session.role}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (existsSync(directory)) continue;

    // Keep reload safe even if the move cannot be completed.
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    } catch {
      // best effort
    }

    try {
      const info = await ctx.session.get({ sessionID: session.sessionID });
      if (info.projectID !== ctx.location.project.id) {
        failed.push(`${session.role}: session belongs to ${info.projectID}`);
        continue;
      }
      await ctx.session.move({ sessionID: session.sessionID, directory: projectRoot });
      // The host may clean the old location after a move; keep a placeholder so
      // stale desktop tabs and old events can still resolve it.
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      } catch {
        // best effort
      }
      moved.push(session.role);
      movedIDs.push({ role: session.role, sessionID: session.sessionID });
    } catch (error) {
      failed.push(`${session.role}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (movedIDs.length > 0) {
    await updateTeamState(projectRoot, (latest) => {
      let changed = false;
      for (const { sessionID } of movedIDs) {
        const session = latest.sessions.find((item) => item.sessionID === sessionID);
        if (!session || resolve(projectRoot, session.directory) === projectRoot) continue;
        session.directory = projectRoot;
        session.updatedAt = nowIso();
        changed = true;
      }
      return changed;
    });
  }

  if (moved.length > 0 || failed.length > 0) {
    log(projectRoot, failed.length > 0 ? "WARN" : "INFO", "worktree recovery", {
      moved,
      failed,
    });
  }
  return { moved, failed };
}
