import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-spawn-"));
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
    agent: {
      get: async () => {
        throw new Error("agent not found");
      },
      transform: async () => undefined,
    },
    session: {
      get: async () => ({
        projectID: "proj_test",
        location: { directory: projectRoot },
        model: undefined,
      }),
      context: async () => [],
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
}

describe("team spawn role validation", () => {
  it("does not delete .oh-my-team for a traversal role (SEC-01 POC)", async () => {
    const project = await root();
    await writeTeamState(project, createTeamState(project, "main"));
    const marker = join(project, ".oh-my-team", "team-marker.txt");
    await writeFile(marker, "keep this", "utf8");
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools));

    await expect(
      tools.get("spawn").execute(
        {
          base: "main",
          forwardAttachments: false,
          sessions: [
            { role: "..", title: "evil", branch: "team/evil", prompt: "x" },
          ],
        },
        { sessionID: "ses_chief", agent: "chief" },
      ),
    ).rejects.toThrow(/worktree role/);

    expect(await readFile(marker, "utf8")).toBe("keep this");
  });
});
