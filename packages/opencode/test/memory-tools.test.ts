import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerMemoryTools } from "../src/memory-tools.js";
import { ensureProjectWorkspace, readEntries } from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-tools-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(root: string, tools: Map<string, any>): Ctx {
  return {
    location: { project: { canonical: root } },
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
  } as unknown as Ctx;
}

describe("memory tools", () => {
  it("lets workers write own memory but only the Chief write team memory", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
      agent: "team-test-backend",
      sessionID: "ses_backend",
      branch: "team/backend",
      directory: project,
      status: "running",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
    const tools = new Map<string, any>();
    await registerMemoryTools(fakeCtx(project, tools), "chief");
    const remember = tools.get("remember");
    expect(remember).toBeTruthy();
    await remember.execute(
      { text: "use pnpm", scope: "own" },
      { sessionID: "ses_backend", agent: "team-test-backend" },
    );
    await expect(
      remember.execute(
        { text: "team rule", scope: "team" },
        { sessionID: "ses_backend", agent: "team-test-backend" },
      ),
    ).rejects.toThrow(/team memory is maintained by the Chief/);
    await remember.execute(
      { text: "team rule", scope: "team" },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect((await readEntries(project, { kind: "agent", role: "backend" }))[0]?.text).toBe("use pnpm");
    expect((await readEntries(project, { kind: "team" }))[0]?.text).toBe("team rule");
  });

  it("blocks every team-scope write tool for workers", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
      agent: "team-test-backend",
      sessionID: "ses_backend",
      branch: "team/backend",
      directory: project,
      status: "running",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
    const tools = new Map<string, any>();
    await registerMemoryTools(fakeCtx(project, tools), "chief");
    const worker = { sessionID: "ses_backend", agent: "team-test-backend" };

    for (const [name, input] of [
      ["forget", { id: "missing", scope: "team" }],
      ["apply", { scope: "team", ops: [] }],
      ["undo", { scope: "team" }],
      ["tidy", { scope: "team" }],
    ] as const) {
      await expect(tools.get(name).execute(input, worker)).rejects.toThrow(
        /team memory is maintained by the Chief/,
      );
    }
  });

  it("does not expose memory tools to an unknown session", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const tools = new Map<string, any>();
    await registerMemoryTools(fakeCtx(project, tools), "chief");
    await expect(
      tools.get("remember").execute(
        { text: "nope" },
        { sessionID: "ses_unknown", agent: "build" },
      ),
    ).rejects.toThrow("only available");
  });

  it("keeps the legacy chief alias able to write team memory after P2-4", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const tools = new Map<string, any>();
    await registerMemoryTools(fakeCtx(project, tools), "team-abc12345-chief");

    const result = await tools.get("remember").execute(
      { text: "legacy chief fact", scope: "team" },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(String(result.content)).toContain("team");
    const entries = await readEntries(project, { kind: "team" });
    expect(entries.some((entry) => entry.text.includes("legacy chief fact"))).toBe(true);
  });
});
