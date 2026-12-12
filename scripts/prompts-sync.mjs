#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = {
  prompts: join(REPO, "packages", "opencode", "dist", "prompts.js"),
  chief: join(REPO, "packages", "opencode", "dist", "chief-prompt.js"),
  roles: join(REPO, "packages", "core", "dist", "roles.js"),
};

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: node scripts/prompts-sync.mjs [--check] [--root <project>]

Write runtime agent prompts from the compiled defaults:
  .oh-my-team/agents/base.md
  .oh-my-team/agents/team-rules.md
  .oh-my-team/agents/chief/prompt.md
  .oh-my-team/agents/<standard-role>/prompt.md (only if the role directory exists)

Custom roles keep their existing prompt.md. A missing prompt is mapped to the
longest matching standard role prefix (backend2 -> backend); otherwise it is
skipped. --check compares without writing and exits 1 on any mismatch.`);
  process.exit(0);
}

const check = args.includes("--check");
const rootIndex = args.indexOf("--root");
if (rootIndex >= 0 && !args[rootIndex + 1]) {
  console.error("[prompts-sync] --root needs a directory");
  process.exit(2);
}
const root = resolve(rootIndex >= 0 ? args[rootIndex + 1] : process.cwd());

const missing = Object.values(DIST).filter((path) => !existsSync(path));
if (missing.length > 0) {
  console.error("[prompts-sync] compiled defaults missing:");
  for (const path of missing) console.error(`- ${relative(REPO, path)}`);
  console.error("Run `pnpm build` first, or use `pnpm prompts:sync` (it builds).");
  process.exit(2);
}

const prompts = await import(pathToFileURL(DIST.prompts).href);
const chief = await import(pathToFileURL(DIST.chief).href);
const roles = await import(pathToFileURL(DIST.roles).href);

const standardRoles = roles.DEFAULT_ROLE_TEMPLATES.map((template) => template.role);
const agentsDir = join(root, ".oh-my-team", "agents");

function canonical(text) {
  return `${String(text).trimEnd()}\n`;
}

async function isDirectory(path) {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function read(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function assertRoot() {
  const marker = join(root, ".oh-my-team");
  let info;
  try {
    info = await lstat(marker);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`refusing to sync ${root}: .oh-my-team is not a real directory`);
  }
}

/** backend2/backend3 -> backend; unrelated custom names stay untouched. */
function templateRole(name) {
  return standardRoles
    .filter(
      (role) =>
        name.startsWith(role) && /^[0-9._-]*$/.test(name.slice(role.length)),
    )
    .sort((a, b) => b.length - a.length)[0];
}

function manifestKey(agentsDir, path) {
  const rel = relative(agentsDir, path).split("\\").join("/");
  if (rel === "base.md") return "base";
  if (rel === "team-rules.md") return "teamRules";
  if (rel === "chief/prompt.md") return "chief";
  const match = /^([^/]+)\/prompt\.md$/.exec(rel);
  return match ? `role:${match[1]}` : undefined;
}

async function main() {
  await assertRoot();

  const targets = [
    {
      path: join(agentsDir, "base.md"),
      content: canonical(prompts.defaultBasePrompt()),
    },
    {
      path: join(agentsDir, "team-rules.md"),
      content: canonical(prompts.defaultTeamRules()),
    },
    {
      path: join(agentsDir, "chief", "prompt.md"),
      content: canonical(chief.CHIEF_SYSTEM),
    },
  ];

  for (const role of standardRoles) {
    const dir = join(agentsDir, role);
    if (!(await isDirectory(dir))) continue;
    targets.push({
      path: join(dir, "prompt.md"),
      content: canonical(prompts.defaultRolePrompt(role)),
    });
  }

  const preserved = [];
  const skipped = [];
  const entries = await readdir(agentsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "chief" || standardRoles.includes(entry.name)) continue;
    const target = join(agentsDir, entry.name, "prompt.md");
    if (existsSync(target)) {
      preserved.push(target);
      continue;
    }
    const mapped = templateRole(entry.name);
    if (!mapped) {
      skipped.push(target);
      continue;
    }
    targets.push({
      path: target,
      content: canonical(prompts.defaultRolePrompt(mapped)),
      mapping: `${entry.name} -> ${mapped}`,
    });
  }

  const changed = [];
  const unchanged = [];
  const absent = [];
  for (const target of targets) {
    const current = await read(target.path);
    if (current === undefined) {
      // A fresh checkout has no runtime prompts yet; absence is expected.
      absent.push(target);
      if (check) continue;
      changed.push(target);
      await mkdir(dirname(target.path), { recursive: true });
      await writeFile(target.path, target.content, { encoding: "utf8", mode: 0o600 });
      continue;
    }
    if (current === target.content) {
      unchanged.push(target);
      continue;
    }
    changed.push(target);
    if (check) continue;
    await writeFile(target.path, target.content, { encoding: "utf8", mode: 0o600 });
  }

  const label = (path) => relative(root, path);
  if (check) {
    for (const target of changed) {
      console.log(`changed  ${label(target.path)}${target.mapping ? ` (mapped ${target.mapping})` : ""}`);
    }
    if (changed.length > 0) {
      console.error(
        `prompts: check failed: ${changed.length} file(s) out of sync (root=${root})`,
      );
      process.exit(1);
    }
    console.log(
      `prompts: check ok (${targets.length - absent.length} file(s), ${absent.length} absent, ${preserved.length} preserved, ${skipped.length} skipped)`,
    );
    return;
  }

  for (const target of changed) {
    console.log(`changed  ${label(target.path)}${target.mapping ? ` (mapped ${target.mapping})` : ""}`);
  }
  for (const target of unchanged) console.log(`unchanged ${label(target.path)}`);
  for (const path of preserved) console.log(`preserved ${label(path)} (custom role)`);
  for (const path of skipped) console.log(`skipped  ${label(path)} (no matching role template)`);
  console.log(
    `prompts: ${changed.length} changed, ${unchanged.length} unchanged, ${preserved.length} preserved, ${skipped.length} skipped (root=${root})`,
  );

  const defaults = {};
  for (const target of targets) {
    const key = manifestKey(agentsDir, target.path);
    if (key) defaults[key] = createHash("sha256").update(target.content).digest("hex");
  }
  await writeFile(
    join(agentsDir, ".prompt-sync.json"),
    `${JSON.stringify({ version: 1, defaults }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

await main();
