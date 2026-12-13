import { describe, expect, it } from "vitest";
import {
  MEMORY_LIMITS,
  TOPIC_LIMITS,
  applyMemoryOps,
  assertTopicLimits,
  bodySize,
  formatEntry,
  memoryLimit,
  memoryUsage,
  parseMemory,
  planOverflow,
  renderMemory,
  renderMemoryDelta,
  renderMemoryFile,
  residentEntries,
  topicUsage,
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

  it("migrates the oldest unpinned entries to earlier before archiving", () => {
    const entries = [
      { ...entry, id: "old", text: "x".repeat(60), added: "2026-01-01T00:00:00.000Z" },
      { ...entry, id: "mid", text: "m".repeat(60), added: "2026-01-02T00:00:00.000Z" },
      { ...entry, id: "new", text: "n".repeat(60), added: "2026-01-03T00:00:00.000Z" },
    ];
    const result = planOverflow(entries, 100);
    expect(result.moved.map((item) => item.id)).toEqual(["old", "mid"]);
    expect(result.removed).toEqual([]);
    expect(result.kept.map((item) => item.id)).toEqual(["old", "mid", "new"]);
    expect(entries.find((item) => item.id === "old")?.topic).toBe("earlier");
    expect(entries.find((item) => item.id === "mid")?.topic).toBe("earlier");
    expect(result.moved.map((item) => item.id)).not.toContain("new");
    expect(memoryUsage(entries, 100).used).toBe(60);
    expect(formatEntry(entries[0]!)).toContain("topic: earlier");
  });

  it("keeps pinned and newest entries when they alone exceed the limit", () => {
    const entries = [
      { ...entry, id: "old", text: "x".repeat(60), added: "2026-01-01T00:00:00.000Z" },
      { ...entry, id: "pin", text: "p".repeat(60), pinned: true, added: "2026-01-02T00:00:00.000Z" },
      { ...entry, id: "new", text: "n".repeat(60), added: "2026-01-03T00:00:00.000Z" },
    ];
    const result = planOverflow(entries, 100);
    expect(result.moved.map((item) => item.id)).toEqual(["old"]);
    expect(result.removed).toEqual([]);
    expect(result.usage.used).toBe(120);
    expect(entries.find((item) => item.id === "pin")?.topic).toBeUndefined();
    expect(entries.find((item) => item.id === "new")?.topic).toBeUndefined();

    const pinnedOnly = [
      { ...entry, id: "pin-a", text: "a".repeat(60), pinned: true },
      { ...entry, id: "pin-b", text: "b".repeat(60), pinned: true },
    ];
    const blocked = planOverflow(pinnedOnly, 100);
    expect(blocked.moved).toEqual([]);
    expect(blocked.removed).toEqual([]);
    expect(blocked.usage.used).toBe(120);
  });

  it("dedupes exact resident duplicates keeping pinned then the earliest", () => {
    const entries = [
      { ...entry, id: "older", text: "same   fact", added: "2026-01-01T00:00:00.000Z" },
      { ...entry, id: "pin", text: "Same Fact", pinned: true, added: "2026-01-02T00:00:00.000Z" },
      { ...entry, id: "newer", text: "SAME FACT", added: "2026-01-03T00:00:00.000Z" },
      { ...entry, id: "first", text: "other fact", added: "2026-01-02T00:00:00.000Z" },
      { ...entry, id: "second", text: "Other  Fact", added: "2026-01-01T00:00:00.000Z" },
      { ...entry, id: "topic", text: "same fact", topic: "travel" },
    ];
    const result = planOverflow(entries, 1_000);
    expect(result.deduped).toBe(3);
    expect(result.removed).toEqual([]);
    expect(result.moved).toEqual([]);
    expect(result.kept.map((item) => item.id)).toEqual(["pin", "second", "topic"]);
  });

  it("archives only when earlier topics cannot take another entry", () => {
    const topics = Array.from({ length: 24 }, (_, index) => ({
      ...entry,
      id: `topic-${index}`,
      text: "t".repeat(2_000),
      topic: `bulk-${index}`,
    }));
    const entries = [
      ...topics,
      { ...entry, id: "old", text: "x".repeat(60), added: "2026-01-01T00:00:00.000Z" },
      { ...entry, id: "new", text: "n".repeat(60), added: "2026-01-02T00:00:00.000Z" },
    ];
    expect(topicUsage(entries).used).toBe(TOPIC_LIMITS.charsTotal);
    const result = planOverflow(entries, 100);
    expect(result.moved).toEqual([]);
    expect(result.removed.map((item) => item.id)).toEqual(["old"]);
    expect(result.kept.some((item) => item.id === "new")).toBe(true);
    expect(result.usage.used).toBe(60);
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
    expect(memoryLimit({ kind: "agent", role: "chief" })).toBe(3_000);
    expect(memoryLimit({ kind: "agent", role: "backend" })).toBe(MEMORY_LIMITS.agent);
  });

  it("formats metadata at the end of the line", () => {
    expect(formatEntry(entry)).toContain("[id: a1b2; source: user; added:");
  });

  it("round-trips topic metadata and keeps topics out of resident rendering", () => {
    const resident = { ...entry };
    const topic = { ...entry, id: "t1", text: "window seats", topic: "travel" };
    const file = renderMemoryFile({ kind: "team" }, [resident, topic]);
    expect(file).toContain("topic: travel");
    const parsed = parseMemory(file);
    expect(parsed.map((item) => item.id)).toEqual(["a1b2", "t1"]);
    expect(parsed[1]?.topic).toBe("travel");

    const rendered = renderMemory({ kind: "team" }, [resident, topic]);
    expect(rendered).toContain(entry.text);
    expect(rendered).not.toContain("window seats");
    expect(rendered).not.toContain("topic: travel");
    expect(residentEntries([resident, topic]).map((item) => item.id)).toEqual(["a1b2"]);
  });

  it("applies topic moves and clears", () => {
    const added = applyMemoryOps(
      [],
      [{ op: "add", text: "window seats", topic: "travel" }],
      { source: "agent" },
    );
    expect(added.entries[0]?.topic).toBe("travel");
    const moved = applyMemoryOps(added.entries, [
      { op: "update", id: added.entries[0]!.id, topic: "flights" },
    ]);
    expect(moved.entries[0]?.topic).toBe("flights");
    const cleared = applyMemoryOps(moved.entries, [
      { op: "update", id: added.entries[0]!.id, topic: "" },
    ]);
    expect(cleared.entries[0]?.topic).toBeUndefined();
    const clearedByNull = applyMemoryOps(
      applyMemoryOps(cleared.entries, [
        { op: "update", id: added.entries[0]!.id, topic: "travel" },
      ]).entries,
      [{ op: "update", id: added.entries[0]!.id, topic: null }],
    );
    expect(clearedByNull.entries[0]?.topic).toBeUndefined();
  });

  it("counts and overflows resident entries only", () => {
    const resident = { ...entry, text: "x".repeat(80), added: "2026-01-01T00:00:00.000Z" };
    const topic = {
      ...entry,
      id: "topic",
      text: "y".repeat(120),
      topic: "travel",
      added: "2026-01-02T00:00:00.000Z",
    };
    expect(memoryUsage([resident, topic], 100)).toMatchObject({
      used: 80,
      remaining: 20,
    });
    const overflow = planOverflow([resident, topic], 50);
    expect(overflow.removed).toEqual([]);
    expect(overflow.moved).toEqual([]);
    expect(overflow.kept.map((item) => item.id)).toEqual([resident.id, "topic"]);
    expect(overflow.usage.used).toBe(80);
    expect(topicUsage([resident, topic])).toMatchObject({
      topics: 1,
      used: 120,
      byTopic: { travel: 120 },
    });
  });

  it("rejects topic count, per-topic and total limits", () => {
    const topics = Array.from({ length: TOPIC_LIMITS.topics + 1 }, (_, i) => ({
      ...entry,
      id: `t${i}`,
      text: `fact ${i}`,
      topic: `topic-${i}`,
    }));
    expect(() => assertTopicLimits(topics)).toThrow(/exceed 40 topics/);

    const big = Array.from({ length: 9 }, (_, i) => ({
      ...entry,
      id: `big${i}`,
      text: "x".repeat(2_000),
      topic: "big",
    }));
    expect(() => assertTopicLimits(big)).toThrow(/exceeds 16000 characters/);

    const many = Array.from({ length: 25 }, (_, i) => ({
      ...entry,
      id: `many${i}`,
      text: "x".repeat(2_000),
      topic: `topic-${i}`,
    }));
    expect(() => assertTopicLimits(many)).toThrow(/exceed 48000 characters/);
  });
});
