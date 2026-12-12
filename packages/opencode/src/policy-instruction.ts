import type { TeamState } from "@oh-my-team/core";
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

/**
 * Put a small append-only policy delta into active sessions. This updates the
 * original session without recreating it and leaves the cached prompt prefix
 * intact; unchanged versions are skipped.
 */
export async function publishPolicyInstructions(
  ctx: Ctx,
  state: TeamState,
): Promise<{ chief: boolean; workers: number }> {
  let chief = false;
  let workers = 0;
  if (state.managerSessionID) {
    chief = await putIfChanged(ctx, state.managerSessionID, CHIEF_KEY, CHIEF_TEXT);
  }
  for (const session of state.sessions) {
    if (!session.sessionID) continue;
    if (session.sessionID === state.managerSessionID || session.role === "chief") continue;
    if (await putIfChanged(ctx, session.sessionID, WORKER_KEY, WORKER_TEXT)) workers += 1;
  }
  return { chief, workers };
}

export function policyTexts(): { chief: string; worker: string } {
  return { chief: CHIEF_TEXT, worker: WORKER_TEXT };
}
