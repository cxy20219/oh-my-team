import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  renderSessionState,
  writeTeamState,
} from "@oh-my-team/core";
import { registerMemoryTools } from "../src/memory-tools.js";
import { ensureProjectWorkspace, readEntries } from "../src/memory-store.js";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-limits-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(projectRoot: string, tools: Map<string, any>): Ctx {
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
      instructions: { entry: { put: async () => undefined } },
    },
    permission: { assert: async () => undefined },
  } as unknown as Ctx;
}

async function projectWithBackend(): Promise<string> {
  const project = await root();
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "后端开发",
    agent: "team-test-backend",
    branch: "team/backend",
    directory: join(project, ".oh-my-team", "worktrees", "backend"),
    sessionID: "ses_backend",
    status: "running",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(project, state);
  return project;
}

const CHIEF = { sessionID: "ses_chief", agent: "chief" };

describe("model-controlled text limits (SEC-07)", () => {
  it("rejects or truncates overlong mark fields while allowing the boundary", async () => {
    const project = await projectWithBackend();
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");
    const mark = tools.get("mark");

    await expect(
      mark.execute(
        { role: "backend", status: "running", current: "x".repeat(501) },
        CHIEF,
      ),
    ).rejects.toThrow(/current exceeds 500/);
    await expect(
      mark.execute(
        { role: "backend", status: "running", blocker: "x".repeat(2_001) },
        CHIEF,
      ),
    ).rejects.toThrow(/blocker exceeds 2000/);

    await expect(
      mark.execute(
        { role: "backend", status: "running", current: "x".repeat(500) },
        CHIEF,
      ),
    ).resolves.toBeTruthy();

    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "backend",
      branch: "team/backend",
      directory: join(project, ".oh-my-team", "worktrees", "backend"),
      status: "running",
      current: "x".repeat(501),
      blocker: "y".repeat(2_001),
      updatedAt: new Date().toISOString(),
    });
    const markdown = renderSessionState(state);
    expect(markdown).toContain("truncated");
    expect(markdown).not.toContain("x".repeat(501));
    expect(markdown).not.toContain("y".repeat(2_001));
  });

  it("rejects overlong memory entries and total limits that only pinned entries exceed", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const tools = new Map<string, any>();
    await registerMemoryTools(fakeCtx(project, tools), "chief");
    const remember = tools.get("remember");

    await expect(
      remember.execute({ scope: "team", text: "x".repeat(2_001) }, CHIEF),
    ).rejects.toThrow(/memory entry exceeds 2000/);

    // 4 x 2000 fills the 8000-character team limit exactly.
    for (let index = 0; index < 4; index += 1) {
      await remember.execute(
        { scope: "team", text: `${index}` + "x".repeat(1_999), pinned: true },
        CHIEF,
      );
    }
    expect(await readEntries(project, { kind: "team" })).toHaveLength(4);
    await expect(
      remember.execute({ scope: "team", text: "y", pinned: true }, CHIEF),
    ).rejects.toThrow(/memory exceeds 8000/);
    expect(await readEntries(project, { kind: "team" })).toHaveLength(4);
  });

  it("rejects oversized plan/spawn/verify arrays", async () => {
    const project = await projectWithBackend();
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");

    await expect(
      tools.get("plan").execute(
        {
          goal: "g",
          acceptance: Array.from({ length: 21 }, () => "a"),
          workstreams: [],
        },
        CHIEF,
      ),
    ).rejects.toThrow(/at most 20/);

    await expect(
      tools.get("plan").execute(
        {
          goal: "g",
          acceptance: ["a"],
          workstreams: Array.from({ length: 51 }, () => ({})),
        },
        CHIEF,
      ),
    ).rejects.toThrow(/at most 50/);

    await expect(
      tools.get("spawn").execute(
        {
          base: "main",
          sessions: Array.from({ length: 21 }, (_, index) => ({
            role: `r${index}`,
            title: `R${index}`,
            branch: `team/r${index}`,
            prompt: "x",
          })),
        },
        CHIEF,
      ),
    ).rejects.toThrow(/at most 20/);

    await expect(
      tools.get("verify").execute(
        { roles: [], commands: Array.from({ length: 51 }, () => "true") },
        CHIEF,
      ),
    ).rejects.toThrow(/at most 50/);
  });
});
