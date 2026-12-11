import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LearningBatch } from "../src/learning-cursor.js";
import { commitReview } from "../src/learning-audit.js";
import {
  ensureLearningWorkspace,
  type LearningCandidate,
} from "../src/learning-store.js";
import {
  memoryLockCount,
  mutateMemory,
  withMemoryProjectLock,
} from "../src/memory-store.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-locks-"));
  roots.push(value);
  return value;
}

function batch(): LearningBatch {
  return {
    text: "[m1] user: lock ordering",
    messages: [
      {
        ref: "m1",
        sessionID: "ses_a",
        messageID: "msg_1",
        type: "user",
        text: "lock ordering",
      },
    ],
    sessions: 1,
    chars: 12,
    truncated: false,
    warnings: [],
    latest: { ses_a: { messageID: "msg_1" } },
    refs: { m1: "ses_a#msg_1" },
  };
}

function candidate(): LearningCandidate {
  return {
    version: 1,
    id: "cand-000000000001",
    kind: "memory",
    scope: "agent:backend",
    role: "backend",
    status: "draft",
    op: "candidate",
    ops: [
      {
        op: "add",
        text: "Learning lock fact.",
        source: "learning",
        evidence: ["msg:ses_a#msg_1"],
        confidence: 0.7,
      },
    ],
    evidence: ["msg:ses_a#msg_1"],
    confidence: 0.7,
    createdBy: "dev-verify",
    createdAt: "2026-12-11T10:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    sourceSessions: ["ses_a"],
    contentHash: "sha256:test",
    auditBatch: null,
    promotedSkillID: null,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error("learning/maintenance deadlock")),
        ms,
      );
      timer.unref?.();
    }),
  ]);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("self-improve P1 verification: learning/maintenance lock order", () => {
  it("runs project-lock -> scope-lock work concurrently without deadlock over repeated rounds", async () => {
    const project = await root();
    await ensureLearningWorkspace(project, "backend");
    const scope = { kind: "agent" as const, role: "backend" };

    for (let round = 0; round < 5; round += 1) {
      const maintenance = withMemoryProjectLock(project, () =>
        mutateMemory(
          project,
          scope,
          () => ({ ops: [{ op: "add", text: `maintenance-${round}` }], reason: "review" }),
          "backend",
          { projectLockHeld: true },
        ),
      );
      // A direct scope-lock writer must not invert the order or deadlock.
      const direct = mutateMemory(
        project,
        scope,
        () => ({ ops: [{ op: "add", text: `direct-${round}` }], reason: "remember" }),
        "backend",
      );
      const learning = withMemoryProjectLock(project, () =>
        commitReview(project, "backend", {
          batch: batch(),
          agent: "backend",
          scope: "agent:backend",
          deviceID: "dev-verify",
          trigger: "manual",
          candidates: [candidate()],
          rejected: [],
          stats: { round },
          reviewAt: new Date(Date.UTC(2026, 11, 11, 10, round)).toISOString(),
        }),
      );

      const [memory, , committed] = await withTimeout(
        Promise.all([maintenance, direct, learning]),
        5_000,
      );
      expect(memory.entries.some((entry) => entry.text === `maintenance-${round}`)).toBe(true);
      expect(committed.audit.status).toBe("committed");
    }
    expect(memoryLockCount()).toBe(0);
  });
});
