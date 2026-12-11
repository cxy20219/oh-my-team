#!/usr/bin/env node
import { readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  cleanTarget,
  isExternalTarget,
  markdownFiles,
  parseArgs,
  parseMarkdownLinks,
  pathExists,
  readText,
  relativePath,
  repoRoot,
  resolveTarget,
} from "./lib/docs-utils.mjs";

const HARNESS_MAX_CHARS = 3_000;
const HARNESS_ENTRY = "harness/harness.md";
const ROOT = repoRoot(import.meta.url);

function inside(root, path) {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function main() {
  const options = parseArgs();
  const root = options.root ? resolve(process.cwd(), options.root) : ROOT;
  const errors = [];
  const warnings = [];
  const files = await markdownFiles(root);
  if (await pathExists(join(root, "README.md"))) files.unshift(join(root, "README.md"));
  if (await pathExists(join(root, "docs/INDEX.md"))) files.push(join(root, "docs/INDEX.md"));

  const referenced = new Set();
  for (const file of files) {
    const rel = relativePath(root, file);
    const text = await readText(file);
    for (const link of parseMarkdownLinks(text)) {
      if (isExternalTarget(link.target)) continue;
      const target = resolveTarget(file, link.target);
      if (!target) continue;
      referenced.add(relativePath(root, target));
      if (!existsSync(target)) {
        errors.push(`${rel}:${link.line} dead link -> ${link.target}`);
      }
    }
  }

  const agentsFile = join(root, "AGENTS.md");
  if (existsSync(agentsFile)) {
    errors.push("root AGENTS.md exists; project docs must not depend on a root AGENTS index");
  }
  for (const rel of ["README.md", HARNESS_ENTRY, "docs/INDEX.md"]) {
    const file = join(root, rel);
    if (!existsSync(file)) continue;
    const text = await readText(file);
    for (const link of parseMarkdownLinks(text)) {
      const target = cleanTarget(link.target);
      if (target === "AGENTS.md" || target === "./AGENTS.md") {
        errors.push(`${rel}:${link.line} must not link the root AGENTS.md index`);
      }
    }
  }

  const harness = join(root, HARNESS_ENTRY);
  if (!existsSync(harness)) {
    errors.push(`missing ${HARNESS_ENTRY}`);
  } else {
    const text = await readText(harness);
    if (Array.from(text).length > HARNESS_MAX_CHARS) {
      errors.push(
        `${HARNESS_ENTRY} is ${Array.from(text).length} chars (max ${HARNESS_MAX_CHARS})`,
      );
    }
  }

  let packageScripts = {};
  try {
    packageScripts = JSON.parse(await readText(join(root, "package.json"))).scripts ?? {};
  } catch {
    errors.push("missing or invalid package.json");
  }
  for (const [name, command] of Object.entries(packageScripts)) {
    for (const match of String(command).matchAll(/(?:^|\s)scripts\/[^\s]+/g)) {
      const path = match[0].trim();
      if (!existsSync(join(root, path))) {
        errors.push(`package script ${name} references missing ${path}`);
      }
    }
  }

  const agentsRoot = join(root, ".oh-my-team", "agents");
  if (existsSync(agentsRoot)) {
    let roles;
    try {
      roles = await readdir(agentsRoot, { withFileTypes: true });
    } catch {
      roles = [];
    }
    for (const role of roles) {
      if (!role.isDirectory()) continue;
      const roleDir = join(agentsRoot, role.name);
      const skillsFile = join(roleDir, "skills.json");
      if (!existsSync(skillsFile)) continue;
      let value;
      try {
        value = JSON.parse(await readText(skillsFile));
      } catch (error) {
        errors.push(`${relativePath(root, skillsFile)} is not valid JSON: ${String(error)}`);
        continue;
      }
      const skills = Array.isArray(value.skills) ? value.skills : [];
      const ids = new Set();
      for (const skill of skills) {
        if (!skill || typeof skill.id !== "string" || !skill.id) {
          errors.push(`${relativePath(root, skillsFile)} has a skill without an id`);
          continue;
        }
        if (ids.has(skill.id)) {
          errors.push(`${relativePath(root, skillsFile)} duplicates skill id ${skill.id}`);
        }
        ids.add(skill.id);
        if (typeof skill.path !== "string" || !skill.path) {
          errors.push(`${relativePath(root, skillsFile)} skill ${skill.id} has no path`);
          continue;
        }
        const target = resolve(roleDir, skill.path);
        if (!inside(roleDir, target)) {
          errors.push(`${relativePath(root, skillsFile)} skill ${skill.id} escapes the role directory`);
        } else if (!existsSync(target)) {
          errors.push(`${relativePath(root, skillsFile)} skill ${skill.id} missing ${skill.path}`);
        }
      }
    }
  }

  const allDocs = files.map((file) => relativePath(root, file));
  for (const rel of allDocs) {
    if (rel === "README.md" || rel === "docs/INDEX.md") continue;
    if (!referenced.has(rel)) warnings.push(`unreferenced document: ${rel}`);
  }

  const report = { root, errors, warnings };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = [
      "# Resource validation",
      "",
      `Root: \`${root}\``,
      "",
      `Errors: ${errors.length}`,
      `Warnings: ${warnings.length}`,
      "",
      "## Errors",
      "",
      ...(errors.length ? errors.map((item) => `- ${item}`) : ["(none)"]),
      "",
      "## Warnings",
      "",
      ...(warnings.length ? warnings.map((item) => `- ${item}`) : ["(none)"]),
      "",
    ];
    process.stdout.write(lines.join("\n"));
  }
  if (errors.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[validate-resources] ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
