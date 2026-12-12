import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { applyShellPolicy } from "./shell-policy.js";
import type { Ctx } from "./state-sync.js";

const execFileAsync = promisify(execFile);

/** Built-in OpenCode tool that opens the native masked secret prompt. */
export const SECRET_TOOL = "request_secret";
/** Team secrets are machine-local only; project scope is never used. */
export const SECRET_SCOPE = "global";

const SECRET_DELETE_PATTERNS: RegExp[] = [
  /\bopencode\s+api\s+delete\b[\s\S]*\/api\/experimental\/secret/i,
  /\bcurl\b[\s\S]*\/api\/experimental\/secret[\s\S]*(-X\s*DELETE|--request[= ]DELETE)/i,
  /\bcurl\b[\s\S]*(-X\s*DELETE|--request[= ]DELETE)[\s\S]*\/api\/experimental\/secret/i,
  /\bexperimental\/secret\b[\s\S]*\bDELETE\b/i,
];

interface SecretEntry {
  name: string;
  scope: string;
}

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

/** Render the host secret list without ever exposing values. */
export function formatSecretList(value: unknown): string {
  const raw = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as { data?: unknown }).data)
      ? (value as { data: unknown[] }).data
      : undefined;
  if (!raw) return "secret_list: could not read the secret list";
  const entries: SecretEntry[] = raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({
      name: typeof item.name === "string" ? item.name : "",
      scope: typeof item.scope === "string" ? item.scope : "global",
    }))
    .filter((item) => item.name.length > 0);
  if (entries.length === 0) return "secret_list: no stored secrets";
  entries.sort(
    (a, b) =>
      Number(b.scope === "global") - Number(a.scope === "global") ||
      a.name.localeCompare(b.name),
  );
  const lines = entries.slice(0, 50).map((entry) => `${entry.name} (${entry.scope})`);
  if (entries.length > 50) lines.push(`... ${entries.length - 50} more`);
  return ["secret_list:", ...lines].join("\n").slice(0, 2000);
}

async function querySecretList(): Promise<unknown> {
  const { stdout } = await execFileAsync("opencode", ["api", "GET", "/api/experimental/secret"], {
    timeout: 15_000,
    maxBuffer: 64 * 1024,
  });
  return JSON.parse(stdout);
}

/** Registers the read-only secret inventory tool for every team agent. */
export async function registerSecretTools(
  ctx: Ctx,
  list: () => Promise<unknown> = querySecretList,
): Promise<void> {
  const tool = ctx.tool as unknown as {
    transform?: (callback: (editor: { add: (tool: unknown) => void }) => void) => Promise<unknown>;
  };
  if (typeof tool.transform !== "function") return;
  await tool.transform((editor) => {
    editor.add({
      name: "secret_list",
      description:
        "List stored secret names and scopes; values are never returned. Check this before asking the user for a secret.",
      input: { type: "object", properties: {}, additionalProperties: false } as const,
      options: { codemode: true },
      execute: async () => {
        try {
          return { content: formatSecretList(await list()) };
        } catch (error) {
          return {
            content: `secret_list: unavailable (${error instanceof Error ? error.message : String(error)}); ask the user to check Settings → Secrets`,
          };
        }
      },
    });
  });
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
    applyShellPolicy(name, input);
  });
}
