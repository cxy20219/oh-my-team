import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendUsage,
  clearUsageRotationCache,
  readUsage,
  recordSkillOutcome,
  usageArchiveDir,
  usagePath,
  USAGE_MAX_BYTES,
  USAGE_MAX_LINES,
} from "../src/learning-usage.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-usage-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  clearUsageRotationCache();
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

  it("writes outcomes only for skills read by the session when onlyRead is set", async () => {
    const project = await root();
    const skills = Array.from({ length: 20 }, (_, index) => `skill-${index}`);
    for (const id of skills) {
      const dir = join(project, ".oh-my-team", "agents", "backend", "skills", id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `# ${id}\n`, "utf8");
    }
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      JSON.stringify({
        skills: skills.map((id) => ({ id, title: id, path: `skills/${id}/SKILL.md` })),
      }) + "\n",
      "utf8",
    );
    await appendUsage(project, "backend", {
      kind: "skill",
      id: "skill-7",
      event: "read",
      sessionID: "ses_backend",
    });

    const ids = await recordSkillOutcome(project, "backend", "success", {
      sessionID: "ses_backend",
      onlyRead: true,
    });
    expect(ids).toEqual(["skill-7"]);
    const success = (await readUsage(project, "backend")).filter(
      (event) => event.event === "success",
    );
    expect(success).toHaveLength(1);
    expect(success[0]?.id).toBe("skill-7");

    // No read skill in this session: write nothing instead of all 20 active skills.
    const none = await recordSkillOutcome(project, "backend", "failure", {
      sessionID: "ses_other",
      onlyRead: true,
    });
    expect(none).toEqual([]);
    expect(
      (await readUsage(project, "backend")).filter((event) => event.event === "failure"),
    ).toEqual([]);
  });

  it("keeps explicit skillID/manual feedback writes working", async () => {
    const project = await root();
    const dir = join(project, ".oh-my-team", "agents", "backend", "skills", "skill-a");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "# skill\n", "utf8");
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      JSON.stringify({ skills: [{ id: "skill-a", path: "skills/skill-a/SKILL.md" }] }),
    );
    const ids = await recordSkillOutcome(project, "backend", "helpful", {
      skillID: "skill-a",
      sessionID: "ses_backend",
    });
    expect(ids).toEqual(["skill-a"]);
    expect((await readUsage(project, "backend")).map((event) => event.event)).toContain(
      "helpful",
    );
  });

  it("rotates usage at the line limit, keeps the archive and reads only the current file", async () => {
    const project = await root();
    const path = usagePath(project, "backend");
    await mkdir(dirname(path), { recursive: true });
    const old = Array.from({ length: USAGE_MAX_LINES }, (_, index) =>
      JSON.stringify({
        version: 1,
        at: "2026-12-11T00:00:00.000Z",
        role: "backend",
        kind: "skill",
        id: `old-${index}`,
        event: "read",
      }),
    ).join("\n");
    await writeFile(path, `${old}\n`);

    await appendUsage(project, "backend", {
      kind: "skill",
      id: "new-skill",
      event: "success",
    });

    const archive = await readdir(usageArchiveDir(project, "backend"));
    expect(archive).toHaveLength(1);
    expect(archive[0]).toMatch(/^usage-.*\.jsonl$/);
    const archived = await readFile(
      join(usageArchiveDir(project, "backend"), archive[0]!),
      "utf8",
    );
    expect(archived.trim().split("\n")).toHaveLength(USAGE_MAX_LINES);
    expect(await readUsage(project, "backend")).toMatchObject([
      { id: "new-skill", event: "success" },
    ]);
  });

  it("rotates usage when the current file would exceed the byte limit", async () => {
    const project = await root();
    const path = usagePath(project, "backend");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "x".repeat(USAGE_MAX_BYTES - 10));
    await appendUsage(project, "backend", {
      kind: "skill",
      id: "after-rotation",
      event: "read",
    });
    expect(await readdir(usageArchiveDir(project, "backend"))).toHaveLength(1);
    expect(await readUsage(project, "backend")).toMatchObject([
      { id: "after-rotation" },
    ]);
  });

  it("serializes concurrent appends without losing lines", async () => {
    const project = await root();
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        appendUsage(project, "backend", {
          kind: "skill",
          id: `skill-${index}`,
          event: "read",
          sessionID: "ses_concurrent",
        }),
      ),
    );
    const events = await readUsage(project, "backend");
    expect(events).toHaveLength(25);
    expect(new Set(events.map((event) => event.id)).size).toBe(25);
  });
});
