import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import { appendUsage, readUsage } from "../src/learning-usage.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-"));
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
      get: async () => ({
        projectID: "proj_test",
        location: { directory: projectRoot },
        agent: "chief",
        time: {},
      }),
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
}

describe("team_verify automatic harmful feedback (P2)", () => {
  it("records harmful for skills read in a failed verification", async () => {
    const project = await root();
    const agent = join(project, ".oh-my-team", "agents", "backend");
    await mkdir(join(agent, "skills", "bad-skill"), { recursive: true });
    await writeFile(join(agent, "skills", "bad-skill", "SKILL.md"), "# bad\n", "utf8");
    await writeFile(
      join(agent, "skills.json"),
      JSON.stringify({
        skills: [{ id: "bad-skill", title: "Bad", path: "skills/bad-skill/SKILL.md" }],
      }) + "\n",
      "utf8",
    );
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
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
    await appendUsage(project, "backend", {
      kind: "skill",
      id: "bad-skill",
      event: "read",
      sessionID: "ses_backend",
    });

    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "team-fake-chief");
    const result = await tools.get("verify").execute(
      { roles: ["backend"], commands: ["false"] },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(result.content).toContain("verify: issues");

    const usage = await readUsage(project, "backend");
    expect(usage.some((event) => event.id === "bad-skill" && event.event === "failure")).toBe(true);
    expect(usage.some((event) => event.id === "bad-skill" && event.event === "harmful")).toBe(true);
  });
});
