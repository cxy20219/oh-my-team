import { describe, expect, it } from "vitest";
import {
  renderWorkBoard,
  renderWorkDetail,
  type WorkBoardItem,
  type WorkDetailLike,
} from "../src/work-board.js";

function work(
  ref: string,
  status: WorkBoardItem["status"],
  overrides: Partial<WorkBoardItem> = {},
): WorkBoardItem {
  return {
    id: `work_${ref}`,
    ref,
    toRole: "backend",
    status,
    goal: "Implement the parser",
    attachments: [],
    ...overrides,
  };
}

describe("work board", () => {
  it("shows active and recent done works with ref, role, status, goal and attachment count", () => {
    const board = renderWorkBoard(
      [
        work("W1", "running", {
          goal: "Fix parser\nSECOND_LINE",
          attachments: [{ name: "a.png", path: "a.png" }],
        }),
        work("W2", "done", { toRole: "test", updatedAt: "2026-01-01T00:00:00.000Z" }),
        work("W3", "failed", { toRole: "docs" }),
        work("W4", "done", { toRole: "review", updatedAt: "2026-03-01T00:00:00.000Z" }),
        work("W5", "done", { toRole: "frontend", updatedAt: "2026-02-01T00:00:00.000Z" }),
        work("W6", "done", { toRole: "arch", updatedAt: "2025-01-01T00:00:00.000Z" }),
      ],
      [{ role: "docs" }, { role: "backend" }],
    );

    expect(board).toContain("| ref | role | status | goal | attachments |");
    expect(board).toContain("| W1 | backend | running | Fix parser | 1 |");
    expect(board).toContain("| W3 | docs | failed |");
    expect(board).toContain("| W4 | review | done |");
    expect(board).toContain("| W5 | frontend | done |");
    // Only the latest three done works are kept.
    expect(board).not.toContain("| W6 |");
    // Goal is reduced to its first line.
    expect(board).not.toContain("SECOND_LINE");
  });

  it("handles an empty board", () => {
    expect(renderWorkBoard([])).toContain("(no active works)");
  });

  it("renders a single work's full status, result, question and attachments", () => {
    const detail: WorkDetailLike = {
      ...work("W7", "review"),
      fromRole: "chief",
      background: "The parser regressed",
      acceptance: "tests pass",
      boundaries: "no UI changes",
      parentId: "work_6",
      question: "Which parser?",
      answer: "the JSON parser",
      result: "Fixed in parser.ts",
      attachments: [
        { name: "trace.txt", path: "works/W7/attachments/trace.txt", purpose: "trace" },
      ],
    };
    const text = renderWorkDetail(detail);
    expect(text).toContain("# Work #W7");
    expect(text).toContain("- role: backend");
    expect(text).toContain("- status: review");
    expect(text).toContain("- parent: work_6");
    expect(text).toContain("Acceptance: tests pass");
    expect(text).toContain("Result: Fixed in parser.ts");
    expect(text).toContain("Question: Which parser?");
    expect(text).toContain("Answer: the JSON parser");
    expect(text).toContain("- trace.txt → works/W7/attachments/trace.txt (trace)");
  });
});
