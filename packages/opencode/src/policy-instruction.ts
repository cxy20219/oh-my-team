import type { TeamState } from "@oh-my-team/core";
import { resolveChiefAgentID } from "./chief-id.js";
import type { Ctx } from "./state-sync.js";

/** Bump when the policy delta changes; stable keys replace the previous entry. */
export const POLICY_VERSION = "2026-12-12-wait-delegate";
const CHIEF_KEY = "oh-my-team.policy.chief";
const WORKER_KEY = "oh-my-team.policy.worker";

const CHIEF_TEXT = `<oh-my-team-policy version="${POLICY_VERSION}">
- 等待 worker 时结束回合，让 wake 唤醒；不要 sleep/空转轮询/长命令阻塞对话。
- 实现、调试、测试优先派给对应角色；派活前看 team_status，有合适空闲角色就派。
- 预计超过 2 分钟的命令后台运行、写日志、短轮询；前台 sleep >10s 会被拦截。
</oh-my-team-policy>`;

const WORKER_TEXT = `<oh-my-team-policy version="${POLICY_VERSION}">
- 预计超过 2 分钟的命令后台运行、写日志、短轮询；不要 sleep/空转等待。
- 跑昂贵验证前先查团队已有结果；能复用就复用，不重复跑。
</oh-my-team-policy>`;

interface InstructionEntry {
  key?: string;
  value?: string;
}

async function putIfChanged(
  ctx: Ctx,
  sessionID: string,
  key: string,
  value: string,
): Promise<boolean> {
  const list = ctx.session.instructions.entry.list;
  if (typeof list === "function") {
    try {
      const entries = (await list({ sessionID })) as InstructionEntry[];
      const current = entries.find((entry) => entry.key === key);
      if (current?.value === value) return false;
    } catch {
      // The host may not expose list; fall through to put.
    }
  }
  try {
    await ctx.session.instructions.entry.put({ sessionID, key, value });
    return true;
  } catch {
    return false;
  }
}

async function agentHasSection(
  ctx: Ctx,
  agentID: string | undefined,
  section: string,
): Promise<boolean> {
  if (!agentID) return false;
  const agent = ctx.agent as unknown as {
    get?: (input: { agentID: string }) => Promise<{ data?: { system?: string } }>;
  };
  if (typeof agent?.get !== "function") return false;
  try {
    const value = await agent.get({ agentID });
    return typeof value.data?.system === "string" && value.data.system.includes(section);
  } catch {
    return false;
  }
}

/**
 * Put a small append-only policy delta into active sessions. This updates the
 * original session without recreating it and leaves the cached prompt prefix
 * intact; unchanged versions and sessions whose agent prompt already contains
 * the policy are skipped.
 */
export async function publishPolicyInstructions(
  ctx: Ctx,
  root: string,
  state: TeamState,
): Promise<{ chief: boolean; workers: number }> {
  const targets = new Map<string, { sessionID: string; role: string; agent?: string }>();
  if (state.managerSessionID) {
    targets.set(state.managerSessionID, { sessionID: state.managerSessionID, role: "chief" });
  }
  for (const session of state.sessions) {
    if (!session.sessionID) continue;
    const existing = targets.get(session.sessionID);
    if (existing?.role === "chief") continue;
    targets.set(session.sessionID, {
      sessionID: session.sessionID,
      role: session.role,
      ...(session.agent ? { agent: session.agent } : {}),
    });
  }

  let chief = false;
  let workers = 0;
  const resolved = await resolveChiefAgentID(root).catch(() => undefined);
  for (const target of targets.values()) {
    const isChief = target.role === "chief";
    const agentID = isChief ? (target.agent ?? resolved?.agentID) : target.agent;
    if (isChief) {
      if (await agentHasSection(ctx, agentID, "## 等待与委派")) {
        await removePolicyInstruction(ctx, target.sessionID, "chief");
        continue;
      }
      if (await putIfChanged(ctx, target.sessionID, CHIEF_KEY, CHIEF_TEXT)) chief = true;
    } else {
      if (await agentHasSection(ctx, agentID, "## 长任务与验证")) {
        await removePolicyInstruction(ctx, target.sessionID, "worker");
        continue;
      }
      if (await putIfChanged(ctx, target.sessionID, WORKER_KEY, WORKER_TEXT)) workers += 1;
    }
  }
  return { chief, workers };
}

export async function removePolicyInstruction(
  ctx: Ctx,
  sessionID: string,
  role: "chief" | "worker",
): Promise<boolean> {
  const remove = (ctx.session.instructions.entry as { remove?: (input: { sessionID: string; key: string }) => Promise<void> })
    .remove;
  if (typeof remove !== "function") return false;
  try {
    await remove({ sessionID, key: role === "chief" ? CHIEF_KEY : WORKER_KEY });
    return true;
  } catch {
    return false;
  }
}
