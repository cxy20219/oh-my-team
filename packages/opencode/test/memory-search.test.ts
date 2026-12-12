import { describe, expect, it } from "vitest";
import type { MemoryEntry } from "@oh-my-team/core";
import { memoryWords, rankTopicEntries, recallTopicEntries } from "../src/memory-search.js";

function entry(id: string, text: string, topic: string): MemoryEntry {
  return {
    id,
    text,
    topic,
    source: "test",
    added: "2026-12-12T00:00:00.000Z",
    pinned: false,
  };
}

describe("memory search", () => {
  it("extracts Han bigrams and folds light English inflections", () => {
    expect(memoryWords("部署使用 pnpm")).toContain("部署");
    expect(memoryWords("flights")).toContain("flight");
    expect(memoryWords("the")).not.toContain("the");
  });

  it("ranks English topic entries with BM25", () => {
    const entries = [
      entry("a", "I prefer window seats on long flights", "travel"),
      entry("b", "I like spicy noodles", "food"),
      entry("c", "resident note", ""),
    ];
    const ranked = rankTopicEntries(entries, "window seat flight");
    expect(ranked[0]?.entry.id).toBe("a");
    expect(ranked.map((hit) => hit.entry.id)).not.toContain("c");
  });

  it("ranks Chinese topic entries with Han 2-grams", () => {
    const entries = [
      entry("a", "部署使用 pnpm 和 TypeScript", "项目"),
      entry("b", "用户喜欢辣的", "饮食"),
    ];
    const ranked = rankTopicEntries(entries, "部署 pnpm");
    expect(ranked[0]?.entry.id).toBe("a");
    expect(rankTopicEntries(entries, "quantum")).toEqual([]);
  });

  it("caps automatic recall at 5 entries and 2000 characters", () => {
    const entries = Array.from({ length: 7 }, (_, i) =>
      entry(`t${i}`, `deploy note ${i} ${"x".repeat(300)}`, "ops"),
    );
    const picked = recallTopicEntries(entries, "deploy", 5, 2_000);
    expect(picked.length).toBeLessThanOrEqual(5);
    expect(picked.reduce((sum, item) => sum + Array.from(item.text).length, 0)).toBeLessThanOrEqual(2_000);
    const one = recallTopicEntries(entries, "deploy", 5, 100);
    expect(one.length).toBe(0);
  });
});
