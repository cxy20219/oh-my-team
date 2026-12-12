import { describe, expect, it } from "vitest";
import { completionDelayMs, lastAssistantFinal } from "../src/completion.js";

describe("completion fallback", () => {
  it("accepts a finished assistant message with no running tool", () => {
    expect(
      lastAssistantFinal([
        { type: "user" },
        {
          type: "assistant",
          finish: "stop",
          content: [{ type: "text" }, { type: "tool", state: { status: "completed" } }],
        },
      ]),
    ).toBe(true);
  });

  it("rejects a running tool or a non-final finish", () => {
    expect(
      lastAssistantFinal([
        {
          type: "assistant",
          finish: "stop",
          content: [{ type: "tool", state: { status: "running" } }],
        },
      ]),
    ).toBe(false);
    expect(
      lastAssistantFinal([
        {
          type: "assistant",
          finish: "tool-calls",
          content: [{ type: "text" }],
        },
      ]),
    ).toBe(false);
    expect(lastAssistantFinal([{ type: "user" }])).toBe(false);
    expect(
      lastAssistantFinal([
        { type: "assistant", finish: "stop", content: [{ type: "text" }] },
        { type: "user" },
      ]),
    ).toBe(false);
  });

  it("uses a bounded debounce", () => {
    const previous = process.env.OH_MY_TEAM_COMPLETION_DELAY_MS;
    try {
      delete process.env.OH_MY_TEAM_COMPLETION_DELAY_MS;
      expect(completionDelayMs()).toBe(5_000);
      process.env.OH_MY_TEAM_COMPLETION_DELAY_MS = "0";
      expect(completionDelayMs()).toBe(0);
      process.env.OH_MY_TEAM_COMPLETION_DELAY_MS = "bad";
      expect(completionDelayMs()).toBe(5_000);
    } finally {
      if (previous === undefined) delete process.env.OH_MY_TEAM_COMPLETION_DELAY_MS;
      else process.env.OH_MY_TEAM_COMPLETION_DELAY_MS = previous;
    }
  });
});
