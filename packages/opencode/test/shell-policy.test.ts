import { describe, expect, it } from "vitest";
import { applyShellPolicy, blockingSleepSeconds } from "../src/shell-policy.js";

describe("shell policy", () => {
  it("detects foreground sleeps over 10 seconds", () => {
    expect(blockingSleepSeconds("sleep 120; echo waited")).toBe(120);
    expect(blockingSleepSeconds("sleep 2m && echo done")).toBe(120);
    expect(blockingSleepSeconds("sleep 5")).toBeUndefined();
    expect(blockingSleepSeconds("sudo sleep 60")).toBe(60);
    expect(blockingSleepSeconds("bash -lc 'sleep 60'")).toBe(60);
    expect(blockingSleepSeconds("python -c 'time.sleep(60)'")).toBe(60);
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

});
