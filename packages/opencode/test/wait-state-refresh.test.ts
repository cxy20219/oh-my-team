import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  readTeamState,
  writeTeamState,
  type TeamSession,
} from "@oh-my-team/core";
import { registerTools, WAIT_DEFAULT_TIMEOUT_MS } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const CHIEF = { sessionID: "ses_chief", agent: "chief" };

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-wait-refresh-"));
  roots.push(value);
  return value;
}

function session(role: string, sessionID: string): TeamSession {
  return {
    role,
    title: role,
    agent: `team-test-${role}`,
    branch: `team/${role}`,
    directory: `/tmp/${role}`,
    sessionID,
    status: "running",
    current: "work",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function harness(project: string) {
  const tools = new Map<string, any>();
  const ctx = {
    location: { project: { canonical: project, id: "proj_test" } },
    options: {},
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        projectID: "proj_test",
        location: { directory: project },
        agent: "team-test-backend",
        model: undefined,
        time: { busy: Date.now() },
        outcome: undefined,
        sessionID,
      }),
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
  return { ctx, tools };
}

async function stateWith(project: string, sessions: TeamSession[]): Promise<void> {
  const state = createTeamState(project, "master");
  state.sessions.push(...sessions);
  await writeTeamState(project, state);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("team_wait state refresh", () => {
  it("defaults to a 10 minute timeout", () => {
    expect(WAIT_DEFAULT_TIMEOUT_MS).toBe(600_000);
  });

  it("returns early when a selected role becomes blocked during the wait", async () => {
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend"), session("frontend", "ses_frontend")]);
    const run = harness(project);
    await registerTools(run.ctx, "chief");

    const waiting = run.tools.get("wait").execute(
      { roles: ["backend", "frontend"], timeoutMs: 2_000, pollMs: 25 },
      CHIEF,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    const state = await readTeamState(project);
    const backend = state.sessions.find((item) => item.role === "backend")!;
    backend.status = "blocked";
    backend.blocker = "permission pending";
    await writeTeamState(project, state);

    const result = await waiting;
    expect(result.content).toContain("wait: blocked");
    expect(result.content).toContain("backend: blocked (permission pending)");
    expect(result.metadata).toMatchObject({ timedOut: false, blocked: true, blockedRole: "backend" });
  });

  it("sees a done status written after the wait starts", async () => {
    const project = await root();
    await stateWith(project, [session("backend", "ses_backend")]);
    const run = harness(project);
    await registerTools(run.ctx, "chief");

    const waiting = run.tools.get("wait").execute(
      { roles: ["backend"], timeoutMs: 2_000, pollMs: 25 },
      CHIEF,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    const state = await readTeamState(project);
    state.sessions[0]!.status = "done";
    await writeTeamState(project, state);

    const result = await waiting;
    expect(result.content).toContain("wait: done");
    expect(result.content).toContain("backend: final status=done");
    expect(result.metadata).toMatchObject({ timedOut: false, blocked: false });
  });
});
