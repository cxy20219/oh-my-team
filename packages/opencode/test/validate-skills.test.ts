import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const script = join(repo, "scripts", "validate-skills.mjs");
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "oh-my-team-skills-"));
  roots.push(root);
  mkdirSync(join(root, "agents"), { recursive: true });
  return root;
}

function write(project, role, id, files, body = true, frontmatter = true) {
  const dir = join(project, "agents", role, "skills", id);
  mkdirSync(dir, { recursive: true });
  const header = frontmatter
    ? [
        "---",
        `name: ${id}`,
        "description: Use when validating a skill fixture.",
        "---",
        "",
      ].join("\n")
    : "";
  const bodyText = body
    ? [
        "# Demo",
        "",
        "## 何时使用",
        "- Use this when testing.",
        "",
        "## 边界",
        "- Stay inside the skill.",
        "",
        "## 执行流程",
        "1. Read references/note.md and run scripts/check.mjs.",
        "",
        "## 验证",
        "- Run the script and check assets/template.txt.",
      ].join("\n")
    : "# Demo\n";
  writeFileSync(join(dir, "SKILL.md"), `${header}${bodyText}\n`, "utf8");
  for (const [file, content] of Object.entries(files)) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf8");
  }
  return dir;
}

function run(project, args = []) {
  const result = spawnSync(process.execPath, [script, "--root", project, "--json", ...args], {
    encoding: "utf8",
    cwd: repo,
  });
  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = undefined;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

const validFiles = {
  "references/note.md": "note\n",
  "scripts/check.mjs": "#!/usr/bin/env node\nconsole.log('--help');\nprocess.exit(1);\n",
  "assets/template.txt": "template\n",
};

describe("validate-skills", () => {
  it("passes a valid fixture with resources", () => {
    const project = fixture();
    write(project, "backend", "demo", validFiles);
    const result = run(project);
    expect(result.status).toBe(0);
    expect(result.json?.errors).toBe(0);
    expect(result.json?.warnings).toBe(0);
    expect(result.json?.skills).toBe(1);
  });

  it("fails when frontmatter is missing", () => {
    const project = fixture();
    write(project, "backend", "demo", {}, true, false);
    const result = run(project);
    expect(result.status).toBe(1);
    expect(result.json?.groups[0]?.errors.map((item) => item.code)).toContain("frontmatter");
  });

  it("fails when name does not match the directory id", () => {
    const project = fixture();
    const dir = write(project, "backend", "demo", validFiles);
    const text = `---\nname: other\ndescription: Use when testing.\n---\n\n${"## 何时使用\n## 边界\n## 执行流程\n## 验证\n"}`;
    writeFileSync(join(dir, "SKILL.md"), text, "utf8");
    const result = run(project);
    expect(result.status).toBe(1);
    expect(result.json?.groups[0]?.errors.map((item) => item.code)).toContain("name-mismatch");
  });

  it("fails on unreferenced resources", () => {
    const project = fixture();
    write(project, "backend", "demo", { ...validFiles, "references/unused.md": "unused\n" });
    const result = run(project);
    expect(result.status).toBe(1);
    expect(result.json?.groups[0]?.errors.map((item) => item.code)).toContain(
      "unreferenced-resource",
    );
  });

  it("fails on empty scripts", () => {
    const project = fixture();
    const dir = write(project, "backend", "demo", { "scripts/empty.sh": "" });
    const body = [
      "---",
      "name: demo",
      "description: Use when testing.",
      "---",
      "",
      "# Demo",
      "## 何时使用",
      "## 边界",
      "## 执行流程",
      "scripts/empty.sh",
      "## 验证",
    ].join("\n");
    writeFileSync(join(dir, "SKILL.md"), body, "utf8");
    const result = run(project);
    expect(result.status).toBe(1);
    expect(result.json?.groups[0]?.errors.map((item) => item.code)).toContain("empty-script");
  });

  it("fails on secrets in resources", () => {
    const project = fixture();
    write(project, "backend", "demo", {
      ...validFiles,
      "references/secret.md": "sk-abcdefghijklmnopqrst\n",
    });
    const result = run(project);
    expect(result.status).toBe(1);
    expect(result.json?.groups[0]?.errors.map((item) => item.code)).toContain("secret");
  });

  it("passes when the project root has not been created yet", () => {
    const base = mkdtempSync(join(tmpdir(), "oh-my-team-skills-"));
    roots.push(base);
    const project = join(base, "missing");
    const result = run(project);
    expect(result.status).toBe(0);
    expect(result.json?.absent).toBe(true);
    expect(result.json?.skills).toBe(0);
  });

  it("fails when the root exists without an agents directory", () => {
    const project = mkdtempSync(join(tmpdir(), "oh-my-team-skills-"));
    roots.push(project);
    const result = run(project);
    expect(result.status).toBe(1);
    expect(result.json?.error).toContain("agents directory not found");
  });

  it("turns section warnings into failures with --strict", () => {
    const project = fixture();
    write(project, "backend", "demo", {}, false);
    const loose = run(project);
    expect(loose.status).toBe(0);
    expect(loose.json?.warnings).toBeGreaterThan(0);
    const strict = run(project, ["--strict"]);
    expect(strict.status).toBe(1);
  });
});
