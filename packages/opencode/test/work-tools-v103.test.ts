import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTeamState, writeTeamState, type TeamSession } from "@oh-my-team/core";
import {
  finishActiveWork,
  registerWorkToolScope,
  registerWorkTools,
} from "../src/works-tools.js";
import {
  queueWorkNotice,
  resetWorkNoticeBuffers,
} from "../src/notice-queue.js";
import { createWork, readWorks, type Work } from "../src/works-store.js";
import { forgetAssistantSnapshot, recordAssistantSnapshot } from "../src/session-latest.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

beforeEach(() => {
  delete process.env.OH_MY_TEAM_WORK_NOTICE_MS;
});

afterEach(async () => {
  vi.useRealTimers();
  delete process.env.OH_MY_TEAM_WORK_NOTICE_MS;
  resetWorkNoticeBuffers();
  for (const id of ["ses_backend", "ses_frontend", "ses_chief", "ses_snapshot"]) {
    forgetAssistantSnapshot(id);
  }
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-work-v103-"));
  roots.push(value);
  return value;
}

function session(role: string, sessionID: string): TeamSession {
  return {
    role,
    title: role,
    agent: `team-test-${role}`,
    branch: `team/${role}`,
    directory: "/tmp/work",
    sessionID,
    status: "running",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  };
}

async function seed(
  project: string,
  roles: Array<[string, string]> = [["backend", "ses_backend"]],
): Promise<void> {
  const state = createTeamState(project, "main");
  for (const [role, sessionID] of roles) state.sessions.push(session(role, sessionID));
  state.managerSessionID = "ses_chief";
  await writeTeamState(project, state);
}

type Getter = (input: { sessionID: string }) => Promise<unknown>;

function harness(
  project: string,
  options: { get?: Getter; messages?: unknown[] } = {},
) {
  const tools = new Map<string, any>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const hooks: Record<string, Function> = {};
  const context = vi.fn(async () => options.messages ?? []);
  const ctx = {
    location: { project: { canonical: project, id: "proj_v103" } },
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
      context,
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      ...(options.get ? { get: options.get } : {}),
    },
  } as unknown as Ctx;
  return { ctx, tools, prompts, hooks, context };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

describe("work notice aggregation (B)", () => {
  it("merges two completion notices into one prompt", async () => {
    const project = await root();
    await seed(project, [
      ["backend", "ses_backend"],
      ["frontend", "ses_frontend"],
    ]);
    const run = harness(project);
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "first",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_backend",
    });
    await createWork(project, {
      fromRole: "chief",
      toRole: "frontend",
      goal: "second",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_frontend",
    });

    vi.useFakeTimers();
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "2500";
    await finishActiveWork(run.ctx, project, "ses_backend", "one");
    await finishActiveWork(run.ctx, project, "ses_frontend", "two");
    expect(run.prompts).toHaveLength(0);
    vi.advanceTimersByTime(2_500);
    vi.useRealTimers();
    await waitFor(() => run.prompts.length === 1);
    expect(run.prompts[0]?.sessionID).toBe("ses_chief");
    expect(run.prompts[0]?.text).toContain("#W1");
    expect(run.prompts[0]?.text).toContain("#W2");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(run.prompts).toHaveLength(1);
  });

  it("keeps ask immediate while completion notices are buffered", async () => {
    const project = await root();
    await seed(project);
    const run = harness(project);
    await registerWorkTools(run.ctx, "chief");
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "ask me",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_backend",
    });

    vi.useFakeTimers();
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "2500";
    await run.tools.get("work_ask").execute({ question: "which?" }, {
      sessionID: "ses_backend",
      agent: "team-test-backend",
    });
    expect(run.prompts).toHaveLength(1);
    expect(run.prompts[0]?.sessionID).toBe("ses_chief");
    vi.advanceTimersByTime(2_500);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(run.prompts).toHaveLength(1);
  });

  it("sends immediately when the window is 0", async () => {
    const project = await root();
    await seed(project);
    const run = harness(project);
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "now",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_backend",
    });
    await finishActiveWork(run.ctx, project, "ses_backend", "done");
    expect(run.prompts).toHaveLength(1);
  });

  it("caps a flush at ten lines and appends the remaining count", async () => {
    const project = await root();
    await seed(project);
    const run = harness(project);
    vi.useFakeTimers();
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "100";
    for (let index = 1; index <= 12; index += 1) {
      await queueWorkNotice(
        run.ctx,
        project,
        {
          id: `w-${index}`,
          ref: `W${index}`,
          fromRole: "chief",
          toRole: "backend",
        } as Work,
        `notice ${index}`,
      );
    }
    vi.advanceTimersByTime(100);
    vi.useRealTimers();
    await waitFor(() => run.prompts.length === 1);
    expect(run.prompts[0]?.text).toContain("notice 10");
    expect(run.prompts[0]?.text).not.toContain("notice 11");
    expect(run.prompts[0]?.text).toContain("…(2 more; see work_status)");
  });
});

describe("completion dedupe and snapshots (E)", () => {
  it("reuses the in-flight finish promise and notifies once", async () => {
    const project = await root();
    await seed(project);
    const run = harness(project);
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "dedupe",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_backend",
    });
    const [first, second] = await Promise.all([
      finishActiveWork(run.ctx, project, "ses_backend", "done"),
      finishActiveWork(run.ctx, project, "ses_backend", "done"),
    ]);
    expect(first).toBe(second);
    expect(first?.status).toBe("review");
    expect(run.prompts).toHaveLength(1);
  });

  it("uses the assistant snapshot instead of session context", async () => {
    const project = await root();
    await seed(project, [["backend", "ses_snapshot"]]);
    const run = harness(project, {
      messages: [{ type: "assistant", content: [{ type: "text", text: "context result" }] }],
    });
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
    recordAssistantSnapshot("ses_snapshot", [
      { type: "assistant", content: [{ type: "text", text: "snapshot result" }] },
    ]);
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "snapshot",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_snapshot",
    });
    const finished = await finishActiveWork(run.ctx, project, "ses_snapshot");
    expect(finished?.result).toBe("snapshot result");
    expect(run.context).not.toHaveBeenCalled();
  });
});

describe("session validation (G)", () => {
  const invalid = [
    { projectID: "other", location: { directory: "/tmp/outside" } },
    { projectID: "proj_v103", location: { directory: "/tmp/outside" } },
    { projectID: "proj_v103", location: { directory: "/tmp/work" }, parentID: "ses_parent" },
  ];

  for (const [index, info] of invalid.entries()) {
    it(`rejects delegate target invalid session #${index + 1}`, async () => {
      const project = await root();
      await seed(project);
      const run = harness(project, { get: async () => info });
      await registerWorkTools(run.ctx, "chief");
      await expect(
        run.tools.get("work_delegate").execute(
          {
            to: "backend",
            goal: "invalid target",
            background: "b",
            acceptance: "a",
          },
          { sessionID: "ses_chief", agent: "chief" },
        ),
      ).rejects.toThrow(/invalid/);
    });
  }

  it("skips notifications for invalid sessions but still closes the Work", async () => {
    const project = await root();
    await seed(project);
    const run = harness(project, {
      get: async () => ({ projectID: "other", location: { directory: "/tmp/outside" } }),
    });
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "skip notify",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_backend",
    });
    const finished = await finishActiveWork(run.ctx, project, "ses_backend", "done");
    expect(finished?.status).toBe("review");
    expect(run.prompts).toHaveLength(0);
  });

  it("allows when session.get fails validation", async () => {
    const project = await root();
    await seed(project);
    const run = harness(project, {
      get: async () => {
        throw new Error("host unavailable");
      },
    });
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "unverified",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_backend",
    });
    await finishActiveWork(run.ctx, project, "ses_backend", "done");
    expect(run.prompts).toHaveLength(1);
  });
});

describe("tool scope (C)", () => {
  it("removes management tools from non-Chief contexts and keeps Chief untouched", async () => {
    const project = await root();
    const run = harness(project);
    await registerWorkToolScope(run.ctx, "chief");
    const hook = run.hooks.context!;
    const workerTools: Record<string, unknown> = {
      work_delegate: 1,
      "work.delegate": 1,
      team_merge: 1,
      "team.merge": 1,
      x_team_merge: 1,
      team_plan: 1,
      plan: 1,
      merge: 1,
      unrelated: 1,
    };
    await hook({ agent: "team-test-backend", tools: workerTools });
    expect(workerTools).toEqual({ plan: 1, merge: 1, unrelated: 1 });

    const chiefTools: Record<string, unknown> = {
      work_delegate: 1,
      "team.merge": 1,
    };
    await hook({ agent: "chief", tools: chiefTools });
    expect(chiefTools).toEqual({ work_delegate: 1, "team.merge": 1 });
  });
});

describe("archive fallback (work_status)", () => {
  it("returns an archived Work read-only", async () => {
    const project = await root();
    await seed(project);
    const run = harness(project);
    await registerWorkTools(run.ctx, "chief");
    const archived: Work = {
      id: "w-archived",
      ref: "W90",
      fromRole: "chief",
      toRole: "backend",
      goal: "old task",
      background: "old background",
      acceptance: "old acceptance",
      attachments: [],
      status: "done",
      result: "old result",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      endedAt: "2026-12-02T00:00:00.000Z",
    };
    await writeFile(
      join(project, ".oh-my-team", "works-archive.jsonl"),
      `${JSON.stringify(archived)}\n`,
      "utf8",
    );
    const detail = await run.tools.get("work_status").execute(
      { workId: "W90" },
      { sessionID: "ses_chief", agent: "chief" },
    );
    expect(detail.content).toContain("old result");
    expect(detail.content).toContain("archived (read-only)");
    expect(detail.metadata).toMatchObject({ archived: true, ref: "W90" });
  });
});
