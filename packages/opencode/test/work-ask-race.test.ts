import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import type { Ctx } from "../src/state-sync.js";

const { transitionMock } = vi.hoisted(() => ({ transitionMock: vi.fn() }));

vi.mock("../src/works-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/works-store.js")>();
  return {
    ...actual,
    transitionWork: (...args: Parameters<typeof actual.transitionWork>) =>
      transitionMock(...args),
  };
});

import { registerWorkTools } from "../src/works-tools.js";
import { createWork, findWork } from "../src/works-store.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-work-ask-race-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  transitionMock.mockReset();
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function harness(project: string) {
  const tools = new Map<string, any>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const ctx = {
    location: { project: { canonical: project, id: "proj_ask_race" } },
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
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push(input);
      },
      context: async () => [],
    },
  } as unknown as Ctx;
  return { ctx, tools, prompts };
}

async function seed(project: string, status: "running" | "waiting_input"): Promise<void> {
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "backend",
    agent: "team-test-backend",
    branch: "team/backend",
    directory: "/tmp/backend",
    sessionID: "ses_backend",
    status: "running",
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
    status,
    sessionID: "ses_backend",
  });
}

const backend = { sessionID: "ses_backend", agent: "team-test-backend" };

describe("work_ask transition races", () => {
  it("does not write a question when running->waiting_input loses the race", async () => {
    const project = await root();
    await seed(project, "running");
    const run = harness(project);
    await registerWorkTools(run.ctx, "chief");
    transitionMock.mockResolvedValueOnce(undefined);

    await expect(
      run.tools.get("work_ask").execute({ question: "new question" }, backend),
    ).rejects.toThrow(/work #W1 changed; retry/);
    const work = await findWork(project, "W1");
    expect(work?.status).toBe("running");
    expect(work?.question).toBeUndefined();
    expect(run.prompts).toHaveLength(0);
  });

  it("uses expectedStatus=waiting_input for the waiting branch", async () => {
    const project = await root();
    await seed(project, "waiting_input");
    const run = harness(project);
    await registerWorkTools(run.ctx, "chief");
    transitionMock.mockImplementationOnce(async (_root, _id, _patch, options) => {
      expect(options).toEqual({ expectedStatus: "waiting_input" });
      return undefined;
    });

    await expect(
      run.tools.get("work_ask").execute({ question: "new question" }, backend),
    ).rejects.toThrow(/work #W1 changed; retry/);
    const work = await findWork(project, "W1");
    expect(work?.status).toBe("waiting_input");
    expect(run.prompts).toHaveLength(0);
  });
});
