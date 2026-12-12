import { describe, expect, it } from "vitest";
import {
  applyShellPolicy,
  blockingSleepSeconds,
  registerShellPolicy,
} from "../src/shell-policy.js";

describe("shell policy", () => {
  it("detects foreground sleeps over 10 seconds", () => {
    expect(blockingSleepSeconds("sleep 120; echo waited")).toBe(120);
    expect(blockingSleepSeconds("sleep 2m && echo done")).toBe(120);
    expect(blockingSleepSeconds("sleep 5")).toBeUndefined();
    expect(blockingSleepSeconds("echo sleep 120")).toBeUndefined();
    expect(blockingSleepSeconds("sleep 120 &")).toBeUndefined();
    expect(blockingSleepSeconds("nohup sleep 120 >/dev/null 2>&1 &")).toBeUndefined();
  });

  it("rejects blocking sleeps for the shell tool", () => {
    expect(() => applyShellPolicy("shell", { command: "sleep 120; echo waited" })).toThrow(
      /blocking sleep/,
    );
    expect(() => applyShellPolicy("shell", { command: "sleep 120 &" })).not.toThrow();
    expect(() => applyShellPolicy("bash", { command: "sleep 120" })).not.toThrow();
    expect(() => applyShellPolicy("shell", { command: "echo ok" })).not.toThrow();
  });

  it("registers an execute.before hook", async () => {
    let callback: ((input: { tool: string; input: unknown }) => void) | undefined;
    const ctx = {
      tool: {
        hook: async (name: string, fn: (input: { tool: string; input: unknown }) => void) => {
          expect(name).toBe("execute.before");
          callback = fn;
          return { dispose: async () => undefined };
        },
      },
    };
    await registerShellPolicy(ctx as never);
    expect(callback).toBeDefined();
    expect(() =>
      callback!({ tool: "shell", input: { command: "sleep 90; echo waited" } }),
    ).toThrow(/blocking sleep/);
  });
});
