import { describe, expect, it } from "vitest";
import { migrateLegacyState } from "../src/index.js";

describe("legacy state migration", () => {
  it("maps the old team state fields", () => {
    const state = migrateLegacyState("/repo", {
      base: "master",
      sessions: [
        {
          role: "backend",
          title: "后端开发",
          branch: "team/backend",
          directory: "/repo/.opencode-team/worktrees/backend",
          sessionID: "ses_1",
          status: "running",
          current: "API",
          blocker: "",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
    });
    expect(state.version).toBe(1);
    expect(state.projectRoot).toBe("/repo");
    expect(state.base).toBe("master");
    expect(state.sessions[0]).toMatchObject({
      role: "backend",
      sessionID: "ses_1",
      status: "running",
      current: "API",
    });
  });

  it("rejects duplicate roles and missing branches", () => {
    expect(() =>
      migrateLegacyState("/repo", {
        base: "master",
        sessions: [
          { role: "backend", branch: "a", directory: "/repo/a" },
          { role: "backend", branch: "b", directory: "/repo/b" },
        ],
      }),
    ).toThrow("duplicate role");
    expect(() =>
      migrateLegacyState("/repo", {
        base: "master",
        sessions: [{ role: "backend", directory: "/repo/a" }],
      }),
    ).toThrow("branch is required");
  });

  it("falls back to planned for unknown status", () => {
    const state = migrateLegacyState("/repo", {
      base: "main",
      sessions: [
        { role: "test", branch: "team/test", directory: "/repo/t", status: "unknown" },
      ],
    });
    expect(state.sessions[0]?.status).toBe("planned");
  });
});
