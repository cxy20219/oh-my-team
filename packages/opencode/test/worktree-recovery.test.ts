import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, readTeamState, writeTeamState } from "@oh-my-team/core";
import { recoverMissingWorktrees } from "../src/worktree-recovery.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function project(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-recovery-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function stateWith(
  projectRoot: string,
  role: string,
  directory: string,
  sessionID = `ses_${role}`,
) {
  const state = createTeamState(projectRoot, "main");
  state.sessions.push({
    role,
    title: role,
    sessionID,
    branch: `omt/${role}`,
    directory,
    status: "review",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  return state;
}

describe("missing worktree recovery", () => {
  it("moves a session back to the project root and leaves a placeholder", async () => {
    const root = await project();
    const missing = join(root, ".oh-my-team", "worktrees", "backend");
    await mkdir(join(root, ".oh-my-team"), { recursive: true });
    await writeTeamState(root, stateWith(root, "backend", missing));

    const moves: Array<{ sessionID: string; directory: string }> = [];
    const ctx = {
      location: { project: { canonical: root, id: "proj" } },
      session: {
        get: async () => ({ projectID: "proj", location: { directory: missing } }),
        move: async (input: { sessionID: string; directory: string }) => {
          moves.push(input);
        },
      },
    } as unknown as Ctx;

    const result = await recoverMissingWorktrees(ctx, root);
    expect(result).toEqual({ moved: ["backend"], failed: [] });
    expect(moves).toEqual([{ sessionID: "ses_backend", directory: root }]);
    expect((await readTeamState(root)).sessions[0]?.directory).toBe(root);
    expect(existsSync(missing)).toBe(true);
  });

  it("skips existing directories, the root, and sessions from another project", async () => {
    const root = await project();
    const existing = join(root, ".oh-my-team", "worktrees", "backend");
    await mkdir(existing, { recursive: true });
    await writeTeamState(root, stateWith(root, "backend", existing));

    const ctx = {
      location: { project: { canonical: root, id: "proj" } },
      session: {
        get: async () => ({ projectID: "proj", location: { directory: existing } }),
        move: async () => {
          throw new Error("should not move");
        },
      },
    } as unknown as Ctx;

    expect(await recoverMissingWorktrees(ctx, root)).toEqual({ moved: [], failed: [] });
    expect((await readTeamState(root)).sessions[0]?.directory).toBe(existing);
  });

  it("rejects a symlinked worktrees root", async () => {
    const root = await project();
    const outside = await project();
    await mkdir(join(root, ".oh-my-team"), { recursive: true });
    await symlink(outside, join(root, ".oh-my-team", "worktrees"));
    await writeTeamState(
      root,
      stateWith(root, "backend", join(root, ".oh-my-team", "worktrees", "backend")),
    );
    await expect(recoverMissingWorktrees({} as Ctx, root)).rejects.toThrow(/symbolic link/);
  });

  it("keeps the placeholder when the session cannot be moved", async () => {
    const root = await project();
    const missing = join(root, ".oh-my-team", "worktrees", "backend");
    await mkdir(join(root, ".oh-my-team"), { recursive: true });
    await writeTeamState(root, stateWith(root, "backend", missing));

    const ctx = {
      location: { project: { canonical: root, id: "proj" } },
      session: {
        get: async () => ({ projectID: "other", location: { directory: missing } }),
        move: async () => {
          throw new Error("should not move");
        },
      },
    } as unknown as Ctx;

    const result = await recoverMissingWorktrees(ctx, root);
    expect(result.moved).toEqual([]);
    expect(result.failed[0]).toContain("belongs to other");
    expect(existsSync(missing)).toBe(true);
    expect((await readTeamState(root)).sessions[0]?.directory).toBe(missing);
  });
});
