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
  it("lets workers write own memory and read team memory, but not write team memory", async () => {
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

    await tools.get("remember").execute({ text: "use pnpm", scope: "own" }, worker);
    await expect(
      tools.get("remember").execute({ text: "worker team rule", scope: "team" }, worker),
    ).rejects.toThrow(/team memory is maintained by the Chief/);
    await tools.get("remember").execute(
      { text: "chief team rule", scope: "team" },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect((await readEntries(project, { kind: "agent", role: "backend" }))[0]?.text).toBe("use pnpm");
    expect((await readEntries(project, { kind: "team" })).map((entry) => entry.text)).toEqual([
      "chief team rule",
    ]);
    const recalled = await tools.get("recall").execute({ scope: "team" }, worker);
    expect(recalled.content).toContain("chief team rule");
  });

  it("keeps every team memory write and maintenance Chief-only", async () => {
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

    await tools.get("remember").execute(
      { text: "chief entry", scope: "team" },
      { sessionID: "ses_chief", agent: "chief" },
    );
    const team = await readEntries(project, { kind: "team" });
    const chiefEntry = team.find((entry) => entry.text === "chief entry")!;

    await expect(
      tools.get("forget").execute({ id: chiefEntry.id, scope: "team" }, worker),
    ).rejects.toThrow(/team memory is maintained by the Chief/);

    for (const [name, input] of [
      ["remember", { text: "worker team fact", scope: "team" }],
      ["forget", { id: chiefEntry.id, scope: "team" }],
      ["apply", { scope: "team", ops: [] }],
      ["undo", { scope: "team" }],
      ["tidy", { scope: "team" }],
    ] as const) {
      await expect(tools.get(name).execute(input, worker)).rejects.toThrow(
        /team memory is maintained by the Chief/,
      );
    }

    await tools.get("remember").execute({ text: "worker own fact", scope: "own" }, worker);
    const own = await readEntries(project, { kind: "agent", role: "backend" });
    await tools.get("forget").execute({ id: own[0]!.id, scope: "own" }, worker);
    expect(await readEntries(project, { kind: "agent", role: "backend" })).toEqual([]);
    expect((await readEntries(project, { kind: "team" })).map((entry) => entry.text)).toEqual([
      "chief entry",
    ]);
  });

  it("shows archive reason and timestamp in recall", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const tools = new Map<string, any>();
    await registerMemoryTools(fakeCtx(project, tools), "chief");
    const chief = { sessionID: "ses_chief", agent: "chief" };
    await tools.get("remember").execute({ text: "archive me", scope: "team" }, chief);
    const entry = (await readEntries(project, { kind: "team" }))[0]!;
    await tools.get("forget").execute({ id: entry.id, scope: "team" }, chief);
    const recalled = await tools.get("recall").execute(
      { scope: "team", includeArchive: true },
      chief,
    );
    expect(recalled.content).toContain("archive:");
    expect(recalled.content).toContain("archive me");
    expect(recalled.content).toContain("reason: forget");
    expect(recalled.content).toContain("archived ");
  });

  it("stores, filters and reports topics", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const tools = new Map<string, any>();
    await registerMemoryTools(fakeCtx(project, tools), "chief");
    const chief = { sessionID: "ses_chief", agent: "chief" };

    await tools.get("remember").execute(
      { text: "window seats on flights", scope: "team", topic: "travel" },
      chief,
    );
    await tools.get("remember").execute(
      { text: "resident fact", scope: "team" },
      chief,
    );
    const usage = await tools.get("usage").execute({}, chief);
    expect(usage.content).toContain("team topics: 1/40");
    expect(usage.content).toContain("max 16000/topic");

    const topical = await tools.get("recall").execute(
      { scope: "team", topic: "travel" },
      chief,
    );
    expect(topical.content).toContain("(topic: travel)");
    expect(topical.content).toContain("window seats");
    expect(topical.content).not.toContain("resident fact");

    const resident = await tools.get("recall").execute(
      { scope: "team", topic: "" },
      chief,
    );
    expect(resident.content).toContain("resident fact");
    expect(resident.content).not.toContain("window seats");

    const residentEntry = (await readEntries(project, { kind: "team" })).find(
      (entry) => entry.text === "resident fact",
    )!;
    await tools.get("apply").execute(
      { scope: "team", ops: [{ op: "update", id: residentEntry.id, topic: "projects" }] },
      chief,
    );
    const moved = await tools.get("recall").execute(
      { scope: "team", topic: "projects" },
      chief,
    );
    expect(moved.content).toContain("resident fact");
    expect(moved.content).toContain("(topic: projects)");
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
