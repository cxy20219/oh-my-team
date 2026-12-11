import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, readTeamState, writeTeamState } from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import { makeGitProject, spawnHarness } from "./verification-support.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await makeGitProject();
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("SEC-01 verification: team_spawn role traversal", () => {
  it("rejects traversal roles without touching .oh-my-team, then creates a valid worktree", async () => {
    const project = await root();
    await writeTeamState(project, createTeamState(project, "master"));
    await mkdir(join(project, ".oh-my-team"), { recursive: true });
    const marker = join(project, ".oh-my-team", "verify-marker.txt");
    await writeFile(marker, "keep this marker", "utf8");

    const stateFile = join(project, ".oh-my-team", "state.json");
    const stateBefore = await readFile(stateFile, "utf8");
    const harness = spawnHarness(project);
    await registerTools(harness.ctx);
    const spawn = harness.tools.get("spawn");
    expect(spawn).toBeTruthy();

    for (const role of ["..", ".", "../x", "/abs"]) {
      await expect(
        spawn.execute(
          {
            base: "master",
            forwardAttachments: false,
            sessions: [
              {
                role,
                title: "traversal attempt",
                branch: "team/traversal",
                prompt: "must not run",
              },
            ],
          },
          { sessionID: "ses_chief", agent: "chief" },
        ),
      ).rejects.toThrow(/worktree role/);

      // The attack target must survive every rejected request.
      expect(await readFile(marker, "utf8")).toBe("keep this marker");
      expect(await readFile(stateFile, "utf8")).toBe(stateBefore);
      expect(existsSync(join(project, ".oh-my-team", "worktrees"))).toBe(false);
    }
    expect(harness.calls.create).toHaveLength(0);
    expect(harness.calls.prompt).toHaveLength(0);

    // A legitimate role still uses the same tool path after the rejections.
    const result = await spawn.execute(
      {
        base: "master",
        forwardAttachments: false,
        sessions: [
          {
            role: "backend",
            title: "Backend",
            branch: "team/backend",
            prompt: "implement the feature",
          },
        ],
      },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(result.content).toContain("backend ->");
    expect(result.metadata.errors).toEqual([]);

    const worktree = join(project, ".oh-my-team", "worktrees", "backend");
    expect(existsSync(join(worktree, ".git"))).toBe(true);
    expect(harness.calls.create).toHaveLength(1);
    expect(harness.calls.prompt).toHaveLength(1);

    const saved = await readTeamState(project);
    const entry = saved.sessions.find((session) => session.role === "backend");
    expect(entry?.directory).toBe(worktree);
    expect(entry?.status).toBe("running");
    expect(await readFile(marker, "utf8")).toBe("keep this marker");
  });
});
