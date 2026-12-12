import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../../scripts/prompts-sync.mjs", import.meta.url));
const roots: string[] = [];

interface Fixture {
  repo: string;
  project: string;
}

function fixture(withDist = true): Fixture {
  const base = mkdtempSync(join(tmpdir(), "oh-my-team-prompts-sync-"));
  roots.push(base);
  const repo = join(base, "repo");
  const project = join(base, "project");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "packages", "opencode", "dist"), { recursive: true });
  mkdirSync(join(repo, "packages", "core", "dist"), { recursive: true });
  mkdirSync(project, { recursive: true });
  copyFileSync(SCRIPT, join(repo, "scripts", "prompts-sync.mjs"));
  writeFileSync(
    join(repo, "packages", "opencode", "package.json"),
    '{"type":"module"}\n',
    "utf8",
  );
  writeFileSync(
    join(repo, "packages", "core", "package.json"),
    '{"type":"module"}\n',
    "utf8",
  );
  if (withDist) {
    writeFileSync(
      join(repo, "packages", "opencode", "dist", "prompts.js"),
      [
        'export function defaultBasePrompt() { return "# Base prompt\\n"; }',
        'export function defaultTeamRules() { return "# Team rules\\n"; }',
        'export function defaultRolePrompt(role) { return `# Role: ${role}\\n`; }',
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(repo, "packages", "opencode", "dist", "chief-prompt.js"),
      'export const CHIEF_SYSTEM = "CHIEF prompt\\n";\n',
      "utf8",
    );
    writeFileSync(
      join(repo, "packages", "core", "dist", "roles.js"),
      [
        'const roles = ["arch", "backend", "frontend", "test", "docs", "review"];',
        "export const DEFAULT_ROLE_TEMPLATES = roles.map((role) => ({ role }));",
        "",
      ].join("\n"),
      "utf8",
    );
  }
  return { repo, project };
}

function run(fx: Fixture, args: string[] = []) {
  const result = spawnSync(
    process.execPath,
    [join(fx.repo, "scripts", "prompts-sync.mjs"), "--root", fx.project, ...args],
    { encoding: "utf8" },
  );
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function agentFile(fx: Fixture, path: string): string {
  return join(fx.project, ".oh-my-team", "agents", path);
}

function writeAgent(fx: Fixture, role: string, prompt?: string): void {
  const dir = agentFile(fx, role);
  mkdirSync(dir, { recursive: true });
  if (prompt !== undefined) writeFileSync(join(dir, "prompt.md"), prompt, "utf8");
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("prompts:sync", () => {
  it("writes shared/chief defaults, syncs standard roles, and preserves custom roles", () => {
    const fx = fixture();
    writeAgent(fx, "backend", "old backend\n");
    writeAgent(fx, "frontend");
    writeAgent(fx, "backend2", "custom backend2\n");
    writeAgent(fx, "backend3");
    writeAgent(fx, "ops");

    const first = run(fx);
    expect(first.status).toBe(0);
    expect(readFileSync(agentFile(fx, "base.md"), "utf8")).toBe("# Base prompt\n");
    expect(readFileSync(agentFile(fx, "team-rules.md"), "utf8")).toBe("# Team rules\n");
    expect(readFileSync(agentFile(fx, "chief/prompt.md"), "utf8")).toBe("CHIEF prompt\n");
    expect(readFileSync(agentFile(fx, "backend/prompt.md"), "utf8")).toBe("# Role: backend\n");
    expect(readFileSync(agentFile(fx, "frontend/prompt.md"), "utf8")).toBe(
      "# Role: frontend\n",
    );

    // Custom roles keep user content, or get an explicit prefix mapping.
    expect(readFileSync(agentFile(fx, "backend2/prompt.md"), "utf8")).toBe(
      "custom backend2\n",
    );
    expect(readFileSync(agentFile(fx, "backend3/prompt.md"), "utf8")).toBe(
      "# Role: backend\n",
    );
    expect(existsSync(agentFile(fx, "ops/prompt.md"))).toBe(false);

    expect(first.stdout).toContain("changed");
    expect(first.stdout).toContain("preserved");
    expect(first.stdout).toContain("mapped backend3 -> backend");
    expect(first.stdout).toContain("skipped");

    const second = run(fx);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("unchanged");
    expect(second.stdout).toContain("preserved");
  });

  it("--check reports drift without writing and ignores preserved custom roles", () => {
    const fx = fixture();
    writeAgent(fx, "backend2", "custom backend2\n");
    expect(run(fx).status).toBe(0);
    expect(run(fx, ["--check"]).status).toBe(0);

    writeFileSync(agentFile(fx, "base.md"), "tampered\n", "utf8");
    const checked = run(fx, ["--check"]);
    expect(checked.status).toBe(1);
    expect(`${checked.stdout}${checked.stderr}`).toContain("base.md");
    expect(readFileSync(agentFile(fx, "base.md"), "utf8")).toBe("tampered\n");

    // Custom role drift is intentional and must not fail the check.
    writeFileSync(agentFile(fx, "backend2/prompt.md"), "changed by user\n", "utf8");
    expect(run(fx).status).toBe(0);
    expect(run(fx, ["--check"]).status).toBe(0);
  });

  it("--check passes when a fresh checkout has no runtime prompts yet", () => {
    const fx = fixture();
    const result = run(fx, ["--check"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("absent");
    expect(existsSync(agentFile(fx, "base.md"))).toBe(false);
  });

  it("asks for a build when compiled defaults are missing", () => {
    const fx = fixture(false);
    const result = run(fx);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("pnpm build");
  });
});
