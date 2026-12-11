import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  candidateHash,
  candidateID,
  claimDailyLearning,
  deviceCursor,
  ensureLearningWorkspace,
  learningPaths,
  listCandidates,
  mergeSchedule,
  readQueue,
  readSchedule,
  writeCandidate,
  type LearningCandidate,
} from "../src/learning-store.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-learning-store-"));
  roots.push(value);
  return value;
}

function skillCandidate(id: string, evidence = ["commit:abcdef1"]): LearningCandidate {
  const hash = candidateHash({
    kind: "skill",
    scope: "agent:backend",
    op: "candidate",
    proposedSkillID: "cursor-pagination",
    title: "Cursor pagination",
    description: "Use cursor pagination for list endpoints.",
    trigger: ["pagination"],
    body: "Use cursor pagination instead of offset for large list endpoints.",
  });
  return {
    version: 1,
    id,
    kind: "skill",
    scope: "agent:backend",
    role: "backend",
    status: "draft",
    op: "candidate",
    proposedSkillID: "cursor-pagination",
    title: "Cursor pagination",
    description: "Use cursor pagination for list endpoints.",
    trigger: ["pagination"],
    body: "Use cursor pagination instead of offset for large list endpoints.",
    evidence,
    confidence: 0.6,
    createdBy: "dev-test",
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
    sourceSessions: ["ses_a"],
    contentHash: `sha256:${hash}`,
    auditBatch: null,
    promotedSkillID: null,
  };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("learning store", () => {
  it("lazily creates a private workspace with schedule and queue", async () => {
    const project = await root();
    const paths = learningPaths(project, "backend");
    expect(await stat(join(project, ".oh-my-team")).catch(() => undefined)).toBeUndefined();

    await ensureLearningWorkspace(project, "backend");
    expect((await stat(paths.learning)).mode & 0o777).toBe(0o700);
    expect((await stat(paths.schedule)).mode & 0o777).toBe(0o600);
    const schedule = await readSchedule(project, "backend");
    expect(schedule.version).toBe(1);
    expect(schedule.agent).toBe("backend");
    expect(schedule.revision).toBe(0);
    expect(schedule.lastReviewDate).toBeNull();
    const queue = await readQueue(project, "backend");
    expect(queue.items).toEqual([]);
    expect(queue.deviceID).toMatch(/^dev-[0-9a-f]{8}$/);
  });

  it("merges schedules per device and keeps revision monotonic", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const schedule = await readSchedule(project, "backend");
    const first = await mergeSchedule(project, "backend", {
      deviceID: "dev-aaaaaaaa",
      cursor: {
        updatedAt: "2026-12-11T01:00:00.000Z",
        sessions: {
          ses_a: {
            lastMessageID: "msg_1",
            firstSeenAt: "2026-12-11T00:00:00.000Z",
            status: "active",
          },
        },
      },
      lastReviewDate: "2026-12-11",
      lastReviewAt: "2026-12-11T01:00:00.000Z",
      lastReviewBy: "dev-aaaaaaaa",
      lastResult: "committed",
    });
    expect(first.revision).toBe(1);
    const second = await mergeSchedule(project, "backend", {
      deviceID: "dev-bbbbbbbb",
      cursor: {
        updatedAt: "2026-12-11T02:00:00.000Z",
        sessions: {
          ses_b: {
            lastMessageID: "msg_2",
            firstSeenAt: "2026-12-11T02:00:00.000Z",
            status: "active",
          },
        },
      },
      lastReviewAt: "2026-12-11T02:00:00.000Z",
      lastReviewDate: "2026-12-11",
      lastReviewBy: "dev-bbbbbbbb",
      lastResult: "committed",
    });
    expect(second.revision).toBe(2);
    expect(second.cursor["dev-aaaaaaaa"]?.sessions.ses_a?.lastMessageID).toBe("msg_1");
    expect(second.cursor["dev-bbbbbbbb"]?.sessions.ses_b?.lastMessageID).toBe("msg_2");
    expect(second.lastReviewBy).toBe("dev-bbbbbbbb");
    expect(schedule.timezone).toBe(second.timezone);
  });

  it("uses content-addressed ids and merges duplicate evidence/confidence", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const hash = candidateHash({
      kind: "skill",
      scope: "agent:backend",
      op: "candidate",
      proposedSkillID: "cursor-pagination",
      title: "Cursor pagination",
      description: "Use cursor pagination for list endpoints.",
      trigger: ["pagination"],
      body: "Use cursor pagination instead of offset for large list endpoints.",
    });
    const id = candidateID(hash);
    expect(id).toMatch(/^cand-[0-9a-f]{12}$/);
    expect(
      candidateID(
        candidateHash({
          kind: "skill",
          scope: "agent:backend",
          op: "candidate",
          proposedSkillID: "cursor-pagination",
          title: "Cursor pagination",
          description: "Use cursor pagination for list endpoints.",
          trigger: ["pagination"],
          body: "Use cursor pagination instead of offset for large list endpoints.",
        }),
      ),
    ).toBe(id);

    await writeCandidate(project, "backend", skillCandidate(id, ["commit:abcdef1"]));
    await writeCandidate(
      project,
      "backend",
      { ...skillCandidate(id, ["commit:abcdef2"]), confidence: 0.9 },
    );
    const [saved] = await listCandidates(project, "backend");
    expect(saved?.id).toBe(id);
    expect(saved?.evidence).toEqual(["commit:abcdef1", "commit:abcdef2"]);
    expect(saved?.confidence).toBe(0.9);
  });

  it("ignores a queue copied from another device", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const path = learningPaths(project, "backend").queue;
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        deviceID: "dev-otheros",
        items: [
          {
            id: "learn-daily-backend-2026-12-11",
            agent: "backend",
            reason: "daily",
            status: "running",
            attempts: 0,
            nextRunAt: "2026-12-11T00:00:00.000Z",
            createdAt: "2026-12-11T00:00:00.000Z",
            updatedAt: "2026-12-11T00:00:00.000Z",
            claim: "stale",
          },
        ],
      }),
    );
    expect((await readQueue(project, "backend")).items).toEqual([]);
    await ensureLearningWorkspace(project, "backend");
    const saved = JSON.parse(await readFile(path, "utf8")) as { deviceID: string; items: unknown[] };
    expect(saved.deviceID).not.toBe("dev-otheros");
    expect(saved.items).toEqual([]);
  });

  it("claims one daily (agent,date) item and bumps the schedule revision", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const first = await claimDailyLearning(project, "backend", "2026-12-11", "dev-test");
    expect(first.claimed).toBe(true);
    expect(first.item?.id).toBe("learn-daily-backend-2026-12-11");
    expect(first.item?.status).toBe("running");
    const second = await claimDailyLearning(project, "backend", "2026-12-11", "dev-test");
    expect(second.claimed).toBe(false);
    expect(second.item?.status).toBe("running");
    expect((await readSchedule(project, "backend")).revision).toBe(1);
    expect((await readQueue(project, "backend")).items).toHaveLength(1);
  });

  it("rejects corrupt candidate files instead of returning them", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    await writeFile(join(learningPaths(project, "backend").candidates, "cand-000000000000.json"), "{");
    expect(await listCandidates(project, "backend")).toEqual([]);
    expect((await deviceCursor(await readSchedule(project, "backend"), "dev-x")).sessions).toEqual({});
  });
});
