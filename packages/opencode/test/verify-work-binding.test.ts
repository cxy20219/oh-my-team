import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import { createWork, findWork } from "../src/works-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-work-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(projectRoot: string, tools: Map<string, any>): Ctx {
  return {
    location: { project: { canonical: projectRoot, id: "proj_verify_work" } },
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
        projectID: "proj_verify_work",
        location: { directory: projectRoot },
        agent: "chief",
        time: {},
      }),
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
}

const chief = { sessionID: "ses_chief", agent: "chief" };

async function seed(project: string): Promise<void> {
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "后端开发",
    agent: "team-test-backend",
    branch: "team/backend",
    directory: project,
    sessionID: "ses_backend",
    status: "review",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  state.managerSessionID = "ses_chief";
  await writeTeamState(project, state);
  await createWork(project, {
    fromRole: "chief",
    toRole: "backend",
    goal: "Implement the API",
    background: "Contract agreed",
    acceptance: "Tests pass",
    status: "review",
    sessionID: "ses_backend",
  });
}

describe("team_verify work binding", () => {
  it("writes a verify note without changing Work status", async () => {
    const project = await root();
    await seed(project);
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");

    const ok = await tools.get("verify").execute(
      { workId: "W1", commands: ["true"] },
      chief,
    );
    expect(ok.content).toContain("bound to #W1");
    let work = await findWork(project, "W1");
    expect(work?.status).toBe("review");
    expect(work?.notes?.at(-1)?.text).toBe("verify ok (1 command(s))");
    expect(work?.notes?.at(-1)?.fromRole).toBe("chief");

    const failed = await tools.get("verify").execute(
      { workId: "W1", commands: ["false"] },
      chief,
    );
    expect(failed.content).toContain("verify: issues");
    work = await findWork(project, "W1");
    expect(work?.status).toBe("review");
    expect(work?.notes?.at(-1)?.text).toContain("verify failed:");
  });

  it("rejects unknown work ids and role mismatches", async () => {
    const project = await root();
    await seed(project);
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");

    await expect(
      tools.get("verify").execute({ workId: "W99", commands: ["true"] }, chief),
    ).rejects.toThrow(/work not found/);
    await expect(
      tools.get("verify").execute(
        { workId: "W1", roles: ["frontend"], commands: ["true"] },
        chief,
      ),
    ).rejects.toThrow(/roles must include backend/);
  });

  it("rejects terminal Work states", async () => {
    const project = await root();
    await seed(project);
    for (const status of ["done", "cancelled"] as const) {
      await createWork(project, {
        fromRole: "chief",
        toRole: "backend",
        goal: `${status} work`,
        background: "b",
        acceptance: "a",
        status,
        sessionID: "ses_backend",
      });
    }
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");
    for (const ref of ["W2", "W3"]) {
      await expect(
        tools.get("verify").execute({ workId: ref, commands: ["true"] }, chief),
      ).rejects.toThrow(/verify requires running\/waiting_input\/review/);
    }
  });
});
