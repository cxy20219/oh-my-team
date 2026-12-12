#!/usr/bin/env node
import { readdir, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  firstHeading,
  firstParagraph,
  parseArgs,
  readText,
  relativePath,
  repoRoot,
  walkAbsolute,
} from "./lib/docs-utils.mjs";

const ROOT = repoRoot(import.meta.url);

function link(fromFile, target) {
  const value = relative(dirname(fromFile), target).split("\\").join("/");
  return value.startsWith(".") ? value : `./${value}`;
}

function escape(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

async function scriptDescriptions(root, packageScripts) {
  const files = await walkAbsolute(join(root, "scripts"), (path) => path.endsWith(".mjs"));
  const descriptions = new Map();
  for (const [name, command] of Object.entries(packageScripts)) {
    const match = /scripts\/([^\s]+)/.exec(String(command));
    if (match) {
      const key = match[1];
      const current = descriptions.get(key) ?? [];
      current.push(name);
      descriptions.set(key, current);
    }
  }
  const result = [];
  for (const file of files) {
    const name = basename(file);
    const rel = relativePath(root, file);
    const scripts = descriptions.get(rel) ?? descriptions.get(name) ?? [];
    let summary = scripts.length > 0 ? scripts.map((item) => `\`pnpm ${item}\``).join(", ") : "";
    if (!summary) {
      const text = await readText(file).catch(() => "");
      const comment = text.split("\n").find((line) => /^\/\/\s*\S/.test(line.trim()));
      summary = comment ? comment.trim().replace(/^\/\/\s*/, "").slice(0, 120) : "";
    }
    result.push({ file: rel, name, summary });
  }
  return result;
}

async function docsEntries(root, indexFile) {
  const files = await walkAbsolute(join(root, "docs"), (path) => path.endsWith(".md"));
  const entries = await Promise.all(
    files
      .filter((file) => file !== indexFile && !file.includes("/docs/archive/"))
      .map(async (file) => {
        const text = await readText(file);
        return {
          file: relativePath(root, file),
          title: firstHeading(text) ?? basename(file, ".md"),
          summary: firstParagraph(text),
          href: link(indexFile, file),
        };
      }),
  );
  return entries.sort((a, b) => a.file.localeCompare(b.file));
}

async function skillEntries(root, indexFile) {
  // Project-local skills live under the gitignored .oh-my-team directory, so
  // their links would break in a fresh clone. Opt in for a local index.
  if (process.env.OH_MY_TEAM_DOCS_SKILLS !== "1") return [];
  const agentsRoot = join(root, ".oh-my-team", "agents");
  if (!existsSync(agentsRoot)) return [];
  let roles;
  try {
    roles = await readdir(agentsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const result = [];
  for (const role of roles.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!role.isDirectory()) continue;
    const roleDir = join(agentsRoot, role.name);
    const skillsFile = join(roleDir, "skills.json");
    const indexed = new Set();
    if (existsSync(skillsFile)) {
      let value;
      try {
        value = JSON.parse(await readText(skillsFile));
      } catch {
        value = { skills: [] };
      }
      const skills = Array.isArray(value.skills) ? value.skills : [];
      for (const skill of skills.sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
        if (!skill || typeof skill.id !== "string" || typeof skill.path !== "string") continue;
        const target = join(roleDir, skill.path);
        indexed.add(skill.id);
        result.push({
          role: role.name,
          id: skill.id,
          title: skill.title ?? skill.id,
          status: skill.status ?? "active",
          href: link(indexFile, target),
          exists: existsSync(target),
        });
      }
    }
    // Also list on-disk skill directories that are not in skills.json, so the
    // index still works before the active index is generated.
    const skillsDir = join(roleDir, "skills");
    let entries = [];
    try {
      entries = await readdir(skillsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || indexed.has(entry.name)) continue;
      const target = join(skillsDir, entry.name, "SKILL.md");
      if (!existsSync(target)) continue;
      result.push({
        role: role.name,
        id: entry.name,
        title: entry.name,
        status: "active",
        href: link(indexFile, target),
        exists: true,
      });
    }
  }
  return result;
}

async function main() {
  const options = parseArgs();
  const root = options.root ? resolve(process.cwd(), options.root) : ROOT;
  const indexFile = join(root, "docs", "INDEX.md");

  let packageScripts = {};
  try {
    packageScripts = JSON.parse(await readText(join(root, "package.json"))).scripts ?? {};
  } catch {
    packageScripts = {};
  }

  const docs = await docsEntries(root, indexFile);
  const scripts = await scriptDescriptions(root, packageScripts);
  const skills = await skillEntries(root, indexFile);

  const lines = [
    "# Project Index",
    "",
    "Generated by `scripts/docs-index.mjs`; edit the source files, not this page.",
    "",
    "## Docs",
    "",
    ...(docs.length
      ? docs.map(
          (item) =>
            `- [${escape(item.title)}](${item.href}) — \`${item.file}\`${item.summary ? `: ${escape(item.summary)}` : ""}`,
        )
      : ["(none)"]),
    "",
    "## Scripts",
    "",
    ...(scripts.length
      ? scripts.map(
          (item) =>
            `- [${item.name}](${link(indexFile, join(root, item.file))}) — \`${item.file}\`${item.summary ? `: ${escape(item.summary)}` : ""}`,
        )
      : ["(none)"]),
    "",
    "## Skills",
    "",
    ...(skills.length
      ? skills.map(
          (item) =>
            `- ${item.role}/${item.id} (${item.status}) — [${escape(item.title)}](${item.href})${item.exists ? "" : " **(missing)**"}`,
        )
      : ["(none)"]),
    "",
  ];
  const markdown = lines.join("\n");
  if (options.write) {
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(indexFile, markdown, "utf8");
    process.stderr.write(`wrote ${relativePath(root, indexFile)}\n`);
  }
  process.stdout.write(markdown);
}

main().catch((error) => {
  console.error(`[docs-index] ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
