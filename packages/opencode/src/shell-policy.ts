import type { Ctx } from "./state-sync.js";

const SLEEP_PATTERN = /(?:^|[;&|]\s*)sleep\s+(\d+(?:\.\d+)?)\s*([smhd]?)(?=\s|$|[;&|])/gi;

function seconds(value: number, unit: string): number {
  switch (unit.toLowerCase()) {
    case "m":
      return value * 60;
    case "h":
      return value * 3_600;
    case "d":
      return value * 86_400;
    default:
      return value;
  }
}

/** Return the longest foreground sleep over 10 seconds, if any. */
export function blockingSleepSeconds(command: string): number | undefined {
  let longest: number | undefined;
  for (const match of command.matchAll(SLEEP_PATTERN)) {
    const value = Number(match[1]);
    if (!Number.isFinite(value)) continue;
    const total = seconds(value, match[2] ?? "s");
    if (total <= 10) continue;
    const rest = command.slice((match.index ?? 0) + match[0].length);
    const segment = rest.split(/[;|]/)[0] ?? "";
    // A single & backgrounds the sleep; && does not.
    if (/(^|[^&])&([^&]|$)/.test(segment)) continue;
    longest = Math.max(longest ?? 0, total);
  }
  return longest;
}

export function applyShellPolicy(tool: string, input: unknown): void {
  if (tool !== "shell") return;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const command = (input as Record<string, unknown>).command;
  if (typeof command !== "string") return;
  const blocked = blockingSleepSeconds(command);
  if (blocked !== undefined) {
    throw new Error(
      `blocking sleep of ${blocked}s is not allowed; end the turn and let wake resume you, or background it with &`,
    );
  }
}

export async function registerShellPolicy(ctx: Ctx): Promise<void> {
  const tool = ctx.tool as unknown as {
    hook?: (
      name: "execute.before",
      callback: (input: { tool: string; input: unknown }) => void,
    ) => Promise<unknown>;
  };
  if (typeof tool.hook !== "function") return;
  await tool.hook("execute.before", ({ tool: name, input }) => {
    applyShellPolicy(name, input);
  });
}
