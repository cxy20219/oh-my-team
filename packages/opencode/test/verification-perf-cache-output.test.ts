import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  readTeamState,
  writeTeamState,
} from "@oh-my-team/core";
import { ensureRoleSessions } from "../src/cross-device.js";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  invalidateProjectWorkspaceCache,
  memoryPaths,
} from "../src/memory-store.js";
import { ensureProjectInfo, upsertProjectRole } from "../src/project-store.js";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";
import { makeGitProject } from "./verification-support.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const originalPath = process.env.PATH;
// Acceptance value from the perf design, not the implementation constant.
const OUTPUT_LIMIT = 24_000;

async function root(): Promise<string> {
  const value = await makeGitProject();
  roots.push(value);
  return value;
}

async function plainRoot(): Promise<string> {
  const value = await makeGitProject();
  roots.push(value);
  return value;
}

async function git(directory: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", directory, ...args], {
    encoding: "utf8",
  });
  return result.stdout.trim();
}

afterEach(async () => {
  process.env.PATH = originalPath;
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("line A verification: PERF-01 cache and recovery", () => {
  it("uses the workspace fast path but still detects corrupt state and missing files", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "master");
    const stateFile = join(project, ".oh-my-team", "state.json");
    const before = await stat(stateFile);

    // Fast path: no managed file is missing and the state mtime is unchanged.
    await ensureProjectWorkspace(project, "master");
    expect((await stat(stateFile)).mtimeMs).toBe(before.mtimeMs);

    // A changed mtime with corrupt content must invalidate and rethrow.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(stateFile, "{broken", "utf8");
    await expect(ensureProjectWorkspace(project, "master")).rejects.toThrow();

    // Restoring a valid state recovers the hot path.
    await writeTeamState(project, createTeamState(project, "master"));
    await expect(ensureProjectWorkspace(project, "master")).resolves.toBe(false);

    // A missing managed file forces the full setup and recreates it.
    const teamFile = memoryPaths(project).team;
    await rm(teamFile, { force: true });
    await ensureProjectWorkspace(project, "master");
    expect(existsSync(teamFile)).toBe(true);
  });

  it("does not spawn git on the cached hot path and reruns after invalidation", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "master");
    const fakeBin = join(project, "fake-bin");
    const counter = join(project, "git-calls.txt");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(fakeBin, { recursive: true }));
    await writeFile(
      join(fakeBin, "git"),
      `#!/bin/sh\necho call >> "${counter}"\nexit 1\n`,
      { mode: 0o755 },
    );
    process.env.PATH = fakeBin;

    await ensureProjectWorkspace(project, "master");
    expect(existsSync(counter)).toBe(false);

    invalidateProjectWorkspaceCache(project);
    await ensureProjectWorkspace(project, "master");
    expect(existsSync(counter)).toBe(true);
  });

  it("recreates a missing prompt after the agent workspace cache fast path", async () => {
    const project = await plainRoot();
    await ensureProjectWorkspace(project, "master");
    await ensureAgentWorkspace(project, "backend");
    const prompt = join(project, ".oh-my-team", "agents", "backend", "prompt.md");
    expect(existsSync(prompt)).toBe(true);
    await rm(prompt, { force: true });

    await ensureAgentWorkspace(project, "backend");
    expect(existsSync(prompt)).toBe(true);
  });

  it("skips agent RPC on a cached role bootstrap and re-runs when bindings change", async () => {
    const project = await plainRoot();
    await ensureProjectWorkspace(project, "main");
    await upsertProjectRole(project, "backend", "Backend");
    await ensureProjectInfo(project);
    const state = createTeamState(project, "main");
    await writeTeamState(project, state);
    const sessions = new Map<string, any>();
    let agentGets = 0;
    let next = 0;
    const ctx = {
      location: { project: { canonical: project, id: "proj_verify" } },
      agent: {
        get: async () => {
          agentGets += 1;
          throw new Error("agent not found");
        },
        transform: async (callback: (editor: any) => void) => {
          callback({ update: () => undefined });
        },
      },
      session: {
        create: async (input: Record<string, any>) => {
          const id = `ses_created_${++next}`;
          const info = {
            id,
            projectID: "proj_verify",
            agent: input.agent,
            location: input.location ?? { directory: project },
            model: input.model,
            time: {},
          };
          sessions.set(id, info);
          return info;
        },
        get: async ({ sessionID }: { sessionID: string }) => {
          const info = sessions.get(sessionID);
          if (!info) throw new Error("missing");
          return info;
        },
        switchAgent: async () => undefined,
        prompt: async () => undefined,
      },
    } as unknown as Ctx;

    await ensureRoleSessions(ctx, project, "chief");
    expect(agentGets).toBeGreaterThan(0);
    const afterFirst = agentGets;

    await ensureRoleSessions(ctx, project, "chief");
    expect(agentGets).toBe(afterFirst);

    const saved = await readTeamState(project);
    saved.sessions[0]!.sessionID = "ses_changed";
    await writeTeamState(project, saved);
    await ensureRoleSessions(ctx, project, "chief");
    expect(agentGets).toBeGreaterThan(afterFirst);
  });
});

describe("line A verification: PERF-02 bounded collect/report", () => {
  function fakeCtx(
    project: string,
    messages: unknown[],
    tools: Map<string, any>,
    counts: { contextCalls: number },
  ): Ctx {
    return {
      location: { project: { canonical: project, id: "proj_verify" } },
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
        get: async () => ({
          projectID: "proj_verify",
          location: { directory: project },
          agent: "team-verify-backend",
          time: {},
          model: undefined,
        }),
        context: async () => {
          counts.contextCalls += 1;
          return messages;
        },
        instructions: { entry: { put: async () => undefined } },
      },
      permission: { assert: async () => undefined },
    } as unknown as Ctx;
  }

  async function stateWith(project: string, base: string): Promise<void> {
    const state = createTeamState(project, base);
    state.sessions.push({
      role: "backend",
      title: "Backend",
      agent: "team-verify-backend",
      branch: "master",
      directory: project,
      sessionID: "ses_backend",
      status: "done",
      current: "work",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
  }

  it("records a cold-cache assistant snapshot and reuses it on the next collect", async () => {
    const project = await root();
    const base = await git(project, ["rev-parse", "HEAD"]);
    await stateWith(project, base);
    const counts = { contextCalls: 0 };
    const tools = new Map<string, any>();
    const ctx = fakeCtx(
      project,
      [
        {
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text: "x".repeat(50_000) }],
        },
      ],
      tools,
      counts,
    );
    await registerTools(ctx, "chief");

    const first = await tools.get("collect").execute(
      { roles: ["backend"], maxChars: 1_000 },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(counts.contextCalls).toBe(1);
    expect(first.content).toContain("truncated");
    expect(first.content.length).toBeLessThanOrEqual(OUTPUT_LIMIT + 300);

    ctx.session.context = async () => {
      throw new Error("must use the recorded snapshot");
    };
    const second = await tools.get("collect").execute(
      { roles: ["backend"], maxChars: 1_000 },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(second.content).toContain("x".repeat(100));
    expect(second.content).toContain("truncated");
  });

  it("caps report output and diffstat for a wide change", async () => {
    const project = await root();
    const base = await git(project, ["rev-parse", "HEAD"]);
    for (let index = 0; index < 120; index += 1) {
      await writeFile(join(project, `wide-${index}.txt`), "wide\n", "utf8");
    }
    await git(project, ["add", "."]);
    await git(project, ["commit", "-m", "wide change"]);
    await stateWith(project, base);
    const tools = new Map<string, any>();
    const counts = { contextCalls: 0 };
    const ctx = fakeCtx(project, [], tools, counts);
    await registerTools(ctx, "chief");

    const result = await tools.get("report").execute(
      { roles: ["backend"] },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(result.content).toContain("| backend |");
    expect(result.content.length).toBeLessThanOrEqual(OUTPUT_LIMIT + 300);
    expect(result.content).toContain("truncated");
  });
});
