import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import {
  collectLearningBatch,
  commitCursor,
} from "../src/learning-cursor.js";
import { ensureLearningWorkspace, readSchedule } from "../src/learning-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-cursor-"));
  roots.push(value);
  return value;
}

function message(
  id: string,
  text: string,
  created: number,
): Record<string, unknown> {
  return { id, type: "user", text, time: { created } };
}

async function seededProject(sessionIDs: string[]): Promise<string> {
  const project = await root();
  const state = createTeamState(project, "main");
  for (const sessionID of sessionIDs) {
    state.sessions.push({
      role: "backend",
      title: "Backend",
      agent: "team-test-backend",
      branch: "team/backend",
      directory: project,
      sessionID,
      status: "review",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
  }
  await writeTeamState(project, state);
  await ensureLearningWorkspace(project, "backend");
  return project;
}

function harness(
  contexts: Record<string, unknown[]>,
  getInfo: (sessionID: string) => Record<string, unknown> | undefined,
): { ctx: Ctx; contextsRead: string[] } {
  const contextsRead: string[] = [];
  const ctx = {
    location: { project: { canonical: "/tmp", id: "proj_verify" } },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = getInfo(sessionID);
        if (!info) throw new Error("missing");
        return info;
      },
      context: async ({ sessionID }: { sessionID: string }) => {
        contextsRead.push(sessionID);
        return contexts[sessionID] ?? [];
      },
    },
  } as unknown as Ctx;
  return { ctx, contextsRead };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("self-improve P1 verification: learning cursor budget and isolation", () => {
  it("keeps the last 200 messages per session and marks truncation", async () => {
    const project = await seededProject(["ses_worker"]);
    const schedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const now = new Date("2026-12-11T12:00:00.000Z");
    const messages = Array.from({ length: 250 }, (_, index) =>
      message(`msg_${index}`, `x${String(index).padStart(3, "0")}`, now.getTime()),
    );
    const run = harness(
      { ses_worker: messages },
      (sessionID) => ({ projectID: "proj_verify", location: { directory: project }, id: sessionID }),
    );

    const batch = await collectLearningBatch(run.ctx, project, "backend", schedule, "dev-a", {
      now,
    });
    expect(batch.messages).toHaveLength(200);
    expect(batch.messages[0]?.messageID).toBe("msg_50");
    expect(batch.messages.at(-1)?.messageID).toBe("msg_249");
    expect(batch.warnings.some((warning) => warning.includes("truncated to 200 messages"))).toBe(
      true,
    );
  });

  it("isolates per-device cursors and prevents replay after commit", async () => {
    const project = await seededProject(["ses_worker"]);
    const baseSchedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const now = new Date("2026-12-11T12:00:00.000Z");
    const run = harness(
      {
        ses_worker: [
          message("msg_1", "first durable fact", now.getTime()),
          message("msg_2", "second durable fact", now.getTime() + 1_000),
        ],
      },
      (sessionID) => ({ projectID: "proj_verify", location: { directory: project }, id: sessionID }),
    );

    const first = await collectLearningBatch(run.ctx, project, "backend", baseSchedule, "dev-a", {
      now,
    });
    expect(first.messages).toHaveLength(2);
    const cursorA = commitCursor(baseSchedule, "dev-a", first);
    const withA = { ...baseSchedule, cursor: { ...baseSchedule.cursor, "dev-a": cursorA } };

    // Device B must not inherit device A's cursor.
    const deviceB = await collectLearningBatch(run.ctx, project, "backend", withA, "dev-b", {
      now,
    });
    expect(deviceB.messages).toHaveLength(2);

    // Replaying device A with the committed cursor returns nothing new.
    const replay = await collectLearningBatch(run.ctx, project, "backend", withA, "dev-a", {
      now,
    });
    expect(replay.messages).toEqual([]);
  });

  it("only collects the current day when no cursor exists", async () => {
    const project = await seededProject(["ses_worker"]);
    const schedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const now = new Date("2026-12-11T12:00:00.000Z");
    const run = harness(
      {
        ses_worker: [
          message("msg_yesterday", "yesterday fact", new Date("2026-12-10T23:00:00.000Z").getTime()),
          message("msg_today", "today fact", new Date("2026-12-11T01:00:00.000Z").getTime()),
        ],
      },
      (sessionID) => ({ projectID: "proj_verify", location: { directory: project }, id: sessionID }),
    );

    const batch = await collectLearningBatch(run.ctx, project, "backend", schedule, "dev-a", {
      now,
    });
    expect(batch.messages.map((item) => item.messageID)).toEqual(["msg_today"]);
  });

  it("caps the full agent batch at 24k characters", async () => {
    const project = await seededProject(["ses_worker"]);
    const schedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const now = new Date("2026-12-11T12:00:00.000Z");
    const messages = Array.from({ length: 13 }, (_, index) =>
      message(`msg_${index}`, "x".repeat(2_000), now.getTime() + index),
    );
    const run = harness(
      { ses_worker: messages },
      (sessionID) => ({ projectID: "proj_verify", location: { directory: project }, id: sessionID }),
    );

    const batch = await collectLearningBatch(run.ctx, project, "backend", schedule, "dev-a", {
      now,
    });
    expect(batch.chars).toBeLessThanOrEqual(24_000);
    expect(batch.chars).toBe(24_000);
    expect(batch.messages).toHaveLength(12);
    expect(batch.messages[0]?.messageID).toBe("msg_1");
    expect(batch.truncated).toBe(true);
  });

  it("drops foreign-project and out-of-root sessions before reading context", async () => {
    const project = await seededProject(["ses_foreign", "ses_outside", "ses_ok"]);
    const schedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const now = new Date("2026-12-11T12:00:00.000Z");
    const run = harness(
      {
        ses_foreign: [message("msg_f", "foreign fact", now.getTime())],
        ses_outside: [message("msg_o", "outside fact", now.getTime())],
        ses_ok: [message("msg_ok", "local fact", now.getTime())],
      },
      (sessionID) => {
        if (sessionID === "ses_foreign") {
          return { projectID: "proj_other", location: { directory: project }, id: sessionID };
        }
        if (sessionID === "ses_outside") {
          return { projectID: "proj_verify", location: { directory: "/tmp/elsewhere" }, id: sessionID };
        }
        return { projectID: "proj_verify", location: { directory: project }, id: sessionID };
      },
    );

    const batch = await collectLearningBatch(run.ctx, project, "backend", schedule, "dev-a", {
      now,
    });
    expect(batch.messages.map((item) => item.messageID)).toEqual(["msg_ok"]);
    expect(run.contextsRead).toEqual(["ses_ok"]);
    expect(batch.warnings.some((warning) => warning.includes("another project"))).toBe(true);
    expect(batch.warnings.some((warning) => warning.includes("outside the project"))).toBe(true);
  });
});
