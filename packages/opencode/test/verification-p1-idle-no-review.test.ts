import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import {
  pendingDailyReviewFor,
  registerMemoryHooks,
  resetIdleHookState,
} from "../src/memory-hooks.js";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  readEntries,
  readQueue,
} from "../src/memory-store.js";
import { listCandidates, readSchedule } from "../src/learning-store.js";
import { dateKey } from "../src/learning-cursor.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-idle-p1-"));
  roots.push(value);
  return value;
}

function harness(
  projectRoot: string,
  options: Record<string, unknown> = {},
  messages: unknown[] = [
    { id: "msg_1", type: "user", text: "Remember that the API uses v2." },
    { id: "msg_2", type: "assistant", content: [{ type: "text", text: "Noted." }] },
  ],
  sessionAgent = "agent-backend",
  generateText = "{}",
) {
  const hooks: Record<string, Function> = {};
  let generates = 0;
  let contexts = 0;
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_test" } },
    options,
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      get: async () => ({
        projectID: "proj_test",
        location: { directory: projectRoot },
        agent: sessionAgent,
        time: {},
        model: undefined,
      }),
      context: async () => {
        contexts += 1;
        return messages;
      },
      generate: async () => {
        generates += 1;
        return { text: generateText };
      },
      prompt: async () => undefined,
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
  return {
    ctx,
    hooks,
    generates: () => generates,
    contexts: () => contexts,
  };
}

async function workerProject(
  role = "backend",
  agent = "agent-backend",
  sessionID = "ses_backend",
): Promise<string> {
  const project = await root();
  await ensureProjectWorkspace(project, "main");
  await ensureAgentWorkspace(project, role);
  const state = createTeamState(project, "main");
  state.sessions.push({
    role,
    title: role,
    agent,
    branch: `team/${role}`,
    directory: project,
    sessionID,
    status: "running",
    current: "work",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(project, state);
  return project;
}

afterEach(async () => {
  resetIdleHookState();
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("P1 idle memory review", () => {
  it("marks pending daily work without enqueueing review or calling generate", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
      agent: "agent-backend",
      branch: "team/backend",
      directory: project,
      sessionID: "ses_backend",
      status: "running",
      current: "work",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
    resetIdleHookState();

    const run = harness(project, { dailyReflect: false });
    await registerMemoryHooks(run.ctx, "chief");
    const idle = run.hooks["experimental.idle"];
    expect(idle).toBeTypeOf("function");

    await idle({ sessionID: "ses_backend", background: [] });
    expect(run.generates()).toBe(0);
    expect(await readQueue(project)).toEqual([]);
    expect(pendingDailyReviewFor(project, "backend")?.messageID).toBe("msg_2");

    // 60s debounce: the same session does not read context again immediately.
    await idle({ sessionID: "ses_backend", background: [] });
    expect(run.contexts()).toBe(1);
    expect(run.generates()).toBe(0);
  });

  it("writes keyword-matched user facts without a model and dedupes", async () => {
    const project = await workerProject();
    resetIdleHookState();

    const messages = [
      { id: "msg_1", type: "user", text: "记住：这个项目用 pnpm，不要用 npm。" },
    ];
    const run = harness(project, {}, messages);
    await registerMemoryHooks(run.ctx, "chief");
    const idle = run.hooks["experimental.idle"];

    await idle({ sessionID: "ses_backend", background: [] });
    expect(run.generates()).toBe(0);
    let entries = await readEntries(project, { kind: "agent", role: "backend" });
    expect(entries.some((entry) => entry.text.includes("pnpm"))).toBe(true);
    expect(entries[0]?.source).toBe("instant:backend");
    expect(entries[0]?.added).toBeTruthy();

    const before = entries.length;
    resetIdleHookState();
    await idle({ sessionID: "ses_backend", background: [] });
    entries = await readEntries(project, { kind: "agent", role: "backend" });
    expect(entries.length).toBe(before);
    expect(run.generates()).toBe(0);
  });

  it("does not write instant memory when disabled", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
      agent: "agent-backend",
      branch: "team/backend",
      directory: project,
      sessionID: "ses_backend",
      status: "running",
      current: "work",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
    resetIdleHookState();

    const messages = [
      { id: "msg_1", type: "user", text: "记住：这个项目用 pnpm。" },
    ];
    const run = harness(project, { instantMemory: false, dailyReflect: false }, messages);
    await registerMemoryHooks(run.ctx, "chief");
    await run.hooks["experimental.idle"]({ sessionID: "ses_backend", background: [] });
    const entries = await readEntries(project, { kind: "agent", role: "backend" });
    expect(entries).toHaveLength(0);
    expect(run.generates()).toBe(0);
  });

  it("truncates instant memory and rejects secrets", async () => {
    const project = await workerProject();
    const long = `记住：${"x".repeat(3_000)}`;
    const run = harness(project, {}, [{ id: "u1", type: "user", text: long }]);
    await registerMemoryHooks(run.ctx, "chief");
    resetIdleHookState();
    await run.hooks["experimental.idle"]({ sessionID: "ses_backend", background: [] });
    const entries = await readEntries(project, { kind: "agent", role: "backend" });
    expect(entries).toHaveLength(1);
    // Agent memory has a 1,000-character budget; 2,000 is the upper bound.
    expect(Array.from(entries[0]!.text)).toHaveLength(1_000);

    const secretProject = await workerProject();
    const secretRun = harness(secretProject, {}, [
      { id: "u1", type: "user", text: "记住 password = super-secret-value" },
    ]);
    await registerMemoryHooks(secretRun.ctx, "chief");
    resetIdleHookState();
    await secretRun.hooks["experimental.idle"]({ sessionID: "ses_backend", background: [] });
    expect(await readEntries(secretProject, { kind: "agent", role: "backend" })).toHaveLength(0);
  });

  it("lets the Chief write team memory", async () => {
    const project = await workerProject("chief", "chief", "ses_chief");
    const run = harness(
      project,
      {},
      [{ id: "u1", type: "user", text: "以后都用 pnpm。" }],
      "chief",
    );
    await registerMemoryHooks(run.ctx, "chief");
    resetIdleHookState();
    await run.hooks["experimental.idle"]({ sessionID: "ses_chief", background: [] });
    const team = await readEntries(project, { kind: "team" });
    expect(team).toHaveLength(1);
    expect(team[0]?.text).toBe("以后都用 pnpm。");
    expect(team[0]?.source).toBe("instant:chief");
  });

  it("runs one unified daily review and dedupes the same day (L2)", async () => {
    const project = await workerProject();
    const messages = [
      { id: "msg_1", type: "user", text: "Use pnpm for this project." },
      { id: "msg_2", type: "assistant", content: [{ type: "text", text: "OK." }] },
    ];
    const output = JSON.stringify({
      memoryOps: [
        {
          op: "add",
          text: "Use pnpm for this project.",
          evidence: ["msg:ses_backend#msg_1"],
          confidence: 0.9,
        },
      ],
      skillOps: [
        {
          op: "candidate",
          title: "Use pnpm",
          description: "Use pnpm for installs.",
          trigger: ["pnpm"],
          keywords: ["pnpm"],
          body: "Run pnpm for installs.",
          evidence: ["msg:ses_backend#msg_1"],
          confidence: 0.9,
        },
      ],
    });
    const run = harness(project, {}, messages, "agent-backend", output);
    await registerMemoryHooks(run.ctx, "chief");
    resetIdleHookState();

    await run.hooks["experimental.idle"]({ sessionID: "ses_backend", background: [] });
    expect(run.generates()).toBeGreaterThanOrEqual(1);
    const candidates = await listCandidates(project, "backend");
    expect(candidates.length).toBeGreaterThan(0);
    const candidateCount = candidates.length;
    const schedule = await readSchedule(project, "backend");
    expect(schedule.lastReviewDate).toBe(dateKey(new Date(), schedule.timezone));

    resetIdleHookState();
    await run.hooks["experimental.idle"]({ sessionID: "ses_backend", background: [] });
    expect((await listCandidates(project, "backend")).length).toBe(candidateCount);
  });

  it("skips the daily review when dailyReflect is disabled", async () => {
    const project = await workerProject();
    const messages = [
      { id: "msg_1", type: "user", text: "Use pnpm for this project." },
    ];
    const run = harness(project, { dailyReflect: false }, messages, "agent-backend", "{}");
    await registerMemoryHooks(run.ctx, "chief");
    resetIdleHookState();
    await run.hooks["experimental.idle"]({ sessionID: "ses_backend", background: [] });
    expect(run.generates()).toBe(0);
    expect(await listCandidates(project, "backend")).toHaveLength(0);
  });
});
