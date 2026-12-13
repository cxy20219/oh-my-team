import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

  it("keeps skills without usage evidence and still archives failing ones", async () => {
    const project = await root();
    await fixture(project, ["fresh", "bad"]);
    const now = new Date().toISOString();
    const events = Array.from({ length: 3 }, () => ({
      version: 1,
      at: now,
      role: "backend",
      kind: "skill",
      id: "bad",
      event: "failure",
    }));
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "learning", "usage.jsonl"),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
      "utf8",
    );

    const result = await curateLearning(project, Date.now());
    expect(result.archived.map((item) => item.id)).toEqual(["bad"]);
    const index = JSON.parse(
      await readFile(join(project, ".oh-my-team", "agents", "backend", "skills.json"), "utf8"),
    ) as { skills: Array<{ id: string }> };
    expect(index.skills.map((skill) => skill.id)).toEqual(["fresh"]);
    const archived = await readFile(
      join(project, ".oh-my-team", "agents", "backend", "archive", "skills", "bad", "SKILL.md"),
      "utf8",
    );
    expect(archived).toContain("# bad");
  });

  it("waits a week after the first scheduler baseline", async () => {
    const project = await root();
    await fixture(project, ["good"]);
    const now = Date.now();
    expect(await maybeRunWeeklyCurator(project, now)).toBe(false);
    expect(await maybeRunWeeklyCurator(project, now + 8 * 86_400_000)).toBe(true);
  });

  it("refuses traversal skill ids without moving project directories", async () => {
    const project = await root();
    const agent = join(project, ".oh-my-team", "agents", "backend");
    await mkdir(join(agent, "learning"), { recursive: true });
    await mkdir(join(agent, "skills", "good"), { recursive: true });
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(join(project, "src", "marker.txt"), "keep\n", "utf8");
    await writeFile(
      join(agent, "skills.json"),
      JSON.stringify({
        skills: [
          { id: "good", title: "good", path: "skills/good/SKILL.md" },
          { id: "../../../../src", title: "src", path: "skills/src/SKILL.md" },
        ],
      }) + "\n",
      "utf8",
    );
    const now = new Date().toISOString();
    await writeFile(
      join(agent, "learning", "usage.jsonl"),
      JSON.stringify({ version: 1, at: now, role: "backend", kind: "skill", id: "good", event: "success" }) + "\n",
      "utf8",
    );

    const result = await curateLearning(project, Date.now());
    expect(result.archived.map((item) => item.id)).not.toContain("../../../../src");
    expect(result.archived).toEqual([]);
    expect(await readFile(join(project, "src", "marker.txt"), "utf8")).toBe("keep\n");
    const index = JSON.parse(
      await readFile(join(agent, "skills.json"), "utf8"),
    ) as { skills: Array<{ id: string }> };
    expect(index.skills.map((skill) => skill.id)).toContain("../../../../src");
  });

  it("refuses to archive a symlinked skill directory", async () => {
    const project = await root();
    const agent = join(project, ".oh-my-team", "agents", "backend");
    await mkdir(join(agent, "learning"), { recursive: true });
    await mkdir(join(agent, "skills"), { recursive: true });
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(join(project, "src", "marker.txt"), "keep\n", "utf8");
    await symlink(join(project, "src"), join(agent, "skills", "evil"));
    await writeFile(
      join(agent, "skills.json"),
      JSON.stringify({
        skills: [{ id: "evil", title: "evil", path: "skills/evil/SKILL.md" }],
      }) + "\n",
      "utf8",
    );
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    await writeFile(
      join(agent, "learning", "usage.jsonl"),
      JSON.stringify({ version: 1, at: old, role: "backend", kind: "skill", id: "evil", event: "success" }) + "\n",
      "utf8",
    );

    const result = await curateLearning(project, Date.now());
    expect(result.archived).toEqual([]);
    expect(await readFile(join(project, "src", "marker.txt"), "utf8")).toBe("keep\n");
    expect((await lstat(join(agent, "skills", "evil"))).isSymbolicLink()).toBe(true);
    const index = JSON.parse(
      await readFile(join(agent, "skills.json"), "utf8"),
    ) as { skills: Array<{ id: string }> };
    expect(index.skills.map((skill) => skill.id)).toEqual(["evil"]);
  });

  it("suggests the newer/lower-confidence duplicate without archiving", async () => {
    const project = await root();
    const agent = join(project, ".oh-my-team", "agents", "backend");
    await mkdir(join(agent, "learning"), { recursive: true });
    for (const [id, title] of [
      ["json-state-hardening", "本地 JSON 存储加固"],
      ["json-state-hardening-v2", "本地 JSON 状态存储加固"],
    ] as const) {
      await mkdir(join(agent, "skills", id), { recursive: true });
      await writeFile(join(agent, "skills", id, "SKILL.md"), `# ${title}\n`, "utf8");
    }
    await writeFile(
      join(agent, "skills.json"),
      JSON.stringify({
        skills: [
          {
            id: "json-state-hardening",
            title: "本地 JSON 存储加固",
            description: "本地 JSON 状态存储与恢复流程",
            keywords: ["json", "存储", "恢复", "加固"],
            confidence: 0.9,
            createdAt: "2026-01-01T00:00:00.000Z",
            path: "skills/json-state-hardening/SKILL.md",
          },
          {
            id: "json-state-hardening-v2",
            title: "本地 JSON 状态存储加固",
            description: "本地 JSON 状态存储与恢复流程",
            keywords: ["json", "存储", "恢复", "加固"],
            confidence: 0.5,
            createdAt: "2026-02-01T00:00:00.000Z",
            path: "skills/json-state-hardening-v2/SKILL.md",
          },
        ],
      }) + "\n",
      "utf8",
    );

    const first = await curateLearning(project, Date.now());
    expect(first.archived).toEqual([]);
    expect(first.duplicates).toHaveLength(1);
    expect(first.duplicates[0]).toMatchObject({
      role: "backend",
      id: "json-state-hardening-v2",
      pair: "json-state-hardening",
    });
    expect(first.duplicates[0]!.score).toBeGreaterThanOrEqual(0.7);
    const index = JSON.parse(await readFile(join(agent, "skills.json"), "utf8")) as {
      skills: Array<{ id: string }>;
    };
    expect(index.skills.map((skill) => skill.id).sort()).toEqual([
      "json-state-hardening",
      "json-state-hardening-v2",
    ]);
    expect(
      await readFile(
        join(agent, "skills", "json-state-hardening-v2", "SKILL.md"),
        "utf8",
      ),
    ).toContain("本地 JSON 状态存储加固");
    const logText = await readFile(join(agent, "learning", "curator.jsonl"), "utf8");
    expect(logText).toContain('"action":"suggest-merge"');
    expect(logText).not.toContain("duplicate-of:");

    const second = await curateLearning(project, Date.now());
    expect(second.archived).toEqual([]);
    expect(second.duplicates[0]).toMatchObject({
      id: "json-state-hardening-v2",
      pair: "json-state-hardening",
    });
  });
});
