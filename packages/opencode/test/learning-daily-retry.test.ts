import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { runDailyLearning } from "../src/learning-tools.js";
import { readSchedule } from "../src/learning-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const chief = "team-abcdef12-chief";
const backendAgent = "team-abcdef12-backend";

async function projectRoot(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-daily-retry-"));
  roots.push(value);
  await mkdir(join(value, ".oh-my-team"), { recursive: true });
  const state = createTeamState(value, "main");
  state.sessions.push({
    role: "backend",
    title: "后端开发",
    agent: backendAgent,
    branch: "team/backend",
    directory: value,
    sessionID: "ses_backend",
    status: "review",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(value, state);
  return value;
}

function message(id: string, text: string) {
  return {
    id,
    type: "user" as const,
    text,
    time: { created: Date.now() },
  };
}

function harness(project: string) {
  let messages: Array<ReturnType<typeof message>> = [];
  let fail = false;
  const generate = async () => {
    if (fail) throw new Error("provider failed");
    return { text: JSON.stringify({ memoryOps: [], skillOps: [] }) };
  };
  const ctx = {
    location: { project: { canonical: project, id: "proj_test" } },
    options: {} as Record<string, unknown>,
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        projectID: "proj_test",
        agent: sessionID === "ses_backend" ? backendAgent : chief,
        model: undefined,
        time: {},
        location: { directory: project },
      }),
      context: async () => messages,
      generate,
      instructions: { entry: { put: async () => undefined } },
    },
    experimental: { generate: { text: generate } },
  } as unknown as Ctx;
  return {
    ctx,
    setMessages(value: Array<ReturnType<typeof message>>) {
      messages = value;
    },
    setFail(value: boolean) {
      fail = value;
    },
  };
}

const role = { role: "backend", scope: { kind: "agent" as const, role: "backend" } };

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("daily learning retry (DAILY-01)", () => {
  it("does not advance lastReviewDate on skipped-no-new and reviews later messages", async () => {
    const project = await projectRoot();
    const run = harness(project);
    run.setMessages([]);

    const first = await runDailyLearning(run.ctx, project, role, chief, "ses_backend");
    expect(first).toEqual({ ran: true, reason: "skipped-no-new" });
    const skipped = await readSchedule(project, "backend");
    expect(skipped.lastReviewDate).toBeNull();
    expect(skipped.lastResult).toBe("skipped-no-new");

    run.setMessages([message("msg_1", "We decided list endpoints use cursor pagination.")]);
    const second = await runDailyLearning(run.ctx, project, role, chief, "ses_backend");
    expect(second).toEqual({ ran: true, reason: "committed" });
    const committed = await readSchedule(project, "backend");
    expect(committed.lastReviewDate).not.toBeNull();
    expect(committed.lastResult).toBe("committed");
  });

  it("allows a same-day retry after a generation failure", async () => {
    const project = await projectRoot();
    const run = harness(project);
    run.setMessages([message("msg_1", "We decided list endpoints use cursor pagination.")]);
    run.setFail(true);

    await expect(
      runDailyLearning(run.ctx, project, role, chief, "ses_backend"),
    ).rejects.toThrow("provider failed");
    const failed = await readSchedule(project, "backend");
    expect(failed.lastReviewDate).toBeNull();
    expect(failed.lastResult).toBe("failed");

    run.setFail(false);
    const retry = await runDailyLearning(run.ctx, project, role, chief, "ses_backend");
    expect(retry).toEqual({ ran: true, reason: "committed" });
    expect((await readSchedule(project, "backend")).lastReviewDate).not.toBeNull();
  });
});
