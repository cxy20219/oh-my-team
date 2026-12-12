import { describe, expect, it } from "vitest";
import {
  SECRET_SCOPE,
  applySecretPolicy,
  forceSecretScope,
  isSecretDeleteCommand,
  registerSecretPolicy,
} from "../src/secret-policy.js";

describe("secret policy", () => {
  it("defaults request_secret to global scope", () => {
    const input = { name: "API_KEY" };
    forceSecretScope("request_secret", input);
    expect(input).toEqual({ name: "API_KEY", scope: SECRET_SCOPE });
    expect(SECRET_SCOPE).toBe("global");
  });

  it("forces global even when project scope was requested", () => {
    const input = { name: "API_KEY", scope: "project" };
    forceSecretScope("request_secret", input);
    expect(input.scope).toBe("global");
  });

  it("treats an empty scope as unset", () => {
    const input = { name: "API_KEY", scope: "" };
    forceSecretScope("request_secret", input);
    expect(input.scope).toBe("global");
  });

  it("ignores other tools and invalid input", () => {
    const other = { name: "API_KEY" };
    forceSecretScope("vault_request", other);
    expect(other).toEqual({ name: "API_KEY" });

    expect(() => forceSecretScope("request_secret", undefined)).not.toThrow();
    expect(() => forceSecretScope("request_secret", "x")).not.toThrow();
    expect(() => forceSecretScope("request_secret", [])).not.toThrow();
  });

  it("detects obvious secret delete commands", () => {
    expect(
      isSecretDeleteCommand(
        'opencode api DELETE "/api/experimental/secret?name=X&scope=global"',
      ),
    ).toBe(true);
    expect(
      isSecretDeleteCommand("curl -X DELETE https://example.test/api/experimental/secret"),
    ).toBe(true);
    expect(
      isSecretDeleteCommand("curl https://example.test/api/experimental/secret -XDELETE"),
    ).toBe(true);
    expect(isSecretDeleteCommand("opencode api GET /api/experimental/secret")).toBe(false);
    expect(isSecretDeleteCommand("echo DELETE /api/experimental/secret")).toBe(false);
  });

  it("rejects agent-side secret deletion", () => {
    expect(() =>
      applySecretPolicy("shell", {
        command: 'opencode api DELETE "/api/experimental/secret?name=X&scope=global"',
      }),
    ).toThrow(/user-only/);
    expect(() => applySecretPolicy("vault_remove", { name: "X" })).toThrow(/user-only/);
    expect(() => applySecretPolicy("shell", { command: "echo hello" })).not.toThrow();
  });

  it("registers an execute.before hook that applies the policy", async () => {
    let callback: ((input: { tool: string; input: unknown }) => void | Promise<void>) | undefined;
    const ctx = {
      tool: {
        hook: async (
          name: string,
          fn: (input: { tool: string; input: unknown }) => void | Promise<void>,
        ) => {
          expect(name).toBe("execute.before");
          callback = fn;
          return { dispose: async () => undefined };
        },
      },
    };
    await registerSecretPolicy(ctx as never);
    expect(callback).toBeDefined();
    const input = { name: "API_KEY", scope: "project" };
    await callback!({ tool: "request_secret", input });
    expect(input).toEqual({ name: "API_KEY", scope: "global" });
    expect(() =>
      callback!({
        tool: "shell",
        input: { command: "curl -X DELETE https://x/api/experimental/secret" },
      }),
    ).toThrow(/user-only/);
  });
});
