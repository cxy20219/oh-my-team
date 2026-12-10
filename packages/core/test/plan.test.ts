import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPlan, validatePlan, writePlan } from "../src/index.js";

describe("team plan", () => {
  it("accepts a plan with unique workstreams", () => {
    const errors = validatePlan({
      goal: "ship",
      acceptance: ["tests pass"],
      workstreams: [
        {
          role: "backend",
          title: "后端开发",
          deliverable: "API",
          files: ["server/"],
          acceptance: ["go test ./..."],
        },
        {
          role: "test",
          title: "功能测试",
          deliverable: "acceptance",
          files: ["tests/"],
          acceptance: ["run smoke"],
        },
      ],
    });
    expect(errors).toEqual([]);
  });

  it("rejects duplicate roles and missing fields", () => {
    const errors = validatePlan({
      goal: "",
      acceptance: [],
      workstreams: [
        { role: "backend", title: "", deliverable: "", files: [], acceptance: [] },
        { role: "backend", title: "后端开发", deliverable: "API", files: ["a"], acceptance: ["x"] },
      ],
    });
    expect(errors).toContain("goal is required");
    expect(errors).toContain("duplicate workstream role: backend");
  });

  it("rejects duplicate or reserved agents", () => {
    const errors = validatePlan({
      goal: "ship",
      acceptance: ["tests pass"],
      workstreams: [
        {
          role: "backend",
          agent: "team-backend",
          title: "后端开发",
          deliverable: "API",
          files: ["server/"],
          acceptance: ["go test ./..."],
        },
        {
          role: "frontend",
          agent: "team-backend",
          title: "前端开发",
          deliverable: "UI",
          files: ["web/"],
          acceptance: ["npm test"],
        },
        {
          role: "test",
          agent: "chief",
          title: "功能测试",
          deliverable: "tests",
          files: ["tests/"],
          acceptance: ["run smoke"],
        },
      ],
    });
    expect(errors).toContain("duplicate workstream agent: team-backend");
    expect(errors).toContain("workstreams[2].agent is reserved: chief");
  });
});

describe("plan file", () => {
  it("writes and reads the plan with its base", async () => {
    const root = await mkdtemp(join(tmpdir(), "oh-my-team-plan-"));
    try {
      const plan = {
        goal: "ship",
        acceptance: ["tests pass"],
        workstreams: [
          {
            role: "backend",
            title: "后端开发",
            deliverable: "API",
            files: ["server/"],
            acceptance: ["go test ./..."],
          },
        ],
      };
      await writePlan(root, plan, "main");
      const loaded = await readPlan(root);
      expect(loaded?.base).toBe("main");
      expect(loaded?.plan.goal).toBe("ship");
      expect(loaded?.plan.workstreams[0]?.role).toBe("backend");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
