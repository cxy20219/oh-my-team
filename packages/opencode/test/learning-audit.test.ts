import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  beginAudit,
  commitReview,
  reconcileAudits,
  scheduleSnapshot,
  sha256,
  undoBatch,
} from "../src/learning-audit.js";
import { mutateMemory, withMemoryProjectLock } from "../src/memory-store.js";
import {
  candidateFilePath,
  ensureLearningWorkspace,
  listAudits,
  readAudit,
  readCandidate,
  readSchedule,
  writeAudit,
  type LearningCandidate,
} from "../src/learning-store.js";
import type { LearningBatch } from "../src/learning-cursor.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-learning-audit-"));
  roots.push(value);
  return value;
}

function batch(): LearningBatch {
  return {
    text: "[m1] user: durable fact",
    messages: [
      {
        ref: "m1",
        sessionID: "ses_a",
        messageID: "msg_1",
        type: "user",
        text: "durable fact",
      },
    ],
    sessions: 1,
    chars: 12,
    truncated: false,
    warnings: [],
    latest: { ses_a: { messageID: "msg_1", at: "2026-12-11T09:00:00.000Z" } },
    refs: { m1: "ses_a#msg_1" },
  };
}

function candidate(id: string): LearningCandidate {
  return {
    version: 1,
    id,
    kind: "memory",
    scope: "agent:backend",
    role: "backend",
    status: "draft",
    op: "candidate",
    ops: [
      {
        op: "add",
        text: "Use cursor pagination.",
        source: "learning",
        evidence: ["msg:ses_a#msg_1"],
        confidence: 0.7,
      },
    ],
    evidence: ["msg:ses_a#msg_1"],
    confidence: 0.7,
    createdBy: "dev-test",
    createdAt: "2026-12-11T09:00:00.000Z",
    updatedAt: "2026-12-11T09:00:00.000Z",
    sourceSessions: ["ses_a"],
    contentHash: "sha256:test",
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

describe("learning audit", () => {
  it("commits candidates + schedule + audit and can undo the batch", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const first = candidate("cand-000000000001");
    const second = candidate("cand-000000000002");
    const committed = await commitReview(project, "backend", {
      batch: batch(),
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      candidates: [first, second],
      rejected: [],
      stats: { sessions: 1, messages: 1 },
      reviewAt: "2026-12-11T10:00:00.000Z",
    });
    expect(committed.audit.status).toBe("committed");
    expect(committed.audit.changes).toHaveLength(2);
    expect(await readCandidate(project, "backend", first.id)).toBeTruthy();
    expect((await readAudit(project, "backend", committed.audit.batch))?.status).toBe(
      "committed",
    );
    const schedule = await readSchedule(project, "backend");
    expect(schedule.lastReviewAt).toBe("2026-12-11T10:00:00.000Z");
    expect(schedule.cursor["dev-test"]?.sessions.ses_a?.lastMessageID).toBe("msg_1");

    await expect(
      undoBatch(project, "backend", committed.audit.batch, "dev-other"),
    ).rejects.toThrow("another device");

    const undone = await undoBatch(project, "backend", committed.audit.batch, "dev-test");
    expect(undone.restored).toHaveLength(2);
    expect(await readCandidate(project, "backend", first.id)).toBeUndefined();
    const after = await readSchedule(project, "backend");
    expect(after.lastReviewDate).toBeNull();
    expect(after.cursor["dev-test"]).toBeUndefined();
    const undoAudit = await readAudit(project, "backend", undone.undoBatch);
    expect(undoAudit?.kind).toBe("undo");
    expect(undoAudit?.of).toBe(committed.audit.batch);

    await expect(
      undoBatch(project, "backend", committed.audit.batch, "dev-test"),
    ).rejects.toThrow("changed since review");
  });

  it("refuses to undo when a candidate was edited after review", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const value = candidate("cand-000000000003");
    const committed = await commitReview(project, "backend", {
      batch: batch(),
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      candidates: [value],
      rejected: [],
      stats: {},
      reviewAt: "2026-12-11T10:00:00.000Z",
    });
    const file = candidateFilePath(project, "backend", value.id);
    await writeFile(file, `${await readFile(file, "utf8")}\n`);
    await expect(
      undoBatch(project, "backend", committed.audit.batch, "dev-test"),
    ).rejects.toThrow("candidate changed since review");
  });

  it("reconciles partial prepared audits by restoring before state", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const schedule = await readSchedule(project, "backend");
    const path = candidateFilePath(project, "backend", "cand-000000000004");
    const before = `${JSON.stringify(candidate("cand-000000000004"), null, 2)}\n`;
    const after = `${JSON.stringify({ ...candidate("cand-000000000004"), confidence: 0.9 }, null, 2)}\n`;
    await writeFile(path, after);
    const missingPath = `.oh-my-team/agents/backend/learning/candidates/cand-000000000006.json`;
    const missingAfter = `${JSON.stringify(candidate("cand-000000000006"), null, 2)}\n`;
    const audit = beginAudit({
      batch: "learn-20261211T100000Z-test-aaaa",
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      changes: [
        {
          path: `.oh-my-team/agents/backend/learning/candidates/cand-000000000004.json`,
          before,
          after,
          beforeHash: sha256(before),
          afterHash: sha256(after),
        },
        {
          path: missingPath,
          before: null,
          after: missingAfter,
          beforeHash: null,
          afterHash: sha256(missingAfter),
        },
      ],
      scheduleBefore: scheduleSnapshot(schedule, "dev-test"),
      scheduleAfter: scheduleSnapshot(schedule, "dev-test"),
      rejected: [],
    });
    await writeAudit(project, "backend", audit);
    const result = await reconcileAudits(project, "backend");
    expect(result.rolledBack).toBe(1);
    expect(await readFile(path, "utf8")).toBe(before);
    expect((await readAudit(project, "backend", audit.batch))?.status).toBe("rolled-back");
  });

  it("serializes with memory maintenance using project lock then scope lock", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const scope = { kind: "agent" as const, role: "backend" };
    const value = candidate("cand-000000000007");
    const maintenance = withMemoryProjectLock(project, () =>
      mutateMemory(
        project,
        scope,
        () => ({ ops: [{ op: "add", text: "Maintenance fact" }], reason: "review" }),
        "backend",
        { projectLockHeld: true },
      ),
    );
    const learning = withMemoryProjectLock(project, () =>
      commitReview(project, "backend", {
        batch: batch(),
        agent: "backend",
        scope: "agent:backend",
        deviceID: "dev-test",
        trigger: "manual",
        candidates: [value],
        rejected: [],
        stats: {},
        reviewAt: "2026-12-11T10:00:00.000Z",
      }),
    );
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("learning/maintenance deadlock")), 3_000),
    );
    const [memory, committed] = await Promise.race([
      Promise.all([maintenance, learning]),
      timeout.then(() => {
        throw new Error("learning/maintenance deadlock");
      }),
    ]);
    expect(memory.entries.some((entry) => entry.text === "Maintenance fact")).toBe(true);
    expect(committed.audit.status).toBe("committed");
  });

  it("marks a fully written prepared audit committed", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const schedule = await readSchedule(project, "backend");
    const path = candidateFilePath(project, "backend", "cand-000000000005");
    const after = `${JSON.stringify(candidate("cand-000000000005"), null, 2)}\n`;
    await writeFile(path, after);
    const audit = beginAudit({
      batch: "learn-20261211T100001Z-test-bbbb",
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      changes: [
        {
          path: `.oh-my-team/agents/backend/learning/candidates/cand-000000000005.json`,
          before: null,
          after,
          beforeHash: null,
          afterHash: sha256(after),
        },
      ],
      scheduleBefore: scheduleSnapshot(schedule, "dev-test"),
      scheduleAfter: scheduleSnapshot(schedule, "dev-test"),
      rejected: [],
    });
    await writeAudit(project, "backend", audit);
    const result = await reconcileAudits(project, "backend");
    expect(result.committed).toBe(1);
    expect((await readAudit(project, "backend", audit.batch))?.status).toBe("committed");
    expect((await listAudits(project, "backend")).length).toBe(1);
  });

  it("refuses a forged prepared audit that targets a project file", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const readme = join(project, "README.md");
    const original = "original readme\n";
    await writeFile(readme, original, "utf8");
    const schedule = await readSchedule(project, "backend");
    const before = "pwned\n";
    const audit = beginAudit({
      batch: "learn-20261211T100002Z-test-dddd",
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      changes: [
        {
          path: "README.md",
          before,
          after: original,
          beforeHash: sha256(before),
          afterHash: sha256(original),
        },
      ],
      scheduleBefore: scheduleSnapshot(schedule, "dev-test"),
      scheduleAfter: scheduleSnapshot(schedule, "dev-test"),
      rejected: [],
    });
    await writeAudit(project, "backend", audit);

    const result = await reconcileAudits(project, "backend");
    expect(result.invalid).toBe(1);
    expect(await readFile(readme, "utf8")).toBe(original);
    expect((await readAudit(project, "backend", audit.batch))?.status).toBe("failed");
  });

  it("refuses to undo a forged committed audit outside learning candidates", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const readme = join(project, "README.md");
    const original = "original readme\n";
    await writeFile(readme, original, "utf8");
    const schedule = await readSchedule(project, "backend");
    const base = beginAudit({
      batch: "learn-20261211T100003Z-test-eeee",
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      changes: [
        {
          path: "README.md",
          before: "pwned\n",
          after: original,
          beforeHash: sha256("pwned\n"),
          afterHash: sha256(original),
        },
      ],
      scheduleBefore: scheduleSnapshot(schedule, "dev-test"),
      scheduleAfter: scheduleSnapshot(schedule, "dev-test"),
      rejected: [],
    });
    const audit = { ...base, status: "committed" as const, finishedAt: new Date().toISOString() };
    await writeAudit(project, "backend", audit);

    await expect(
      undoBatch(project, "backend", audit.batch, "dev-test"),
    ).rejects.toThrow(/outside|invalid/i);
    expect(await readFile(readme, "utf8")).toBe(original);
  });
});
