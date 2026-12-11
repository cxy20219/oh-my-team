import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  markSession,
  readTeamState,
  updateTeamState,
  writeTeamState,
  type TeamSession,
} from "@oh-my-team/core";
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

function session(role: string, sessionID: string, directory: string): TeamSession {
  return {
    role,
    title: role,
    agent: `agent-${role}`,
    branch: `team/${role}`,
    directory,
    sessionID,
    status: "running",
    current: "original work",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe("P1-2 verification: stale writers keep event updates", () => {
  it("markSession patches the latest state instead of the caller's stale snapshot", async () => {
    const project = await root();
    const initial = createTeamState(project, "master");
    initial.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, initial);

    // A tool holds this snapshot where backend is still running.
    const stale = await readTeamState(project);
    expect(stale.sessions[0]?.status).toBe("running");

    // The event path writes review through the shared mutator queue first.
    await updateTeamState(project, (state) => {
      const entry = state.sessions.find((item) => item.role === "backend")!;
      entry.status = "review";
      entry.blocker = "event: execution succeeded";
      entry.current = "event current";
      return true;
    });

    // The tool then writes from its older snapshot. Only its own field may win.
    await markSession(project, stale, "backend", { current: "tool current" });

    const saved = await readTeamState(project);
    const entry = saved.sessions.find((item) => item.role === "backend")!;
    expect(entry.status).toBe("review");
    expect(entry.blocker).toBe("event: execution succeeded");
    expect(entry.current).toBe("tool current");
    // The stale object was never mutated back into the file.
    expect(stale.sessions[0]?.status).toBe("running");
  });

  it("team_spawn does not replay its pre-event snapshot over a review update", async () => {
    const project = await root();
    const initial = createTeamState(project, "master");
    initial.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, initial);

    let releaseCreate: () => void = () => undefined;
    let markCreateStarted: () => void = () => undefined;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const createStarted = new Promise<void>((resolve) => {
      markCreateStarted = resolve;
    });

    const harness = spawnHarness(project, {
      onCreate: async (input) => {
        // team_spawn has already loaded its state snapshot here; it only
        // creates the new session after worktree and agent setup.
        if (input.title === "Frontend") {
          markCreateStarted();
          await createGate;
        }
      },
    });
    await registerTools(harness.ctx);
    const spawn = harness.tools.get("spawn");

    const spawning = spawn.execute(
      {
        base: "master",
        forwardAttachments: false,
        sessions: [
          {
            role: "frontend",
            title: "Frontend",
            branch: "team/frontend",
            prompt: "build the UI",
          },
        ],
      },
      { sessionID: "ses_chief", agent: "chief" },
    );

    await createStarted;
    // Event arrives while team_spawn still holds the old snapshot (backend
    // running) and has not executed its later sync calls.
    await updateTeamState(project, (state) => {
      const entry = state.sessions.find((item) => item.role === "backend")!;
      entry.status = "review";
      entry.blocker = "event: execution succeeded";
      entry.current = "event current";
      return true;
    });
    releaseCreate();
    const result = await spawning;

    expect(result.metadata.errors).toEqual([]);
    const saved = await readTeamState(project);
    const backend = saved.sessions.find((item) => item.role === "backend")!;
    expect(backend.status).toBe("review");
    expect(backend.blocker).toBe("event: execution succeeded");
    expect(backend.current).toBe("event current");
    const frontend = saved.sessions.find((item) => item.role === "frontend")!;
    expect(frontend.status).toBe("running");
    expect(frontend.directory).toBe(
      join(project, ".oh-my-team", "worktrees", "frontend"),
    );
  });
});
