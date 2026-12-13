import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { mergeSkills } from "../src/learning-merge.js";
import { registerLearningTools } from "../src/learning-tools.js";
import { roleDir } from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const execFileAsync = promisify(execFile);

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-merge-"));
  roots.push(value);
  return value;
}

function frontmatter(name: string): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`${name} description`)}\n---\n`;
}

async function skill(
  project: string,
  id: string,
  title: string,
  body: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const dir = join(roleDir(project, "backend"), "skills", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `${frontmatter(id)}# ${title}\n\n${body}\n`, "utf8");
  return writeFile(
    join(roleDir(project, "backend"), "skills.json"),
    JSON.stringify({
      skills: [
        ...(await readSkills(project)),
        {
          id,
          title,
          description: `${title} description`,
          path: `skills/${id}/SKILL.md`,
          ...extra,
        },
      ],
    }) + "\n",
    "utf8",
  );
}

async function readSkills(project: string): Promise<Array<Record<string, unknown>>> {
  try {
    const value = JSON.parse(
      await readFile(join(roleDir(project, "backend"), "skills.json"), "utf8"),
    ) as { skills?: Array<Record<string, unknown>> };
    return Array.isArray(value.skills) ? value.skills : [];
  } catch {
    return [];
  }
}

async function fixture(): Promise<{ project: string; from: string; into: string }> {
  const project = await root();
  await mkdir(join(roleDir(project, "backend")), { recursive: true });
  await skill(
    project,
    "json-state-hardening",
    "本地 JSON 存储加固",
    "Store local JSON state with atomic writes and recovery checks.\n\n## 何时使用\n\n当本地 JSON 状态需要可靠写入时。\n\n## 边界\n\n只处理项目内状态文件。\n\n## 执行流程\n\n使用临时文件、fsync 和 rename。\n\n## 验证\n\n运行恢复与并发写入测试。",
  );
  await skill(
    project,
    "json-state-hardening-v2",
    "本地 JSON 状态存储加固",
    "Store local JSON state with fsync, backups and recovery checks.\n\n## 何时使用\n\n当本地 JSON 状态需要可靠写入时。\n\n## 边界\n\n只处理项目内状态文件。\n\n## 执行流程\n\n使用临时文件、备份和 rename。\n\n## 验证\n\n运行恢复与并发写入测试。",
  );
  const fromRoot = join(roleDir(project, "backend"), "skills", "json-state-hardening-v2");
  for (const dir of ["references", "scripts", "assets"]) {
    await mkdir(join(fromRoot, dir), { recursive: true });
  }
  await writeFile(join(fromRoot, "references", "notes.md"), "# Notes\n\nStable cursors.\n", "utf8");
  await writeFile(join(fromRoot, "scripts", "check.sh"), "#!/bin/sh\nset -eu\necho ok\nexit 1\n", "utf8");
  await chmod(join(fromRoot, "scripts", "check.sh"), 0o755);
  await writeFile(join(fromRoot, "assets", "logo.txt"), "logo-bytes\n", "utf8");
  return { project, from: "json-state-hardening-v2", into: "json-state-hardening" };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("learning skill merge", () => {
  it("moves the source to archive, appends a reference and updates skills.json", async () => {
    const { project, from, into } = await fixture();
    const result = await mergeSkills(project, "backend", from, into);

    expect(result.archive).toContain(`archive/skills/${from}-`);
    expect(existsSync(join(roleDir(project, "backend"), "skills", from))).toBe(false);
    expect(
      await readFile(join(project, result.archive, "SKILL.md"), "utf8"),
    ).toContain("fsync");
    const intoFile = await readFile(
      join(roleDir(project, "backend"), "skills", into, "SKILL.md"),
      "utf8",
    );
    expect(intoFile).toContain(`## Merged from ${from}`);
    expect(intoFile).toContain(`references/merged-${from}.md`);
    const intoRoot = join(roleDir(project, "backend"), "skills", into);
    const expected = [
      `references/merged-${from}-notes.md`,
      `scripts/merged-${from}-check.sh`,
      `assets/merged-${from}-logo.txt`,
    ];
    for (const path of expected) {
      expect(intoFile).toContain(path);
      expect(existsSync(join(intoRoot, path))).toBe(true);
    }
    expect(
      await readFile(join(intoRoot, `references/merged-${from}-notes.md`), "utf8"),
    ).toContain("Stable cursors");
    expect(
      await readFile(join(intoRoot, `assets/merged-${from}-logo.txt`), "utf8"),
    ).toBe("logo-bytes\n");
    expect(
      (await stat(join(intoRoot, `scripts/merged-${from}-check.sh`))).mode & 0o111,
    ).not.toBe(0);
    expect(result.files.map((file) => file.path).sort()).toEqual([...expected].sort());
    expect(
      existsSync(
        join(project, result.archive, "references", "notes.md"),
      ),
    ).toBe(true);
    expect(
      existsSync(join(project, result.archive, "scripts", "check.sh")),
    ).toBe(true);
    expect(
      existsSync(join(project, result.archive, "assets", "logo.txt")),
    ).toBe(true);
    const reference = await readFile(
      join(roleDir(project, "backend"), "skills", into, "references", `merged-${from}.md`),
      "utf8",
    );
    expect(reference).toContain("fsync");
    expect(reference).not.toContain("---\nname:");
    expect((await readSkills(project)).map((entry) => entry.id)).toEqual([into]);
    await execFileAsync(process.execPath, [
      resolve("scripts/validate-skills.mjs"),
      "--root",
      join(project, ".oh-my-team"),
      "--strict",
    ], { encoding: "utf8" });
    expect(
      await readFile(
        join(roleDir(project, "backend"), "learning", "curator.jsonl"),
        "utf8",
      ),
    ).toContain('"action":"merge"');
  });

  it("rolls back files and skills.json when the curator log cannot be written", async () => {
    const { project, from, into } = await fixture();
    const learning = join(roleDir(project, "backend"), "learning");
    await mkdir(join(learning, "curator.jsonl"), { recursive: true });

    await expect(mergeSkills(project, "backend", from, into)).rejects.toThrow();
    expect(existsSync(join(roleDir(project, "backend"), "skills", from))).toBe(true);
    expect((await readSkills(project)).map((entry) => entry.id).sort()).toEqual([
      from,
      into,
    ].sort());
    const intoFile = await readFile(
      join(roleDir(project, "backend"), "skills", into, "SKILL.md"),
      "utf8",
    );
    expect(intoFile).not.toContain("## Merged from");
    expect(
      existsSync(
        join(roleDir(project, "backend"), "skills", into, "references", `merged-${from}.md`),
      ),
    ).toBe(false);
    expect(
      existsSync(
        join(roleDir(project, "backend"), "skills", into, "references", `merged-${from}-notes.md`),
      ),
    ).toBe(false);
    expect(
      existsSync(
        join(roleDir(project, "backend"), "skills", into, "scripts", `merged-${from}-check.sh`),
      ),
    ).toBe(false);
    expect(
      existsSync(
        join(roleDir(project, "backend"), "skills", into, "assets", `merged-${from}-logo.txt`),
      ),
    ).toBe(false);
  });

  it("appends -2 when a migrated resource name already exists", async () => {
    const { project, from, into } = await fixture();
    const intoReferences = join(
      roleDir(project, "backend"),
      "skills",
      into,
      "references",
    );
    await mkdir(intoReferences, { recursive: true });
    const existing = `merged-${from}-notes.md`;
    await writeFile(join(intoReferences, existing), "existing\n", "utf8");

    const result = await mergeSkills(project, "backend", from, into);
    const notes = result.files.find((file) => file.from === "references/notes.md");
    expect(notes?.path).toBe(`references/merged-${from}-notes-2.md`);
    expect(await readFile(join(intoReferences, existing), "utf8")).toBe("existing\n");
    expect(
      await readFile(join(intoReferences, `merged-${from}-notes-2.md`), "utf8"),
    ).toContain("Stable cursors");
  });

  it("exposes a Chief-only learning_merge_skills tool", async () => {
    const { project, from, into } = await fixture();
    const state = createTeamState(project, "main");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
      agent: "team-test-backend",
      branch: "main",
      directory: project,
      sessionID: "ses_backend",
      status: "review",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    await writeTeamState(project, state);
    const tools = new Map<string, any>();
    const ctx = {
      location: { project: { canonical: project, id: "proj_merge" } },
      options: {},
      tool: {
        transform: async (callback: (editor: any) => void) => {
          callback({ namespace: () => undefined, add: (tool: any) => tools.set(tool.name, tool) });
        },
      },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({
          projectID: "proj_merge",
          agent: sessionID === "ses_chief" ? "team-test-chief" : "team-test-backend",
          location: { directory: project },
          time: {},
          model: undefined,
        }),
        context: async () => [],
      },
    } as unknown as Ctx;
    await registerLearningTools(ctx, "team-test-chief");
    await expect(
      tools.get("merge_skills").execute(
        { role: "backend", from, into },
        { sessionID: "ses_backend", agent: "team-test-backend" },
      ),
    ).rejects.toThrow(/Chief/);
    const result = await tools.get("merge_skills").execute(
      { role: "backend", from, into },
      { sessionID: "ses_chief", agent: "team-test-chief" },
    );
    expect(result.content).toContain("learning_merge_skills: committed");
    expect(result.metadata.reference).toBe(`references/merged-${from}.md`);
  });
});
