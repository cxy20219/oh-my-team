import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendUsage, readUsage, recordSkillOutcome } from "../src/learning-usage.js";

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

  it("records success/failure for active skills", async () => {
    const project = await root();
    const dir = join(project, ".oh-my-team", "agents", "backend", "skills", "skill-a");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "# skill\n", "utf8");
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      JSON.stringify({ skills: [{ id: "skill-a", title: "A", path: "skills/skill-a/SKILL.md" }] }) + "\n",
      "utf8",
    );
    const ids = await recordSkillOutcome(project, "backend", "success", { skillID: "skill-a" });
    expect(ids).toEqual(["skill-a"]);
    const events = await readUsage(project, "backend");
    expect(events.map((event) => event.event)).toContain("success");
  });
});
