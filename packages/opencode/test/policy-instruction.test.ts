import { describe, expect, it } from "vitest";
import { createTeamState } from "@oh-my-team/core";
import { POLICY_VERSION, publishPolicyInstructions } from "../src/policy-instruction.js";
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
  const removes: Array<{ sessionID: string; key: string }> = [];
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
          remove: async (input: { sessionID: string; key: string }) => {
            removes.push(input);
            store.get(input.sessionID)?.delete(input.key);
          },
        },
      },
    },
  } as unknown as Ctx;
  return { ctx, puts, removes };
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

  it("keeps the wake and sleep rules in the policy text", async () => {
    const { ctx, puts } = fakeCtx();
    await publishPolicyInstructions(ctx, "/tmp/oh-my-team-policy", state());
    const chief = puts.find((put) => put.key === "oh-my-team.policy.chief")?.value ?? "";
    const worker = puts.find((put) => put.key === "oh-my-team.policy.worker")?.value ?? "";
    expect(chief).toContain("wake");
    expect(chief).toContain("sleep >10s");
    expect(chief).toContain("后台运行");
    expect(worker).toContain("后台运行");
    expect(worker).not.toContain("team_wait");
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

  it("removes an old delta when the agent prompt already has the policy", async () => {
    const value = state();
    value.managerSessionID = undefined;
    const { ctx, puts, removes } = fakeCtx();
    await publishPolicyInstructions(ctx, "/tmp/oh-my-team-policy", value);
    expect(puts).toHaveLength(1);

    (ctx as unknown as { agent: { get: () => Promise<{ data: { system: string } }> } }).agent = {
      get: async () => ({ data: { system: "## 长任务与验证" } }),
    };
    const result = await publishPolicyInstructions(ctx, "/tmp/oh-my-team-policy", value);
    expect(result).toEqual({ chief: false, workers: 0 });
    expect(puts).toHaveLength(1);
    expect(removes).toHaveLength(1);
  });

});
