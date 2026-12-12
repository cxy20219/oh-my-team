import { describe, expect, it } from "vitest";
import { createTeamState } from "@oh-my-team/core";
import {
  POLICY_VERSION,
  policyTexts,
  publishPolicyInstructions,
} from "../src/policy-instruction.js";
import type { Ctx } from "../src/state-sync.js";

function state() {
  const value = createTeamState("/tmp/oh-my-team-policy", "main");
  value.managerSessionID = "ses_chief";
  value.sessions.push({
    role: "backend",
    title: "后端",
    agent: "team-backend",
    sessionID: "ses_backend",
    branch: "omt/backend",
    directory: "/tmp/oh-my-team-policy",
    status: "running",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  return value;
}

function fakeCtx() {
  const store = new Map<string, Map<string, string>>();
  const puts: Array<{ sessionID: string; key: string; value: string }> = [];
  const ctx = {
    session: {
      instructions: {
        entry: {
          list: async ({ sessionID }: { sessionID: string }) =>
            [...(store.get(sessionID)?.entries() ?? [])].map(([key, value]) => ({ key, value })),
          put: async (input: { sessionID: string; key: string; value: string }) => {
            puts.push(input);
            const entries = store.get(input.sessionID) ?? new Map();
            entries.set(input.key, input.value);
            store.set(input.sessionID, entries);
          },
        },
      },
    },
  } as unknown as Ctx;
  return { ctx, puts };
}

describe("policy instructions", () => {
  it("writes a chief and worker delta once, then skips the same version", async () => {
    const { ctx, puts } = fakeCtx();
    const first = await publishPolicyInstructions(ctx, "/tmp/oh-my-team-policy", state());
    expect(first).toEqual({ chief: true, workers: 1 });
    expect(puts).toHaveLength(2);
    expect(puts.every((put) => put.value.includes(POLICY_VERSION))).toBe(true);
    expect(puts.some((put) => put.key === "oh-my-team.policy.chief")).toBe(true);
    expect(puts.some((put) => put.key === "oh-my-team.policy.worker")).toBe(true);

    const second = await publishPolicyInstructions(ctx, "/tmp/oh-my-team-policy", state());
    expect(second).toEqual({ chief: false, workers: 0 });
    expect(puts).toHaveLength(2);
  });

  it("uses the chief policy for any chief-role session", async () => {
    const value = state();
    value.managerSessionID = undefined;
    value.sessions = [
      {
        role: "chief",
        title: "另一个 Chief",
        agent: "team-chief-2",
        sessionID: "ses_chief_2",
        branch: "main",
        directory: "/tmp/oh-my-team-policy",
        status: "running",
        current: "",
        blocker: "",
        updatedAt: new Date().toISOString(),
      },
    ];
    const { ctx, puts } = fakeCtx();
    const result = await publishPolicyInstructions(ctx, "/tmp/oh-my-team-policy", value);
    expect(result).toEqual({ chief: true, workers: 0 });
    expect(puts[0]?.key).toBe("oh-my-team.policy.chief");
  });

  it("skips a worker whose agent prompt already has the policy", async () => {
    const value = state();
    value.managerSessionID = undefined;
    const { ctx, puts } = fakeCtx();
    (ctx as unknown as { agent: { get: () => Promise<{ data: { system: string } }> } }).agent = {
      get: async () => ({ data: { system: "## 长任务与验证" } }),
    };
    const result = await publishPolicyInstructions(ctx, "/tmp/oh-my-team-policy", value);
    expect(result).toEqual({ chief: false, workers: 0 });
    expect(puts).toHaveLength(0);
  });

  it("keeps the policy text small and explicit", () => {
    const text = policyTexts();
    expect(text.chief).toContain("sleep");
    expect(text.chief).toContain("wake");
    expect(text.worker).toContain("后台运行");
  });
});
