import { describe, expect, it } from "vitest";
import {
  SECRET_SCOPE,
  applySecretPolicy,
  forceSecretScope,
  formatSecretList,
  isSecretDeleteCommand,
  registerSecretPolicy,
  registerSecretTools,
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
    expect(
      isSecretDeleteCommand(
        "curl --request=DELETE https://example.test/api/experimental/secret",
      ),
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

  it("formats stored names and scopes without values", () => {
    const text = formatSecretList({
      data: [
        { name: "PROJECT_KEY", scope: "project", value: "do-not-print" },
        { name: "GLOBAL_KEY", scope: "global", value: "also-secret" },
      ],
    });
    expect(text).toContain("GLOBAL_KEY (global)");
    expect(text).toContain("PROJECT_KEY (project)");
    expect(text).not.toContain("do-not-print");
    expect(text).not.toContain("also-secret");
    expect(formatSecretList({ data: [] })).toBe("secret_list: no stored secrets");
    expect(formatSecretList("bad")).toContain("could not read");
  });

  it("registers a read-only secret_list tool", async () => {
    let added: {
      execute: (input: unknown, context: unknown) => Promise<{ content: string }>;
    } | undefined;
    const ctx = {
      tool: {
        transform: async (callback: (editor: { add: (tool: unknown) => void }) => void) => {
          callback({ add: (tool: unknown) => { added = tool as typeof added; } });
        },
      },
    };
    await registerSecretTools(ctx as never, async () => ({
      data: [{ name: "API_KEY", scope: "global" }],
    }));
    expect(added).toBeDefined();
    const result = await added!.execute({}, {});
    expect(result.content).toContain("API_KEY (global)");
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
    expect(() =>
      callback!({ tool: "shell", input: { command: "sleep 60; echo waited" } }),
    ).toThrow(/blocking sleep/);
  });
});
