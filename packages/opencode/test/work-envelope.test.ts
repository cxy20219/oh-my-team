import { describe, expect, it } from "vitest";
import { renderWorkEnvelope, type WorkLike } from "../src/work-envelope.js";

function work(overrides: Partial<WorkLike> = {}): WorkLike {
  return {
    id: "work_1",
    ref: "W12",
    fromRole: "chief",
    goal: "Fix the parser",
    background: "Parser drops the last token on long input.",
    acceptance: "pnpm test passes",
    boundaries: "Do not touch the UI",
    attachments: [
      {
        name: "image.png",
        path: ".oh-my-team/works/work_1/attachments/image.png",
        purpose: "screenshot of the failure",
      },
      {
        name: "trace.txt",
        path: ".oh-my-team/works/work_1/attachments/trace.txt",
      },
    ],
    ...overrides,
  };
}

describe("work envelope", () => {
  it("renders the goal, background, attachments, acceptance and boundaries", () => {
    const envelope = renderWorkEnvelope(work(), "Chief");
    expect(envelope).toContain("[Work #W12 from Chief · 本次任务]");
    expect(envelope).toContain("Goal: Fix the parser");
    expect(envelope).toContain(
      "Background / 已确认结论: Parser drops the last token on long input.",
    );
    expect(envelope).toContain(
      "- image.png → .oh-my-team/works/work_1/attachments/image.png (screenshot of the failure)",
    );
    expect(envelope).toContain(
      "- trace.txt → .oh-my-team/works/work_1/attachments/trace.txt",
    );
    expect(envelope).toContain("Acceptance: pnpm test passes");
    expect(envelope).toContain("Boundaries: Do not touch the UI");
    expect(envelope).toContain("完成后用最终回答关闭本次工作；缺信息用 work_ask。");
    expect(envelope).toContain("---");
  });

  it("ignores historical conversation and old attachments", () => {
    const withHistory = work() as WorkLike & {
      history: Array<{ text: string }>;
      oldAttachments: Array<{ name: string }>;
    };
    withHistory.history = [{ text: "old conversation from a previous task" }];
    withHistory.oldAttachments = [{ name: "old.png" }];
    const envelope = renderWorkEnvelope(withHistory, "Chief");
    expect(envelope).not.toContain("old conversation");
    expect(envelope).not.toContain("old.png");
    expect(envelope).not.toContain("oldAttachments");
  });

  it("renders an explicit empty attachment list and falls back to the work id", () => {
    const { ref: _ref, ...withoutRef } = work({ attachments: [] });
    const envelope = renderWorkEnvelope(withoutRef, "");
    expect(envelope).toContain("[Work #work_1 from chief · 本次任务]");
    expect(envelope).toContain("Attachments:\n- (none)");
  });

  it("clips the tail goal anchor and caps the total envelope length", () => {
    const longGoal = "G".repeat(600);
    const clipped = renderWorkEnvelope(work({ goal: longGoal }), "Chief");
    const tail = clipped.slice(clipped.lastIndexOf("---") + 3).trim();
    expect(Array.from(tail).length).toBe(501);
    expect(tail.endsWith("…")).toBe(true);
    // The top Goal stays complete.
    expect(clipped).toContain(`Goal: ${longGoal}`);

    const huge = renderWorkEnvelope(
      work({ background: "B".repeat(30_000) }),
      "Chief",
    );
    expect(Array.from(huge).length).toBeLessThanOrEqual(24_000);
    expect(huge.endsWith("…(truncated; read work_status)")).toBe(true);
  });
});
