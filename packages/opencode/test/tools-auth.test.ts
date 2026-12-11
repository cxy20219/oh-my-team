import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-auth-"));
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
        model: undefined,
        time: {},
      }),
      context: async () => [],
      instructions: { entry: { put: async () => undefined } },
    },
    permission: {
      assert: async () => undefined,
      list: async () => [],
      reply: async () => undefined,
    },
  } as unknown as Ctx;
}

const WORKER = { sessionID: "ses_backend", agent: "team-fake-backend" };
const CHIEF = { sessionID: "ses_chief", agent: "chief" };

describe("team management tool authorization (SEC-02)", () => {
  it("rejects worker calls to management tools", async () => {
    const project = await root();
    await writeTeamState(project, createTeamState(project, "main"));
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");

    const cases: Array<[string, Record<string, unknown>]> = [
      ["plan", {}],
      ["spawn", {}],
      ["send", {}],
      ["mark", {}],
      ["merge", {}],
      ["cleanup", {}],
      ["verify", {}],
      ["permission", { action: "list" }],
      ["form", { action: "list" }],
      ["publish", {}],
      ["migrate", {}],
    ];
    for (const [name, input] of cases) {
      await expect(tools.get(name).execute(input, WORKER)).rejects.toThrow(
        /only available to the Chief agent/,
      );
    }
  });

  it("keeps read-only team tools available to workers", async () => {
    const project = await root();
    await writeTeamState(project, createTeamState(project, "main"));
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");

    await expect(tools.get("status").execute({}, WORKER)).resolves.toBeTruthy();
  });

  it("allows the Chief to call management tools", async () => {
    const project = await root();
    await writeTeamState(project, createTeamState(project, "main"));
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");

    await expect(
      tools.get("permission").execute({ action: "list" }, CHIEF),
    ).resolves.toBeTruthy();
  });

  it("keeps the legacy chief alias authorized after P2-4", async () => {
    const project = await root();
    await writeTeamState(project, createTeamState(project, "main"));
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "team-abc12345-chief");

    await expect(
      tools.get("permission").execute({ action: "list" }, CHIEF),
    ).resolves.toBeTruthy();
  });
});
