import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, ensureGitExclude, writeTeamState, type TeamSession } from "@oh-my-team/core";
import { registerTools } from "../src/tools.js";
import { saveAndPublish, type Ctx } from "../src/state-sync.js";
import { recordAssistantSnapshot } from "../src/session-latest.js";
import { makeGitProject, spawnHarness } from "./verification-support.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-tool-output-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function session(
  role: string,
  sessionID: string,
  directory: string,
  overrides: Partial<TeamSession> = {},
): TeamSession {
  return {
    role,
    title: role,
    agent: `team-test-${role}`,
    branch: "master",
    directory,
    sessionID,
    status: "running",
    current: "work",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function harness(projectRoot: string) {
  const tools = new Map<string, any>();
  const puts: Array<{ sessionID: string; key: string; value: string }> = [];
  const prompts: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, any>();
  sessions.set("ses_chief", {
    projectID: "proj_token",
    agent: "chief",
    location: { directory: projectRoot },
    time: {},
  });
  sessions.set("ses_backend", {
    projectID: "proj_token",
    agent: "team-test-backend",
    location: { directory: projectRoot },
    time: {},
  });
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_token" } },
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
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = sessions.get(sessionID);
        if (!info) throw new Error(`session not found: ${sessionID}`);
        return info;
      },
      prompt: async (input: Record<string, unknown>) => {
        prompts.push(input);
      },
      move: async () => undefined,
      context: async () => [],
      instructions: {
        entry: {
          put: async (input: { sessionID: string; key: string; value: string }) => {
            puts.push(input);
          },
        },
      },
    },
    agent: {
      get: async () => {
        throw new Error("agent not found");
      },
      transform: async () => undefined,
    },
    permission: {
      assert: async () => undefined,
      list: async () => [],
      reply: async () => undefined,
    },
  } as unknown as Ctx;
  return { ctx, tools, puts, sessions, prompts };
}

const CHIEF = { sessionID: "ses_chief", agent: "chief" };

describe("tool results stay compact", () => {
  it("does not echo the full state table from mark/send/verify/publish", async () => {
    const project = await root();
    const state = createTeamState(project, "master");
    state.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, state);

    const run = harness(project);
    await registerTools(run.ctx);
    const cases: Array<{ name: string; input: Record<string, unknown> }> = [
      { name: "mark", input: { role: "backend", status: "review" } },
      { name: "verify", input: { roles: ["backend"], commands: ["true"] } },
      { name: "send", input: { role: "backend", text: "continue" } },
      { name: "publish", input: {} },
    ];
    for (const item of cases) {
      const result = await run.tools.get(item.name).execute(item.input, CHIEF);
      expect(result.content).not.toContain("# Team State");
      expect(result.content).not.toContain("| sessionID |");
      expect(result.content).toContain("state: 1 session(s)");
    }
  });

  it("does not echo the full state table from merge and cleanup", async () => {
    const project = await makeGitProject();
    roots.push(project);
    await ensureGitExclude(project);
    const state = createTeamState(project, "master");
    state.sessions.push(
      session("backend", "ses_backend", project, { status: "review" }),
    );
    await writeTeamState(project, state);

    const run = harness(project);
    await registerTools(run.ctx);

    const merged = await run.tools.get("merge").execute(
      { order: ["backend"] },
      CHIEF,
    );
    expect(merged.content).not.toContain("# Team State");
    expect(merged.content).toContain("merge: ok");
    expect(merged.content).toContain("state: 1 session(s)");

    const cleaned = await run.tools.get("cleanup").execute(
      { roles: ["backend"], force: true },
      CHIEF,
    );
    expect(cleaned.content).not.toContain("# Team State");
    expect(cleaned.content).toContain("cleanup: ok");
    expect(cleaned.content).toContain("state: 1 session(s)");
  });

  it("adds a compact attachment header without the user request", async () => {
    const project = await root();
    const state = createTeamState(project, "master");
    state.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, state);

    const run = harness(project);
    (run.ctx.session as unknown as {
      context: (input: { sessionID: string }) => Promise<unknown[]>;
    }).context = async () => [
      {
        type: "user",
        text: "授权为什么弹两次，把第二次弹窗去掉可以吗",
        files: [
          {
            data: "aGVsbG8=",
            mime: "image/png",
            source: { type: "inline" },
            name: "image.png",
          },
        ],
      },
      { type: "assistant", text: "两个弹窗职责不同，不建议直接删除原生弹窗。" },
    ];
    await registerTools(run.ctx);

    await run.tools.get("send").execute(
      { role: "backend", text: "请评估并给方案", forwardAttachments: true },
      CHIEF,
    );
    expect(run.prompts).toHaveLength(1);
    const text = String(run.prompts[0]?.text ?? "");
    expect(text).toContain("附件转发（来自 Chief）");
    expect(text).toContain("附件：image.png");
    expect(text).not.toContain("用户原始请求");
    expect(text).not.toContain("Chief 的分析");
    expect(text).toContain("请评估并给方案");
    expect(run.prompts[0]?.files).toHaveLength(1);
  });

  it("auto-forwards the latest message and binds named attachments", async () => {
    const project = await root();
    const state = createTeamState(project, "master");
    state.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, state);

    const run = harness(project);
    (run.ctx.session as unknown as {
      context: (input: { sessionID: string }) => Promise<unknown[]>;
    }).context = async () => [
      {
        type: "user",
        text: "old task",
        files: [
          { data: "b2xk", mime: "image/png", source: { type: "inline" }, name: "old.png" },
        ],
      },
      { type: "assistant", text: "old done" },
      {
        type: "user",
        text: "new task",
        files: [
          { data: "bmV3", mime: "image/png", source: { type: "inline" }, name: "new.png" },
        ],
      },
    ];
    await registerTools(run.ctx);

    const auto = await run.tools.get("send").execute(
      { role: "backend", text: "handle the new task" },
      CHIEF,
    );
    expect(auto.content).toContain("attachments: new.png");
    expect(String(run.prompts[0]?.text ?? "")).toContain("new.png");
    expect(String(run.prompts[0]?.text ?? "")).not.toContain("old.png");

    run.prompts.length = 0;
    const named = await run.tools.get("send").execute(
      { role: "backend", text: "handle the old task", attachmentNames: ["old.png"] },
      CHIEF,
    );
    expect(named.content).toContain("attachments: old.png");
    expect(String(run.prompts[0]?.text ?? "")).toContain("old.png");
    expect(String(run.prompts[0]?.text ?? "")).not.toContain("new.png");
  });

  it("does not echo the full state table from spawn", async () => {
    const project = await makeGitProject();
    roots.push(project);
    await writeTeamState(project, createTeamState(project, "master"));

    const run = spawnHarness(project);
    await registerTools(run.ctx);
    const spawned = await run.tools.get("spawn").execute(
      {
        base: "master",
        forwardAttachments: false,
        sessions: [
          {
            role: "backend",
            title: "Backend",
            branch: "team/backend",
            prompt: "do the work",
          },
        ],
      },
      CHIEF,
    );

    expect(spawned.metadata.errors).toEqual([]);
    expect(spawned.content).not.toContain("# Team State");
    expect(spawned.content).not.toContain("| sessionID |");
    expect(spawned.content).toContain("spawned:");
    expect(spawned.content).toContain("state: 1 session(s)");
  });

  it("returns compact status by default without echoing or putting the full table", async () => {
    const project = await root();
    const state = createTeamState(project, "master");
    state.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, state);

    const run = harness(project);
    await registerTools(run.ctx);
    const status = await run.tools.get("status").execute({}, CHIEF);
    expect(status.content).not.toContain("# Team State");
    expect(status.content).not.toContain("| role | title | sessionID |");
    expect(status.content).toContain("state: 1 session(s), active=1");
    expect(run.puts).toHaveLength(0);

    await run.tools.get("status").execute({}, CHIEF);
    expect(run.puts).toHaveLength(0);
  });

  it("returns and injects the full table with detail=full only once while unchanged", async () => {
    const project = await root();
    const state = createTeamState(project, "master");
    state.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, state);

    const run = harness(project);
    await registerTools(run.ctx);
    const full = await run.tools.get("status").execute({ detail: "full" }, CHIEF);
    expect(full.content).toContain("# Team State");
    expect(full.content).toContain("| role | title | sessionID |");
    expect(full.content).toContain("ses_backend");
    expect(full.content).toContain("Updated:");
    expect(full.content).toContain("updatedAt");
    expect(run.puts).toHaveLength(1);
    expect(run.puts[0]?.value).not.toContain("Updated:");
    expect(run.puts[0]?.value).not.toContain("updatedAt");

    await run.tools.get("status").execute({ detail: "full" }, CHIEF);
    expect(run.puts).toHaveLength(1);
  });

  it("does not re-put a full status already injected by state-sync", async () => {
    const project = await root();
    const state = createTeamState(project, "master");
    state.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, state);

    const run = harness(project);
    await registerTools(run.ctx);
    await saveAndPublish(run.ctx, project, false, ["ses_chief"]);
    expect(run.puts).toHaveLength(1);

    const status = await run.tools.get("status").execute({ detail: "full" }, CHIEF);
    expect(status.content).toContain("# Team State");
    expect(run.puts).toHaveLength(1);
  });

  it("clips report, verify and full status output with a total-count marker", async () => {
    const project = await root();
    const state = createTeamState(project, "master");
    state.sessions.push(session("backend", "ses_backend", project));
    await writeTeamState(project, state);

    const run = harness(project);
    await registerTools(run.ctx);
    recordAssistantSnapshot("ses_backend", [
      {
        type: "assistant",
        finish: "stop",
        content: [{ type: "text", text: "x".repeat(5_000) }],
      },
    ]);
    const collected = await run.tools.get("collect").execute(
      { roles: ["backend"], maxChars: 1_000 },
      CHIEF,
    );
    expect(collected.content).toContain("truncated");
    expect(collected.content).toMatch(/of \d+ chars omitted/);

    const report = await run.tools.get("report").execute(
      { roles: ["backend"], maxChars: 200 },
      CHIEF,
    );
    expect(report.content).toContain("report truncated");
    expect(report.content).toMatch(/of \d+ chars omitted/);

    const verify = await run.tools.get("verify").execute(
      {
        roles: ["backend"],
        commands: [
          `node -e "process.stderr.write('x'.repeat(3000));process.exit(1)"`,
        ],
        maxChars: 500,
      },
      CHIEF,
    );
    expect(verify.content).toContain("verify truncated");
    expect(verify.content).toMatch(/of \d+ chars omitted/);

    const full = await run.tools.get("status").execute(
      { detail: "full", maxChars: 200 },
      CHIEF,
    );
    expect(full.content).toContain("status truncated");
    expect(full.content).toMatch(/of \d+ chars omitted/);
  });
});
