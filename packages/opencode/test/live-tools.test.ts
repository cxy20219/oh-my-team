import { beforeEach, describe, expect, it } from "vitest";
import {
  clearLiveTools,
  formatAge,
  liveTool,
  trackToolEvent,
} from "../src/live-tools.js";

describe("live tools", () => {
  beforeEach(() => clearLiveTools());

  it("tracks input.started and clears on matching success", () => {
    trackToolEvent({
      type: "session.tool.input.started",
      data: { sessionID: "ses_worker", id: "call_1", name: "shell" },
    });
    expect(liveTool("ses_worker")).toMatchObject({ name: "shell", callID: "call_1" });

    trackToolEvent({
      type: "session.tool.called",
      data: { sessionID: "ses_worker", id: "call_1", input: { command: "go test" } },
    });
    expect(liveTool("ses_worker")?.name).toBe("shell");

    trackToolEvent({
      type: "session.tool.success",
      data: { sessionID: "ses_worker", id: "call_1" },
    });
    expect(liveTool("ses_worker")).toBeUndefined();
  });

  it("does not clear a different call and clears on a new execution", () => {
    trackToolEvent({
      type: "session.tool.input.started",
      data: { sessionID: "ses_worker", id: "call_2", name: "execute" },
    });
    trackToolEvent({
      type: "session.tool.success",
      data: { sessionID: "ses_worker", id: "call_1" },
    });
    expect(liveTool("ses_worker")?.name).toBe("execute");

    trackToolEvent({ type: "session.execution.started", data: { sessionID: "ses_worker" } });
    expect(liveTool("ses_worker")).toBeUndefined();
  });

  it("formats ages compactly", () => {
    expect(formatAge(0)).toBe("0s");
    expect(formatAge(12_000)).toBe("12s");
    expect(formatAge(252_000)).toBe("4m12s");
    expect(formatAge(3_720_000)).toBe("1h2m");
  });
});
