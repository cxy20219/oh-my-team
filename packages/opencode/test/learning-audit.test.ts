import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { mutateMemory, memoryFile, memoryPaths, readEntries, withMemoryProjectLock } from "../src/memory-store.js";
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

function skillCandidate(id: string): LearningCandidate {
  const { ops: _ops, ...base } = candidate(id);
  return {
    ...base,
    kind: "skill",
    op: "candidate",
    proposedSkillID: "auto-memory-skill",
    title: "Auto memory skill",
    description: "A skill candidate committed alongside memory auto-apply.",
    trigger: ["memory"],
    keywords: ["auto-apply"],
    body: "A skill candidate that must still be written when memory auto-apply fails.",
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
    expect(committed.audit.changes).toHaveLength(3);
    expect(await readCandidate(project, "backend", first.id)).toBeTruthy();
    expect((await readAudit(project, "backend", committed.audit.batch))?.status).toBe(
      "committed",
    );
    const schedule = await readSchedule(project, "backend");
    expect(schedule.lastReviewAt).toBe("2026-12-11T10:00:00.000Z");
    // A manual review must not consume the once-per-day daily review slot.
    expect(schedule.lastReviewDate).toBeNull();
    expect(schedule.cursor["dev-test"]?.sessions.ses_a?.lastMessageID).toBe("msg_1");

    await expect(
      undoBatch(project, "backend", committed.audit.batch, "dev-other"),
    ).rejects.toThrow("another device");

    const undone = await undoBatch(project, "backend", committed.audit.batch, "dev-test");
    expect(undone.restored).toHaveLength(3);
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

  it("advances lastReviewDate only for a daily review", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const manual = await commitReview(project, "backend", {
      batch: batch(),
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      candidates: [],
      rejected: [],
      stats: {},
      reviewAt: "2026-12-11T10:00:00.000Z",
    });
    expect((await readSchedule(project, "backend")).lastReviewDate).toBeNull();
    expect((await readAudit(project, "backend", manual.audit.batch))?.trigger).toBe(
      "manual",
    );

    const daily = await commitReview(project, "backend", {
      batch: batch(),
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "daily",
      candidates: [],
      rejected: [],
      stats: {},
      reviewAt: "2026-12-11T11:00:00.000Z",
    });
    expect((await readSchedule(project, "backend")).lastReviewDate).toBe("2026-12-11");
    expect((await readAudit(project, "backend", daily.audit.batch))?.trigger).toBe(
      "daily",
    );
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

  it("applies memory candidates and restores memory.md on undo", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const memoryPath = memoryFile(project, { kind: "agent", role: "backend" });
    const before = "# Agent Memory: backend\n";
    await writeFile(memoryPath, before, "utf8");
    const value = candidate("cand-000000000010");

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

    expect(await readFile(memoryPath, "utf8")).toContain("Use cursor pagination.");
    const memoryChange = committed.audit.changes.find(
      (change) => change.path === ".oh-my-team/agents/backend/memory.md",
    );
    expect(memoryChange).toMatchObject({
      before,
      beforeHash: sha256(before),
    });
    expect(memoryChange?.after).toContain("Use cursor pagination.");

    await undoBatch(project, "backend", committed.audit.batch, "dev-test");
    expect(await readFile(memoryPath, "utf8")).toBe(before);
  });

  it("applies memory add/update/remove ops and restores the original file on undo", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const seed = await mutateMemory(
      project,
      { kind: "agent", role: "backend" },
      () => ({
        ops: [
          { op: "add", text: "First existing memory fact." },
          { op: "add", text: "Second existing memory fact." },
        ],
        reason: "seed",
      }),
      "seed",
    );
    const memoryPath = memoryFile(project, { kind: "agent", role: "backend" });
    const before = await readFile(memoryPath, "utf8");
    const firstID = seed.entries[0]!.id;
    const secondID = seed.entries[1]!.id;
    const value: LearningCandidate = {
      ...candidate("cand-000000000014"),
      ops: [
        {
          op: "update",
          id: firstID,
          text: "Updated existing memory fact.",
          source: "learning",
          evidence: ["msg:ses_a#msg_1"],
          confidence: 0.8,
        },
        {
          op: "remove",
          id: secondID,
          source: "learning",
          evidence: ["msg:ses_a#msg_1"],
          confidence: 0.8,
        },
      ],
    };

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
    const after = await readFile(memoryPath, "utf8");
    expect(after).toContain("Updated existing memory fact.");
    expect(after).not.toContain("Second existing memory fact.");
    expect(committed.audit.changes.some((change) => change.path.endsWith("memory.md"))).toBe(true);

    await undoBatch(project, "backend", committed.audit.batch, "dev-test");
    expect(await readFile(memoryPath, "utf8")).toBe(before);
  });

  it("applies memory over the limit when resident entries can move to topics", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    await mutateMemory(
      project,
      { kind: "agent", role: "backend" },
      () => ({
        ops: [{ op: "add", text: `old:${"x".repeat(896)}` }],
        reason: "seed",
      }),
      "backend",
    );
    const migratable: LearningCandidate = {
      ...candidate("cand-000000000017"),
      ops: [
        {
          op: "add",
          text: `new:${"y".repeat(396)}`,
          source: "learning",
          evidence: ["msg:ses_a#msg_1"],
          confidence: 0.7,
        },
      ],
    };

    const committed = await commitReview(project, "backend", {
      batch: batch(),
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      candidates: [migratable],
      rejected: [],
      stats: {},
      reviewAt: "2026-12-11T10:00:00.000Z",
    });

    expect(committed.audit.status).toBe("committed");
    expect(committed.audit.stats?.memorySkipped).not.toBe(true);
    const entries = await readEntries(project, { kind: "agent", role: "backend" });
    expect(entries.some((entry) => entry.topic === "earlier")).toBe(true);
    expect(entries.filter((entry) => !entry.topic).every((entry) => entry.text.startsWith("new:"))).toBe(true);
    expect((await readFile(memoryFile(project, { kind: "agent", role: "backend" }), "utf8")).includes("topic: earlier")).toBe(true);
  });

  it("records memorySkipped when memory exceeds the limit without blocking skill candidates", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const oversized: LearningCandidate = {
      ...candidate("cand-000000000015"),
      ops: [
        {
          op: "add",
          text: "x".repeat(1_500),
          source: "learning",
          evidence: ["msg:ses_a#msg_1"],
          confidence: 0.7,
        },
      ],
    };
    const skill = skillCandidate("cand-000000000016");

    const committed = await commitReview(project, "backend", {
      batch: batch(),
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      candidates: [oversized, skill],
      rejected: [],
      stats: {},
      reviewAt: "2026-12-11T10:00:00.000Z",
    });

    expect(committed.audit.status).toBe("committed");
    expect(committed.audit.stats?.memorySkipped).toBe(true);
    expect(await readCandidate(project, "backend", skill.id)).toBeTruthy();
  });

  it("applies team-scope memory candidates to team memory", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const teamPath = memoryPaths(project).team;
    const before = "# Team Memory\n";
    await mkdir(join(project, ".oh-my-team", "memory"), { recursive: true });
    await writeFile(teamPath, before, "utf8");
    const value = candidate("cand-000000000011");

    const committed = await commitReview(project, "chief", {
      batch: batch(),
      agent: "chief",
      scope: "team",
      deviceID: "dev-test",
      trigger: "manual",
      candidates: [value],
      rejected: [],
      stats: {},
      reviewAt: "2026-12-11T10:00:00.000Z",
    });

    expect(await readFile(teamPath, "utf8")).toContain("Use cursor pagination.");
    expect(
      committed.audit.changes.some((change) => change.path === ".oh-my-team/memory/team.md"),
    ).toBe(true);

    await undoBatch(project, "chief", committed.audit.batch, "dev-test");
    expect(await readFile(teamPath, "utf8")).toBe(before);
  });

  it("records memorySkipped without blocking skill candidates", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const badMemory: LearningCandidate = {
      ...candidate("cand-000000000012"),
      ops: [
        {
          op: "remove",
          id: "missing-entry",
          source: "learning",
          evidence: ["msg:ses_a#msg_1"],
          confidence: 0.7,
        },
      ],
    };
    const skill = skillCandidate("cand-000000000013");

    const committed = await commitReview(project, "backend", {
      batch: batch(),
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-test",
      trigger: "manual",
      candidates: [badMemory, skill],
      rejected: [],
      stats: {},
      reviewAt: "2026-12-11T10:00:00.000Z",
    });

    expect(committed.audit.status).toBe("committed");
    expect(committed.audit.stats?.memorySkipped).toBe(true);
    expect(await readCandidate(project, "backend", skill.id)).toBeTruthy();
  });
});
