import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, readTeamState, writeTeamState } from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-auth-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

interface Harness {
  ctx: Ctx;
  tools: Map<string, any>;
  calls: {
    create: number;
    prompt: number;
    move: number;
    permissionAssert: number;
    permissionList: number;
    permissionReply: number;
  };
}

function harness(projectRoot: string): Harness {
  const tools = new Map<string, any>();
  const calls = {
    create: 0,
    prompt: 0,
    move: 0,
    permissionAssert: 0,
    permissionList: 0,
    permissionReply: 0,
  };
  const sessions: Record<string, any> = {
    ses_backend: {
      id: "ses_backend",
      projectID: "proj_verify",
      agent: "team-fake-backend",
      location: { directory: projectRoot },
      time: {},
      outcome: "stop",
    },
    ses_chief: {
      id: "ses_chief",
      projectID: "proj_verify",
      agent: "chief",
      location: { directory: projectRoot },
      time: {},
      outcome: "stop",
    },
  };

  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_verify" } },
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
      transform: async (callback: (editor: any) => void) => {
        callback({ update: () => undefined });
      },
    },
    permission: {
      assert: async () => {
        calls.permissionAssert += 1;
      },
      list: async () => {
        calls.permissionList += 1;
        return [];
      },
      reply: async () => {
        calls.permissionReply += 1;
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = sessions[sessionID];
        if (!info) throw new Error(`session not found: ${sessionID}`);
        return info;
      },
      context: async () => [
        { id: "msg_1", type: "user", text: "status please" },
        { id: "msg_2", type: "assistant", content: [{ type: "text", text: "worker summary" }] },
      ],
      create: async () => {
        calls.create += 1;
        return { id: `ses_created_${calls.create}` };
      },
      prompt: async () => {
        calls.prompt += 1;
      },
      move: async () => {
        calls.move += 1;
      },
      update: async () => undefined,
      switchAgent: async () => undefined,
      switchModel: async () => undefined,
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;

  return { ctx, tools, calls };
}

async function stateWith(
  projectRoot: string,
  status: "running" | "done",
): Promise<void> {
  const state = createTeamState(projectRoot, "main");
  state.sessions.push({
    role: "backend",
    title: "Backend",
    agent: "team-fake-backend",
    branch: "team/backend",
    directory: projectRoot,
    sessionID: "ses_backend",
    status,
    current: "work",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(projectRoot, state);
}

const WORKER = { sessionID: "ses_backend", agent: "team-fake-backend" };
const CHIEF = { sessionID: "ses_chief", agent: "chief" };

describe("batch A verification: SEC-02 management tool authorization", () => {
  it("rejects every worker management call before side effects", async () => {
    const project = await root();
    await stateWith(project, "running");
    const stateFile = join(project, ".oh-my-team", "state.json");
    const stateBefore = await readFile(stateFile, "utf8");
    const sentinelDir = join(project, ".oh-my-team", "worktrees", "backend");
    await mkdir(sentinelDir, { recursive: true });
    const sentinel = join(sentinelDir, "uncommitted.txt");
    await writeFile(sentinel, "must survive", "utf8");

    const run = harness(project);
    await registerTools(run.ctx);

    const cases: Array<{ name: string; input: Record<string, unknown> }> = [
      {
        name: "spawn",
        input: {
          base: "main",
          sessions: [
            { role: "evil", title: "bad", branch: "team/evil", prompt: "pwn" },
          ],
        },
      },
      { name: "verify", input: { roles: ["backend"], commands: ["touch pwned.txt"] } },
      {
        name: "permission",
        input: {
          action: "reply",
          role: "backend",
          requestID: "per_self",
          decision: "always",
        },
      },
      { name: "mark", input: { role: "backend", status: "done" } },
      { name: "merge", input: { order: ["backend"] } },
      { name: "cleanup", input: { roles: ["backend"], force: true, deleteBranches: true } },
    ];

    for (const item of cases) {
      await expect(run.tools.get(item.name).execute(item.input, WORKER)).rejects.toThrow(
        /only available to the Chief agent/,
      );
    }

    expect(run.calls.create).toBe(0);
    expect(run.calls.prompt).toBe(0);
    expect(run.calls.move).toBe(0);
    expect(run.calls.permissionAssert).toBe(0);
    expect(run.calls.permissionReply).toBe(0);
    expect(existsSync(join(project, "pwned.txt"))).toBe(false);
    expect(await readFile(sentinel, "utf8")).toBe("must survive");
    expect(await readFile(stateFile, "utf8")).toBe(stateBefore);
    expect((await readTeamState(project)).sessions[0]?.status).toBe("running");
  });

  it("keeps status, collect and wait available to workers", async () => {
    const project = await root();
    await stateWith(project, "done");
    const run = harness(project);
    await registerTools(run.ctx);

    const status = await run.tools.get("status").execute({}, WORKER);
    expect(status.content).toContain("backend");
    expect(status.content).toContain("state=done");

    const collected = await run.tools.get("collect").execute({ roles: ["backend"] }, WORKER);
    expect(collected.content).toContain("worker summary");

    const waited = await run.tools.get("wait").execute(
      { roles: ["backend"], timeoutMs: 1_000, pollMs: 250 },
      WORKER,
    );
    expect(waited.content).toContain("wait: done");
    expect(waited.content).toContain("backend");
  });

  it("allows the Chief to run management tools", async () => {
    const project = await root();
    await stateWith(project, "running");
    const run = harness(project);
    await registerTools(run.ctx);

    const marked = await run.tools.get("mark").execute(
      { role: "backend", status: "review" },
      CHIEF,
    );
    expect(marked.content).toContain("marked: backend -> review");
    expect((await readTeamState(project)).sessions[0]?.status).toBe("review");

    const permissions = await run.tools.get("permission").execute({ action: "list" }, CHIEF);
    expect(permissions.content).toContain("permission: none pending");
    expect(run.calls.permissionList).toBe(1);

    const verified = await run.tools.get("verify").execute(
      { roles: ["backend"], commands: ["true"] },
      CHIEF,
    );
    expect(verified.content).toContain("verify: ok");
    expect(run.calls.permissionAssert).toBe(0);
  });

  it("uses the configured chief agent id instead of the literal 'chief'", async () => {
    const project = await root();
    await stateWith(project, "running");
    const run = harness(project);
    await registerTools(run.ctx, "team-fake-chief");

    await expect(
      run.tools.get("mark").execute({ role: "backend", status: "done" }, { sessionID: "ses_chief", agent: "chief" }),
    ).rejects.toThrow(/only available to the Chief agent \(team-fake-chief\)/);

    const marked = await run.tools.get("mark").execute(
      { role: "backend", status: "review" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(marked.content).toContain("marked: backend -> review");
  });
});
