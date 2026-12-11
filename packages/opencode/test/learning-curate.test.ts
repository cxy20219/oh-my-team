import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { curateLearning, maybeRunWeeklyCurator } from "../src/learning-curate.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-curate-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

async function fixture(project: string, ids: string[]) {
  const agent = join(project, ".oh-my-team", "agents", "backend");
  await mkdir(join(agent, "learning"), { recursive: true });
  for (const id of ids) {
    await mkdir(join(agent, "skills", id), { recursive: true });
    await writeFile(join(agent, "skills", id, "SKILL.md"), `# ${id}\n`, "utf8");
  }
  await writeFile(
    join(agent, "skills.json"),
    JSON.stringify({
      skills: ids.map((id) => ({ id, title: id, path: `skills/${id}/SKILL.md` })),
    }) + "\n",
    "utf8",
  );
}

describe("weekly curator (P2)", () => {
  it("archives failed/harmful skills and records regressions", async () => {
    const project = await root();
    await fixture(project, ["bad", "harmful", "good"]);
    const now = new Date().toISOString();
    const events = [
      ...Array.from({ length: 3 }, () => ({ version: 1, at: now, role: "backend", kind: "skill", id: "bad", event: "failure" })),
      ...Array.from({ length: 2 }, () => ({ version: 1, at: now, role: "backend", kind: "skill", id: "harmful", event: "harmful" })),
      { version: 1, at: now, role: "backend", kind: "skill", id: "good", event: "success" },
    ];
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "learning", "usage.jsonl"),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
      "utf8",
    );
    const result = await curateLearning(project, Date.now());
    expect(result.archived.map((item) => item.id).sort()).toEqual(["bad", "harmful"]);
    expect(result.regressions.map((item) => item.id).sort()).toEqual(["bad", "harmful"]);
    const index = JSON.parse(
      await readFile(join(project, ".oh-my-team", "agents", "backend", "skills.json"), "utf8"),
    ) as { skills: Array<{ id: string }> };
    expect(index.skills.map((skill) => skill.id)).toEqual(["good"]);
  });

  it("waits a week after the first scheduler baseline", async () => {
    const project = await root();
    await fixture(project, ["good"]);
    const now = Date.now();
    expect(await maybeRunWeeklyCurator(project, now)).toBe(false);
    expect(await maybeRunWeeklyCurator(project, now + 8 * 86_400_000)).toBe(true);
  });
});
