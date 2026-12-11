import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LearningBatch } from "../src/learning-cursor.js";
import {
  beginAudit,
  commitReview,
  reconcileAudits,
  scheduleSnapshot,
  sha256,
  undoBatch,
} from "../src/learning-audit.js";
import { validateLearningOps } from "../src/learning-extract.js";
import {
  candidateFilePath,
  ensureLearningWorkspace,
  listAudits,
  listCandidates,
  readAudit,
  readCandidate,
  readSchedule,
  writeAudit,
  writeCandidate,
  type LearningCandidate,
} from "../src/learning-store.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-cand-"));
  roots.push(value);
  return value;
}

function batch(): LearningBatch {
  return {
    text: "[m1] user: cursor pagination\n[m2] assistant: noted",
    messages: [
      {
        ref: "m1",
        sessionID: "ses_a",
        messageID: "msg_1",
        type: "user",
        text: "use cursor pagination",
      },
      {
        ref: "m2",
        sessionID: "ses_a",
        messageID: "msg_2",
        type: "assistant",
        text: "noted",
      },
    ],
    sessions: 1,
    chars: 30,
    truncated: false,
    warnings: [],
    latest: { ses_a: { messageID: "msg_2" } },
    refs: { m1: "ses_a#msg_1", m2: "ses_a#msg_2" },
  };
}

function extractInput(evidence: string[], confidence: number) {
  return {
    role: "backend",
    scope: "agent" as const,
    activeMemory: [],
    activeSkills: [],
    batch: batch(),
    deviceID: "dev-verify",
    now: "2026-12-11T10:00:00.000Z",
    evidence,
    confidence,
  };
}

function memoryCandidate(
  evidence: string[],
  confidence = 0.7,
  text = "List endpoints use cursor pagination.",
): LearningCandidate {
  const result = validateLearningOps(
    {
      memoryOps: [
        {
          op: "add",
          text,
          evidence,
          confidence,
        },
      ],
    },
    extractInput(evidence, confidence),
  );
  expect(result.candidates).toHaveLength(1);
  return result.candidates[0]!;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("self-improve P1 verification: candidates and audit", () => {
  it("drops entries without evidence and keeps only evidenced candidates", () => {
    const result = validateLearningOps(
      {
        memoryOps: [
          { op: "add", text: "Unsupported durable fact", confidence: 0.9 },
        ],
        skillOps: [
          {
            op: "candidate",
            title: "Pagination",
            description: "Use cursor pagination for list endpoints.",
            trigger: ["pagination", "cursor"],
            body: "Prefer cursor pagination for large list endpoints instead of offsets.",
            confidence: 0.9,
          },
        ],
      },
      extractInput([], 0.9),
    );
    expect(result.candidates).toEqual([]);
    expect(result.rejected.filter((item) => item.reason === "missing-evidence")).toHaveLength(2);

    const valid = validateLearningOps(
      {
        memoryOps: [
          {
            op: "add",
            text: "List endpoints use cursor pagination.",
            evidence: ["msg:m1"],
            confidence: 0.7,
          },
        ],
      },
      extractInput([], 0.7),
    );
    expect(valid.candidates).toHaveLength(1);
    expect(valid.candidates[0]?.auditBatch).toBeNull();
    expect(valid.candidates[0]?.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("content-addresses candidates and merges evidence/confidence under one file", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const first = memoryCandidate(["msg:m1"], 0.6);
    const second = memoryCandidate(["msg:m2"], 0.9);
    expect(first.id).toBe(second.id);

    const savedFirst = await writeCandidate(project, "backend", first);
    const savedSecond = await writeCandidate(project, "backend", second);
    expect(savedSecond.id).toBe(savedFirst.id);
    expect(savedSecond.evidence).toEqual(["msg:ses_a#msg_1", "msg:ses_a#msg_2"]);
    expect(savedSecond.confidence).toBe(0.9);
    const files = (await readdir(join(project, ".oh-my-team", "agents", "backend", "learning", "candidates")))
      .filter((name) => name.endsWith(".json"));
    expect(files).toEqual([`${first.id}.json`]);
  });

  it("binds committed candidates to the audit batch and verifies hashes on undo", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const candidate = memoryCandidate(["msg:m1"]);
    const committed = await commitReview(project, "backend", {
      batch: batch(),
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-verify",
      trigger: "manual",
      candidates: [candidate],
      rejected: [],
      stats: { messages: 2 },
      reviewAt: "2026-12-11T10:00:00.000Z",
    });

    expect(committed.audit.status).toBe("committed");
    expect(committed.audit.changes).toHaveLength(1);
    const stored = await readCandidate(project, "backend", candidate.id);
    expect(stored?.auditBatch).toBe(committed.audit.batch);
    expect((await readAudit(project, "backend", committed.audit.batch))?.status).toBe("committed");
    expect(
      (await readSchedule(project, "backend")).cursor["dev-verify"]?.sessions.ses_a?.lastMessageID,
    ).toBe("msg_2");

    const file = candidateFilePath(project, "backend", candidate.id);
    const original = await readFile(file, "utf8");
    await writeFile(file, `${original}\n`, "utf8");
    await expect(
      undoBatch(project, "backend", committed.audit.batch, "dev-verify"),
    ).rejects.toThrow("changed since review");

    await writeFile(file, original, "utf8");
    const undone = await undoBatch(project, "backend", committed.audit.batch, "dev-verify");
    expect(undone.restored).toHaveLength(1);
    expect(await readCandidate(project, "backend", candidate.id)).toBeUndefined();
    const restored = await readSchedule(project, "backend");
    expect(restored.lastReviewDate).toBeNull();
    expect(restored.cursor["dev-verify"]).toBeUndefined();
    expect((await readAudit(project, "backend", undone.undoBatch))?.kind).toBe("undo");
  });

  it("rolls back a partially written prepared audit", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const schedule = await readSchedule(project, "backend");

    const written = memoryCandidate(["msg:m1"]);
    const writtenPath = candidateFilePath(project, "backend", written.id);
    const writtenText = `${JSON.stringify(written, null, 2)}\n`;
    await mkdir(join(project, ".oh-my-team", "agents", "backend", "learning", "candidates"), {
      recursive: true,
    });
    await writeFile(writtenPath, writtenText, "utf8");

    const untouched = memoryCandidate(
      ["msg:m2"],
      0.7,
      "Another durable fact for the rollback path.",
    );
    const untouchedPath = candidateFilePath(project, "backend", untouched.id);
    const beforeText = `${JSON.stringify(untouched, null, 2)}\n`;
    await writeFile(untouchedPath, beforeText, "utf8");
    const missingAfter = `${JSON.stringify({ ...untouched, confidence: 0.95 }, null, 2)}\n`;

    const audit = beginAudit({
      batch: "learn-20261211t100003z-veri-ddd4",
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-verify",
      trigger: "manual",
      changes: [
        {
          path: `.oh-my-team/agents/backend/learning/candidates/${written.id}.json`,
          before: null,
          after: writtenText,
          beforeHash: null,
          afterHash: sha256(writtenText),
        },
        {
          path: `.oh-my-team/agents/backend/learning/candidates/${untouched.id}.json`,
          before: beforeText,
          after: missingAfter,
          beforeHash: sha256(beforeText),
          afterHash: sha256(missingAfter),
        },
      ],
      scheduleBefore: scheduleSnapshot(schedule, "dev-verify"),
      scheduleAfter: scheduleSnapshot(schedule, "dev-verify"),
      rejected: [],
    });
    await writeAudit(project, "backend", audit);

    const result = await reconcileAudits(project, "backend");
    expect(result.rolledBack).toBe(1);
    expect(await readCandidate(project, "backend", written.id)).toBeUndefined();
    expect(await readCandidate(project, "backend", untouched.id)).toBeTruthy();
    expect((await readAudit(project, "backend", audit.batch))?.status).toBe("rolled-back");
  });

  it("reconciles prepared audits to committed/removed and skips corrupt files", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const schedule = await readSchedule(project, "backend");

    const candidate = memoryCandidate(["msg:m1"]);
    const path = candidateFilePath(project, "backend", candidate.id);
    const after = `${JSON.stringify({ ...candidate, auditBatch: "learn-test-batch" }, null, 2)}\n`;
    await mkdir(join(project, ".oh-my-team", "agents", "backend", "learning", "candidates"), {
      recursive: true,
    });
    await writeFile(path, after, "utf8");

    const committedAudit = beginAudit({
      batch: "learn-20261211t100000z-veri-aaa1",
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-verify",
      trigger: "manual",
      changes: [
        {
          path: `.oh-my-team/agents/backend/learning/candidates/${candidate.id}.json`,
          before: null,
          after,
          beforeHash: null,
          afterHash: sha256(after),
        },
      ],
      scheduleBefore: scheduleSnapshot(schedule, "dev-verify"),
      scheduleAfter: scheduleSnapshot(schedule, "dev-verify"),
      rejected: [],
    });
    await writeAudit(project, "backend", committedAudit);

    const removedAudit = beginAudit({
      batch: "learn-20261211t100001z-veri-bbb2",
      agent: "backend",
      scope: "agent:backend",
      deviceID: "dev-verify",
      trigger: "manual",
      changes: [],
      scheduleBefore: scheduleSnapshot(schedule, "dev-verify"),
      scheduleAfter: scheduleSnapshot(schedule, "dev-verify"),
      rejected: [],
    });
    await writeAudit(project, "backend", removedAudit);

    const reconciled = await reconcileAudits(project, "backend");
    expect(reconciled.committed).toBe(1);
    expect(reconciled.removed).toBe(1);
    expect((await readAudit(project, "backend", committedAudit.batch))?.status).toBe("committed");
    expect(await readAudit(project, "backend", removedAudit.batch)).toBeUndefined();

    // Corrupt candidate and audit files are skipped, not surfaced as bad data.
    const learning = join(project, ".oh-my-team", "agents", "backend", "learning");
    await writeFile(join(learning, "candidates", "cand-aaaaaaaaaaaa.json"), "{broken", "utf8");
    await writeFile(join(learning, "audit", "learn-20261211t100002z-veri-ccc3.json"), "{broken", "utf8");
    expect((await listCandidates(project, "backend")).every((item) => item.id !== "cand-aaaaaaaaaaaa")).toBe(
      true,
    );
    expect((await listAudits(project, "backend")).every((item) => item.batch !== "learn-20261211t100002z-veri-ccc3")).toBe(
      true,
    );
  });
});
