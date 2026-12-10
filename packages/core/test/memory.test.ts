import { describe, expect, it } from "vitest";
import {
  MEMORY_LIMITS,
  applyMemoryOps,
  bodySize,
  formatEntry,
  memoryLimit,
  memoryUsage,
  parseMemory,
  planOverflow,
  renderMemory,
  renderMemoryDelta,
} from "../src/index.js";

const entry = {
  id: "a1b2",
  text: "API changes must update openapi.yaml",
  source: "user",
  added: "2026-12-10T00:00:00.000Z",
  pinned: false,
};

describe("memory entries", () => {
  it("round-trips markdown entries", () => {
    const text = renderMemory({ kind: "team" }, [entry]);
    const parsed = parseMemory(text);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ id: "a1b2", text: entry.text, pinned: false });
  });

  it("counts body characters, not metadata", () => {
    expect(bodySize(entry)).toBe(Array.from(entry.text).length);
    expect(memoryUsage([entry], 100)).toMatchObject({ used: 36, limit: 100, remaining: 64 });
  });

  it("applies add, update and remove", () => {
    const added = applyMemoryOps([], [{ op: "add", text: "first" }], { source: "agent" });
    expect(added.entries).toHaveLength(1);
    expect(added.entries[0]?.source).toBe("agent");
    const updated = applyMemoryOps(added.entries, [
      { op: "update", id: added.entries[0]!.id, text: "second" },
    ]);
    expect(updated.entries[0]?.text).toBe("second");
    const removed = applyMemoryOps(updated.entries, [
      { op: "remove", id: added.entries[0]!.id },
    ]);
    expect(removed.entries).toHaveLength(0);
  });

  it("archives oldest unpinned entries but keeps pinned", () => {
    const entries = [
      { ...entry, id: "old", text: "x".repeat(60), added: "2026-01-01T00:00:00.000Z" },
      { ...entry, id: "pin", text: "p".repeat(60), pinned: true, added: "2026-01-02T00:00:00.000Z" },
      { ...entry, id: "new", text: "n".repeat(60), added: "2026-01-03T00:00:00.000Z" },
    ];
    const result = planOverflow(entries, 100);
    expect(result.removed.map((item) => item.id)).toEqual(["old", "new"]);
    expect(result.kept.map((item) => item.id)).toEqual(["pin"]);
  });

  it("renders only changed entries in a delta", () => {
    const removed = { ...entry, id: "gone" };
    const added = { ...entry, id: "new", text: "new fact" };
    const delta = renderMemoryDelta([entry, removed], [entry, added]);
    expect(delta).toContain("+ [id: new] new fact");
    expect(delta).toContain("- [id: gone]");
    expect(delta).not.toContain("+ [id: a1b2]");
  });

  it("uses per-scope limits", () => {
    expect(memoryLimit({ kind: "team" })).toBe(MEMORY_LIMITS.team);
    expect(memoryLimit({ kind: "agent", role: "chief" })).toBe(MEMORY_LIMITS.chief);
    expect(memoryLimit({ kind: "agent", role: "backend" })).toBe(MEMORY_LIMITS.agent);
  });

  it("formats metadata at the end of the line", () => {
    expect(formatEntry(entry)).toContain("[id: a1b2; source: user; added:");
  });
});
