import type { Ctx } from "./state-sync.js";

/** Built-in OpenCode tool that opens the native masked secret prompt. */
export const SECRET_TOOL = "request_secret";
/** Team secrets are machine-local only; project scope is never used. */
export const SECRET_SCOPE = "global";

const SECRET_DELETE_PATTERNS: RegExp[] = [
  /\bopencode\s+api\s+delete\b[\s\S]*\/api\/experimental\/secret/i,
  /\bcurl\b[\s\S]*\/api\/experimental\/secret[\s\S]*(-X\s*DELETE|--request\s+DELETE)/i,
  /\bcurl\b[\s\S]*(-X\s*DELETE|--request\s+DELETE)[\s\S]*\/api\/experimental\/secret/i,
  /\bexperimental\/secret\b[\s\S]*\bDELETE\b/i,
];

/**
 * The built-in request_secret tool accepts project scope. Team agents must keep
 * secrets on this machine instead, so force global scope even when a caller
 * supplied another value. Manual Settings entries are outside this policy.
 */
export function forceSecretScope(tool: string, input: unknown): void {
  if (tool !== SECRET_TOOL) return;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  value.scope = SECRET_SCOPE;
}

/** Secret deletion is user-only; agents must not delete stored values. */
export function isSecretDeleteCommand(command: string): boolean {
  return SECRET_DELETE_PATTERNS.some((pattern) => pattern.test(command));
}

export function applySecretPolicy(tool: string, input: unknown): void {
  if (tool === SECRET_TOOL) {
    forceSecretScope(tool, input);
    return;
  }
  if (tool === "vault_remove") {
    throw new Error("secret deletion is user-only; remove it in Settings → Secrets");
  }
  if (tool === "shell" && input && typeof input === "object" && !Array.isArray(input)) {
    const command = (input as Record<string, unknown>).command;
    if (typeof command === "string" && isSecretDeleteCommand(command)) {
      throw new Error("secret deletion is user-only; remove it in Settings → Secrets");
    }
  }
}

/** Applies the team-wide secret policy to every agent's tool calls. */
export async function registerSecretPolicy(ctx: Ctx): Promise<void> {
  // Older hosts and lightweight test contexts may not expose tool hooks.
  // The policy is an enhancement, so skip registration instead of failing setup.
  const tool = ctx.tool as unknown as {
    hook?: (
      name: "execute.before",
      callback: (input: { tool: string; input: unknown }) => void,
    ) => Promise<unknown>;
  };
  if (typeof tool.hook !== "function") return;
  await tool.hook("execute.before", ({ tool: name, input }) => {
    applySecretPolicy(name, input);
  });
}
