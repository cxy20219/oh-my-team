import { describe, expect, it } from "vitest";
import {
  SECRET_DEFAULT_SCOPE,
  defaultSecretScope,
  registerSecretPolicy,
} from "../src/secret-policy.js";

describe("secret policy", () => {
  it("defaults request_secret to global scope", () => {
    const input = { name: "API_KEY" };
    defaultSecretScope("request_secret", input);
    expect(input).toEqual({ name: "API_KEY", scope: SECRET_DEFAULT_SCOPE });
    expect(SECRET_DEFAULT_SCOPE).toBe("global");
  });

  it("keeps an explicit scope", () => {
    const input = { name: "API_KEY", scope: "project" };
    defaultSecretScope("request_secret", input);
    expect(input.scope).toBe("project");
  });

  it("treats an empty scope as unset", () => {
    const input = { name: "API_KEY", scope: "" };
    defaultSecretScope("request_secret", input);
    expect(input.scope).toBe("global");
  });

  it("ignores other tools and invalid input", () => {
    const other = { name: "API_KEY" };
    defaultSecretScope("vault_request", other);
    expect(other).toEqual({ name: "API_KEY" });

    expect(() => defaultSecretScope("request_secret", undefined)).not.toThrow();
    expect(() => defaultSecretScope("request_secret", "x")).not.toThrow();
    expect(() => defaultSecretScope("request_secret", [])).not.toThrow();
  });

  it("registers an execute.before hook that applies the default", async () => {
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
    const input = { name: "API_KEY" };
    await callback!({ tool: "request_secret", input });
    expect(input).toEqual({ name: "API_KEY", scope: "global" });
  });
});
