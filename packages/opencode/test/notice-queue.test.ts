import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import {
  flushWorkNotices,
  queueWorkNotice,
  resetWorkNoticeBuffers,
  resumeWorkNotices,
  workNoticesFile,
} from "../src/notice-queue.js";
import { registerWorkTools } from "../src/works-tools.js";
import { createWork } from "../src/works-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

beforeEach(() => {
  delete process.env.OH_MY_TEAM_WORK_NOTICE_MS;
});

afterEach(async () => {
  vi.useRealTimers();
  delete process.env.OH_MY_TEAM_WORK_NOTICE_MS;
  resetWorkNoticeBuffers();
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-notice-"));
  roots.push(value);
  return value;
}

async function seed(project: string): Promise<void> {
  const state = createTeamState(project, "main");
  state.managerSessionID = "ses_chief";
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
  await writeTeamState(project, state);
}

function instance(project: string, sessionID = "ses_chief") {
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const ctx = {
    location: { project: { canonical: project, id: "proj_notice" } },
    options: {},
    session: {
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push(input);
      },
    },
  } as unknown as Ctx;
  return { ctx, prompts, sessionID };
}

async function notices(project: string): Promise<unknown[]> {
  const text = await readFile(workNoticesFile(project), "utf8");
  return JSON.parse(text) as unknown[];
}

describe("cross-instance work notice queue", () => {
  it("drains two instances' notices in one prompt", async () => {
    const project = await root();
    await seed(project);
    const first = instance(project);
    const second = instance(project);
    vi.useFakeTimers();
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "2500";

    await queueWorkNotice(first.ctx, project, { fromRole: "chief" }, "notice W1");
    await queueWorkNotice(second.ctx, project, { fromRole: "chief" }, "notice W2");
    expect(await notices(project)).toHaveLength(2);
    await flushWorkNotices(first.ctx, project);

    expect(first.prompts).toHaveLength(1);
    expect(first.prompts[0]?.sessionID).toBe("ses_chief");
    expect(first.prompts[0]?.text).toContain("notice W1");
    expect(first.prompts[0]?.text).toContain("notice W2");
    expect(second.prompts).toHaveLength(0);
    expect(await notices(project)).toEqual([]);
  });

  it("sends immediately when the window is 0", async () => {
    const project = await root();
    await seed(project);
    const run = instance(project);
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
    await queueWorkNotice(run.ctx, project, { fromRole: "chief" }, "now");
    expect(run.prompts).toHaveLength(1);
    expect(await notices(project)).toEqual([]);
  });

  it("caps a flush at ten lines and appends the remaining count", async () => {
    const project = await root();
    await seed(project);
    const run = instance(project);
    vi.useFakeTimers();
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "10000";
    for (let index = 1; index <= 12; index += 1) {
      await queueWorkNotice(run.ctx, project, { fromRole: "chief" }, `notice ${index}`);
    }
    await flushWorkNotices(run.ctx, project);
    expect(run.prompts).toHaveLength(1);
    expect(run.prompts[0]?.text).toContain("notice 10");
    expect(run.prompts[0]?.text).not.toContain("notice 11");
    expect(run.prompts[0]?.text).toContain("…(2 more; see work_status)");
  });

  it("logs a failed send without throwing and keeps the queue drained", async () => {
    const project = await root();
    await seed(project);
    const run = instance(project);
    run.ctx.session.prompt = async () => {
      throw new Error("host down");
    };
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
    await expect(
      queueWorkNotice(run.ctx, project, { fromRole: "chief" }, "will fail"),
    ).resolves.toBeUndefined();
    expect(await notices(project)).toEqual([]);
  });

  it("keeps work_ask immediate and out of the notice queue", async () => {
    const project = await root();
    await seed(project);
    const run = instance(project);
    const tools = new Map<string, any>();
    (run.ctx as unknown as { tool: unknown }).tool = {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    };
    await registerWorkTools(run.ctx, "chief");
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "ask",
      background: "b",
      acceptance: "a",
      status: "running",
      sessionID: "ses_backend",
    });
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "2500";
    await tools.get("work_ask").execute(
      { question: "which?" },
      { sessionID: "ses_backend", agent: "team-test-backend" },
    );
    expect(run.prompts).toHaveLength(1);
    expect(run.prompts[0]?.text).toContain("which?");
    await expect(readFile(workNoticesFile(project), "utf8")).rejects.toThrow();
  });

  it("resumes leftover notices after a reload", async () => {
    const project = await root();
    await seed(project);
    const first = instance(project);
    const second = instance(project);
    vi.useFakeTimers();
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "10000";
    await queueWorkNotice(first.ctx, project, { fromRole: "chief" }, "leftover");
    resetWorkNoticeBuffers();

    vi.useRealTimers();
    process.env.OH_MY_TEAM_WORK_NOTICE_MS = "0";
    await resumeWorkNotices(second.ctx, project);
    const start = Date.now();
    while (second.prompts.length === 0 && Date.now() - start < 2_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(second.prompts).toHaveLength(1);
    expect(second.prompts[0]?.text).toContain("leftover");
    expect(await notices(project)).toEqual([]);
  });
});
