import { describe, expect, it } from "vitest";
import { watchEvents } from "../src/index.js";
import type { Ctx } from "../src/state-sync.js";

describe("watchEvents", () => {
  it("subscribes to the events used by the handler", async () => {
    let subscribed: { types?: readonly string[] } | undefined;
    const ctx = {
      options: {},
      event: {
        subscribe: (input: { types?: readonly string[] }) => {
          subscribed = input;
          return (async function* () {})();
        },
      },
      session: { prompt: async () => undefined },
    } as unknown as Ctx;

    await watchEvents(ctx, "/tmp/oh-my-team-watch-events", new AbortController());
    expect(subscribed?.types).toEqual(
      expect.arrayContaining([
        "session.compaction.ended",
        "session.tool.input.started",
        "session.tool.called",
        "session.tool.success",
        "session.tool.failed",
        "session.step.started",
        "session.step.ended",
        "session.text.started",
        "session.text.ended",
      ]),
    );
  });
});
