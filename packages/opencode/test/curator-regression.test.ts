import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../../../scripts/curate.mjs", import.meta.url));
const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-curator-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("curator regression fixture (P2)", () => {
  it("archives failure/harmful skills and writes needs-regression entries", async () => {
    const project = await root();
    const agent = join(project, ".oh-my-team", "agents", "backend");
    for (const id of ["bad-skill", "harmful-skill", "good-skill"]) {
      await mkdir(join(agent, "skills", id), { recursive: true });
      await writeFile(join(agent, "skills", id, "SKILL.md"), `# ${id}\n`, "utf8");
    }
    await mkdir(join(agent, "learning"), { recursive: true });
    await writeFile(
      join(agent, "skills.json"),
      JSON.stringify({
        skills: [
          { id: "bad-skill", title: "Bad", path: "skills/bad-skill/SKILL.md" },
          { id: "harmful-skill", title: "Harmful", path: "skills/harmful-skill/SKILL.md" },
          { id: "good-skill", title: "Good", path: "skills/good-skill/SKILL.md" },
        ],
      }) + "\n",
      "utf8",
    );
    const now = new Date().toISOString();
    const events = [
      ...Array.from({ length: 3 }, () => ({ version: 1, at: now, role: "backend", kind: "skill", id: "bad-skill", event: "failure" })),
      ...Array.from({ length: 2 }, () => ({ version: 1, at: now, role: "backend", kind: "skill", id: "harmful-skill", event: "harmful" })),
      { version: 1, at: now, role: "backend", kind: "skill", id: "good-skill", event: "success" },
    ];
    await writeFile(
      join(agent, "learning", "usage.jsonl"),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
      "utf8",
    );
    await writeFile(join(project, ".oh-my-team", "state.json"), "{}\n", "utf8");

    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, "--root", project, "--json"]);
    const result = JSON.parse(stdout) as {
      frozen: boolean;
      archived: Array<{ id: string; reason: string }>;
      regressions: Array<{ id: string }>;
    };
    expect(result.frozen).toBe(false);
    expect(result.archived.map((item) => item.id).sort()).toEqual(["bad-skill", "harmful-skill"]);
    expect(result.archived.some((item) => item.reason === "failure-rate")).toBe(true);
    expect(result.archived.some((item) => item.reason === "harmful")).toBe(true);
    expect(result.regressions.map((item) => item.id).sort()).toEqual(["bad-skill", "harmful-skill"]);

    const index = JSON.parse(await readFile(join(agent, "skills.json"), "utf8")) as {
      skills: Array<{ id: string }>;
    };
    expect(index.skills.map((skill) => skill.id)).toEqual(["good-skill"]);
    const regressionLog = await readFile(join(agent, "learning", "regression.jsonl"), "utf8");
    expect(regressionLog).toContain("needs-regression");
    expect(regressionLog).toContain("bad-skill");
    expect(regressionLog).toContain("harmful-skill");
  });
});
