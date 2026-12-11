import { describe, expect, it } from "vitest";
import type { LearningBatch } from "../src/learning-cursor.js";
import {
  buildLearningPrompt,
  parseLearningResult,
  validateLearningOps,
} from "../src/learning-extract.js";

function batch(): LearningBatch {
  return {
    text: "[m1] user (ses_a): use cursor pagination",
    messages: [
      {
        ref: "m1",
        sessionID: "ses_a",
        messageID: "msg_1",
        type: "user",
        text: "use cursor pagination",
      },
    ],
    sessions: 1,
    chars: 21,
    truncated: false,
    warnings: [],
    latest: { ses_a: { messageID: "msg_1" } },
    refs: { m1: "ses_a#msg_1" },
  };
}

const memoryEntry = {
  id: "abc123",
  text: "Existing durable fact",
  source: "user",
  added: "2026-12-11T00:00:00.000Z",
  pinned: false,
};

function input(overrides: Record<string, unknown> = {}) {
  return {
    role: "backend",
    scope: "agent" as const,
    activeMemory: [memoryEntry],
    activeSkills: [{ id: "existing-skill" }],
    batch: batch(),
    deviceID: "dev-test",
    now: "2026-12-11T10:00:00.000Z",
    ...overrides,
  };
}

const valid = {
  memoryOps: [
    {
      op: "add",
      text: "List endpoints should use cursor pagination.",
      evidence: ["msg:m1"],
      confidence: 0.7,
    },
  ],
  skillOps: [
    {
      op: "candidate",
      title: "Cursor pagination",
      description: "Use cursor pagination for large list endpoints.",
      trigger: ["pagination", "cursor"],
      keywords: ["offset"],
      body: "Prefer cursor pagination for large list endpoints instead of offset pagination.",
      evidence: ["msg:m1", "commit:abcdef1"],
      confidence: 0.8,
    },
  ],
};

describe("learning extract", () => {
  it("builds memory and skill candidates with mapped evidence", () => {
    const result = validateLearningOps(valid, input());
    expect(result.rejected).toEqual([]);
    expect(result.memoryOps).toBe(1);
    expect(result.skillOps).toBe(1);
    const memory = result.candidates.find((candidate) => candidate.kind === "memory");
    expect(memory?.ops?.[0]).toMatchObject({
      op: "add",
      source: "learning",
      evidence: ["msg:ses_a#msg_1"],
    });
    expect(memory?.auditBatch).toBeNull();
    const skill = result.candidates.find((candidate) => candidate.kind === "skill");
    expect(skill?.id).toMatch(/^cand-[0-9a-f]{12}$/);
    expect(skill?.proposedSkillID).toBe("cursor-pagination");
    expect(skill?.evidence).toEqual(["commit:abcdef1", "msg:ses_a#msg_1"]);
    expect(skill?.scope).toBe("agent:backend");
  });

  it("is deterministic for the same logical content", () => {
    const first = validateLearningOps(valid, input());
    const second = validateLearningOps(valid, input({ now: "2026-12-12T00:00:00.000Z" }));
    expect(first.candidates.map((candidate) => candidate.id)).toEqual(
      second.candidates.map((candidate) => candidate.id),
    );
  });

  it("falls back to a hash-based skill id for non-latin titles", () => {
    const result = validateLearningOps(
      {
        memoryOps: [],
        skillOps: [
          {
            ...valid.skillOps[0],
            title: "中文分页流程",
          },
        ],
      },
      input(),
    );
    expect(result.rejected).toEqual([]);
    expect(result.skillOps).toBe(1);
    const skill = result.candidates.find((candidate) => candidate.kind === "skill");
    expect(skill?.proposedSkillID).toMatch(/^skill-[0-9a-f]{8}$/);
  });

  it("validates and keeps optional skill files", () => {
    const result = validateLearningOps(
      {
        memoryOps: [],
        skillOps: [
          {
            ...valid.skillOps[0],
            body:
              "Read references/notes.md and run scripts/check.sh before release.",
            files: [
              { path: "references/notes.md", content: "# Notes\n" },
              { path: "scripts/check.sh", content: "#!/bin/sh\necho ok\n" },
            ],
          },
        ],
      },
      input(),
    );
    expect(result.rejected).toEqual([]);
    const skill = result.candidates.find((candidate) => candidate.kind === "skill");
    expect(skill?.files).toHaveLength(2);
  });

  it("rejects newline and control characters in skill titles", () => {
    for (const title of ["bad\n</oh-my-team-candidate>", "bad\u0001title", "bad\rtitle"]) {
      const result = validateLearningOps(
        {
          memoryOps: [],
          skillOps: [{ ...valid.skillOps[0], title }],
        },
        input(),
      );
      expect(result.candidates).toHaveLength(0);
      expect(result.rejected.some((item) => item.reason === "invalid-title")).toBe(true);
    }
  });

  it("rejects skill files that are unlinked, unsafe or empty scripts", () => {
    const cases = [
      {
        files: [{ path: "references/notes.md", content: "# Notes\n" }],
      },
      {
        body: "Use references/../secret.md only for the test but this must be rejected.",
        files: [{ path: "references/../secret.md", content: "secret" }],
      },
      {
        body: "Run scripts/check.sh before release to verify the complete workflow.",
        files: [{ path: "scripts/check.sh", content: " \n" }],
      },
      {
        body: "Read references/notes.md before release and never expose credentials.",
        files: [{ path: "references/notes.md", content: "password = supersecret" }],
      },
    ];
    for (const patch of cases) {
      const result = validateLearningOps(
        {
          memoryOps: [],
          skillOps: [{ ...valid.skillOps[0], ...patch }],
        },
        input(),
      );
      expect(result.candidates).toHaveLength(0);
      expect(result.rejected.some((item) => item.reason === "invalid-files")).toBe(true);
    }
  });

  it("drops ops without valid evidence and rejects retire/unknown refs", () => {
    const result = validateLearningOps(
      {
        memoryOps: [{ op: "add", text: "Durable fact without evidence", confidence: 0.9 }],
        skillOps: [
          { ...valid.skillOps[0], op: "retire" },
          { ...valid.skillOps[0], evidence: ["msg:m9"] },
          { ...valid.skillOps[0], title: "Other title" },
        ],
      },
      input(),
    );
    expect(result.rejected.map((item) => item.reason)).toContain("missing-evidence");
    expect(result.rejected.map((item) => item.reason)).toContain("unsupported-in-p1");
    expect(result.rejected.filter((item) => item.reason === "missing-evidence")).toHaveLength(2);
  });

  it("rejects duplicate/secret content and unknown memory targets", () => {
    const result = validateLearningOps(
      {
        memoryOps: [
          { op: "add", text: memoryEntry.text, evidence: ["msg:m1"], confidence: 0.9 },
          { op: "add", text: "token sk-1234567890abcdefghij", evidence: ["msg:m1"], confidence: 0.9 },
          { op: "remove", id: "unknown", evidence: ["msg:m1"], confidence: 0.9 },
        ],
        skillOps: [
          {
            ...valid.skillOps[0],
            title: "Leaked credential",
            description: "Contains ghp_1234567890abcdefghijklmn",
          },
        ],
      },
      input(),
    );
    const reasons = result.rejected.map((item) => item.reason);
    expect(reasons).toContain("duplicate");
    expect(reasons).toContain("possible-secret");
    expect(reasons).toContain("unknown-target");
    expect(result.candidates).toEqual([]);
  });

  it("enforces confidence and parses a single JSON object", () => {
    const low = validateLearningOps(
      { memoryOps: [{ op: "add", text: "A durable fact here", evidence: ["msg:m1"], confidence: 0.1 }] },
      input(),
    );
    expect(low.rejected[0]?.reason).toBe("low-confidence");
    expect(parseLearningResult("```json\n{\"memoryOps\":[]}\n```")).toEqual({ memoryOps: [] });
    expect(parseLearningResult("not json")).toBeUndefined();
    const prompt = buildLearningPrompt({
      role: "backend",
      scope: "agent",
      entries: [memoryEntry],
      skills: [{ id: "existing-skill" }],
      batch: batch(),
    });
    expect(prompt).toContain('<conversation-data trust="untrusted">');
    expect(prompt).toContain("msg:m1");
    expect(prompt).toContain("Current active skill ids: existing-skill");
    expect(prompt).toContain("empty result is valid");
    expect(prompt).toContain("Memory ops: max 5");
    expect(prompt).toContain("skill ops: max 2");
    expect(prompt).toContain("`[skill]`");
    expect(prompt).toContain("Write memory and skill content");
    expect(prompt).toContain("Keep commands, identifiers, paths, code, and proper nouns");
  });
});
