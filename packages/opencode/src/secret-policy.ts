import type { Ctx } from "./state-sync.js";

/** Built-in OpenCode tool that opens the native masked secret prompt. */
export const SECRET_TOOL = "request_secret";
/** Secrets are machine-local by default; project scope must be explicit. */
export const SECRET_DEFAULT_SCOPE = "global";

/**
 * The built-in request_secret tool defaults to project scope. Team agents
 * should keep secrets on this machine instead, so fill in global scope when
 * the caller did not choose one. An explicit project/global choice is kept.
 */
export function defaultSecretScope(tool: string, input: unknown): void {
  if (tool !== SECRET_TOOL) return;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  if (value.scope === undefined || value.scope === null || value.scope === "") {
    value.scope = SECRET_DEFAULT_SCOPE;
  }
}

/** Applies the team-wide secret default to every agent's tool calls. */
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
    defaultSecretScope(name, input);
  });
}
