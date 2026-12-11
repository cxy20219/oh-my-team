import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-live-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(projectRoot: string, tools: Map<string, any>, sessionInfo: unknown): Ctx {
  return {
    location: { project: { canonical: projectRoot, id: "proj_test" } },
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
      get: async () => sessionInfo,
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
}

async function stateWithWorker(project: string, promptedAt: string, updatedAt: string) {
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "后端开发",
    agent: "team-fake-backend",
    branch: "team/backend",
    directory: project,
    sessionID: "ses_backend",
    status: "running",
    current: "work",
    blocker: "",
    promptedAt,
    updatedAt,
  });
  await writeTeamState(project, state);
}

describe("live worker status", () => {
  it("marks a busy worker as running, not stale", async () => {
    const project = await root();
    const now = Date.now();
    await stateWithWorker(
      project,
      new Date(now - 60_000).toISOString(),
      new Date(now - 10 * 60_000).toISOString(),
    );
    const tools = new Map<string, any>();
    const ctx = fakeCtx(project, tools, {
      projectID: "proj_test",
      location: { directory: project },
      agent: "team-fake-backend",
      time: { busy: now, idle: now - 30_000 },
    });
    await registerTools(ctx, "chief");
    const result = await tools.get("status").execute({ role: "backend" }, { sessionID: "ses_chief" });
    expect(result.content).toContain("live=running");
    expect(result.content).toContain("running=true");
    expect(result.content).toContain("stale=false");
  });

  it("only marks stale when not running and the state is old", async () => {
    const project = await root();
    const now = Date.now();
    await stateWithWorker(
      project,
      new Date(now - 10 * 60_000).toISOString(),
      new Date(now - 10 * 60_000).toISOString(),
    );
    const tools = new Map<string, any>();
    const ctx = fakeCtx(project, tools, {
      projectID: "proj_test",
      location: { directory: project },
      agent: "team-fake-backend",
      time: { idle: now },
    });
    await registerTools(ctx, "chief");
    const result = await tools.get("status").execute({ role: "backend" }, { sessionID: "ses_chief" });
    expect(result.content).toContain("live=idle");
    expect(result.content).toContain("running=false");
    expect(result.content).toContain("stale=true");
  });
});
