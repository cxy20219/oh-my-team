import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { TOOL_OUTPUT_MAX_CHARS } from "../src/bounded-output.js";
import {
  forgetAssistantSnapshot,
  recordAssistantSnapshot,
} from "../src/session-latest.js";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", root, ...args], { encoding: "utf8" });
  return result.stdout.trim();
}

async function gitProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-output-"));
  roots.push(root);
  await git(root, ["init", "-b", "master"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(join(root, "README.md"), "base\n", "utf8");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "init"]);
  return root;
}

function fakeCtx(
  projectRoot: string,
  messages: unknown[],
  tools: Map<string, any>,
): Ctx {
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
      get: async () => ({
        projectID: "proj_test",
        location: { directory: projectRoot },
        agent: "agent-backend",
        time: {},
        model: undefined,
      }),
      context: async () => messages,
      instructions: { entry: { put: async () => undefined } },
    },
    permission: { assert: async () => undefined },
  } as unknown as Ctx;
}

async function stateWithSession(project: string, base: string): Promise<void> {
  const state = createTeamState(project, base);
  state.sessions.push({
    role: "backend",
    title: "后端开发",
    agent: "agent-backend",
    branch: "master",
    directory: project,
    sessionID: "ses_backend",
    status: "review",
    current: "work",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(project, state);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("bounded collect/report output (PERF-02)", () => {
  it("uses the recorded latest assistant instead of reloading full history", async () => {
    const project = await gitProject();
    await stateWithSession(project, "master");
    recordAssistantSnapshot("ses_backend", [
      {
        type: "assistant",
        finish: "stop",
        content: [
          { type: "text", text: "cached worker summary" },
          { type: "tool", name: "bash", state: { status: "completed" } },
        ],
      },
    ]);
    const tools = new Map<string, any>();
    const ctx = fakeCtx(project, [], tools);
    const context = ctx.session.context;
    ctx.session.context = async () => {
      throw new Error("collect must not load the full history when cached");
    };
    await registerTools(ctx, "chief");

    const result = await tools.get("collect").execute({ roles: ["backend"] }, {
      sessionID: "ses_chief",
      agent: "chief",
    });
    expect(result.content).toContain("cached worker summary");
    expect(result.content).toContain("bash:completed");
    ctx.session.context = context;
  });

  it("caps assistant text, recent commits, diffstat and total output", async () => {
    forgetAssistantSnapshot("ses_backend");
    const project = await gitProject();
    const base = await git(project, ["rev-parse", "HEAD"]);
    for (let index = 0; index < 30; index += 1) {
      await writeFile(join(project, `commit-${index}.txt`), `${index}\n`, "utf8");
      await git(project, ["add", "."]);
      await git(project, ["commit", "-m", `commit ${index}`]);
    }
    for (let index = 0; index < 120; index += 1) {
      await writeFile(join(project, `wide-${index}.txt`), "wide\n", "utf8");
    }
    await git(project, ["add", "."]);
    await git(project, ["commit", "-m", "wide change"]);
    await stateWithSession(project, base);

    const huge = "x".repeat(50_000);
    const tools = new Map<string, any>();
    const ctx = fakeCtx(
      project,
      [
        {
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text: huge }],
        },
      ],
      tools,
    );
    await registerTools(ctx, "chief");

    const collected = await tools.get("collect").execute(
      { roles: ["backend"], maxChars: 1_000 },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(collected.content).toContain("truncated");
    expect(collected.content).toContain("recent:");
    expect(collected.content).toContain("commits: 31 total");
    expect(collected.content.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_CHARS + 200);

    const reported = await tools.get("report").execute(
      { roles: ["backend"] },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(reported.content).toContain("truncated");
    expect(reported.content).toContain("| backend |");
    expect(reported.content.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_CHARS + 200);
  }, 30_000);
});
