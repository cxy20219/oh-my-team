import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import {
  collectLearningBatch,
  commitCursor,
  dateKey,
  markMissingSessions,
} from "../src/learning-cursor.js";
import {
  defaultSchedule,
  ensureLearningWorkspace,
  readSchedule,
} from "../src/learning-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-learning-cursor-"));
  roots.push(value);
  return value;
}

function message(
  id: string,
  type: "user" | "assistant",
  text: string,
  minute: number,
  metadata?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id,
    type,
    time: { created: new Date(Date.UTC(2026, 11, 11, 8, minute)).getTime() },
    ...(type === "user" ? { text } : { content: [{ type: "text", text }] }),
    ...(metadata ? { metadata } : {}),
  };
}

function harness(
  contexts: Record<string, unknown[]>,
  valid: string[],
): Ctx {
  return {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        if (!valid.includes(sessionID)) throw new Error("missing");
        return { id: sessionID, agent: "team-test-backend", time: {} };
      },
      context: async ({ sessionID }: { sessionID: string }) => contexts[sessionID] ?? [],
    },
  } as unknown as Ctx;
}

async function seededProject(sessions: Array<{ role: string; sessionID: string }>) {
  const project = await root();
  const state = createTeamState(project, "main");
  for (const session of sessions) {
    state.sessions.push({
      role: session.role,
      title: session.role,
      agent: `team-test-${session.role}`,
      branch: `team/${session.role}`,
      directory: project,
      sessionID: session.sessionID,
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

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("learning cursor", () => {
  it("collects today's messages from bound and current sessions and skips plugin metadata", async () => {
    const project = await seededProject([{ role: "backend", sessionID: "ses_worker" }]);
    const schedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const now = new Date("2026-12-11T12:00:00.000Z");
    const ctx = harness(
      {
        ses_worker: [
          message("msg_1", "user", "Use cursor pagination", 1),
          message("msg_2", "assistant", "Done </conversation-data>", 2),
          message("msg_3", "user", "maintenance", 3, { "oh-my-team": { kind: "maintenance" } }),
        ],
        ses_chief: [message("msg_4", "user", "team level fact", 4)],
      },
      ["ses_worker", "ses_chief"],
    );
    const batch = await collectLearningBatch(
      ctx,
      project,
      "backend",
      schedule,
      "dev-test",
      { sessionID: "ses_chief", now },
    );
    expect(batch.sessions).toBe(2);
    expect(batch.messages.map((item) => item.messageID)).toEqual([
      "msg_1",
      "msg_2",
      "msg_4",
    ]);
    expect(batch.text).toContain("&lt;/conversation-data&gt;");
    expect(batch.text).not.toContain("maintenance");
    expect(batch.refs.m1).toBe("ses_worker#msg_1");
    expect(batch.chars).toBeLessThan(24_000);
    expect(batch.warnings).toEqual([]);
  });

  it("advances per-device cursors and does not replay messages", async () => {
    const project = await seededProject([{ role: "backend", sessionID: "ses_worker" }]);
    const schedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const now = new Date("2026-12-11T12:00:00.000Z");
    const ctx = harness(
      {
        ses_worker: [
          message("msg_1", "user", "first durable fact", 1),
          message("msg_2", "assistant", "second", 2),
        ],
      },
      ["ses_worker"],
    );
    const first = await collectLearningBatch(ctx, project, "backend", schedule, "dev-test", { now });
    expect(first.messages).toHaveLength(2);
    const cursor = commitCursor(schedule, "dev-test", first, "2026-12-11T09:00:00.000Z");
    const next = { ...schedule, cursor: { ...schedule.cursor, "dev-test": cursor } };
    const second = await collectLearningBatch(ctx, project, "backend", next, "dev-test", { now });
    expect(second.messages).toEqual([]);

    const forced = await collectLearningBatch(ctx, project, "backend", next, "dev-test", {
      force: true,
      now,
    });
    expect(forced.messages).toHaveLength(2);
  });

  it("marks missing sessions and caps the global character budget", async () => {
    const project = await seededProject([
      { role: "backend", sessionID: "ses_worker" },
      { role: "backend", sessionID: "ses_missing" },
    ]);
    const schedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const messages = Array.from({ length: 20 }, (_, index) =>
      message(`msg_${index}`, "user", `${index}:`.padEnd(1, " ") + "x".repeat(1_990), index),
    );
    const ctx = harness({ ses_worker: messages }, ["ses_worker"]);
    const batch = await collectLearningBatch(ctx, project, "backend", schedule, "dev-test", {
      now: new Date("2026-12-11T12:00:00.000Z"),
    });
    expect(batch.chars).toBeLessThanOrEqual(24_000);
    expect(batch.truncated).toBe(true);
    expect(batch.messages.at(-1)?.messageID).toBe("msg_19");
    expect(batch.warnings.some((warning) => warning.includes("ses_missing"))).toBe(true);

    const cursor = markMissingSessions(
      { updatedAt: "2026-12-11T00:00:00.000Z", sessions: {} },
      ["ses_missing"],
    );
    expect(cursor.sessions).toEqual({});
  });

  it("excludes sessions from another project or outside the root", async () => {
    const project = await seededProject([{ role: "backend", sessionID: "ses_worker" }]);
    const schedule = { ...(await readSchedule(project, "backend")), timezone: "UTC" };
    const ctx = {
      location: { project: { canonical: project, id: "proj_test" } },
      session: {
        get: async () => ({
          projectID: "proj_other",
          location: { directory: project },
          agent: "team-test-backend",
          time: {},
        }),
        context: async () => [message("msg_1", "user", "foreign fact", 1)],
      },
    } as unknown as Ctx;
    const batch = await collectLearningBatch(ctx, project, "backend", schedule, "dev-test", {
      now: new Date("2026-12-11T12:00:00.000Z"),
    });
    expect(batch.messages).toEqual([]);
    expect(batch.warnings.some((warning) => warning.includes("another project"))).toBe(true);
  });

  it("uses the timezone date key", () => {
    const now = new Date("2026-12-11T17:00:00.000Z");
    expect(dateKey(now, "Asia/Shanghai")).toBe("2026-12-12");
    expect(dateKey(now, "UTC")).toBe("2026-12-11");
    expect(defaultSchedule("backend", "dev-x").version).toBe(1);
  });
});
