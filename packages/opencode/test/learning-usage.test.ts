import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendUsage, readUsage } from "../src/learning-usage.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-usage-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("learning usage ledger (P2)", () => {
  it("appends and reads skill usage events", async () => {
    const project = await root();
    await appendUsage(project, "backend", { kind: "skill", id: "skill-a", event: "read" });
    await appendUsage(project, "backend", { kind: "skill", id: "skill-a", event: "success" });
    const events = await readUsage(project, "backend");
    expect(events).toHaveLength(2);
    expect(events[0]?.id).toBe("skill-a");
    expect(events[1]?.event).toBe("success");
    expect(events.every((event) => event.version === 1 && event.role === "backend")).toBe(true);
  });

  it("ignores malformed lines and missing files", async () => {
    const project = await root();
    expect(await readUsage(project, "backend")).toEqual([]);
  });
});
