#!/usr/bin/env node
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import {
  firstHeading,
  isExternalTarget,
  markdownFiles,
  parseArgs,
  parseFences,
  parseMarkdownLinks,
  pathExists,
  readText,
  relativePath,
  repoRoot,
  resolveTarget,
  walkAbsolute,
} from "./lib/docs-utils.mjs";

const ROOT = repoRoot(import.meta.url);
const DEFAULT_LONG_CHARS = 20_000;
const DEFAULT_LONG_LINES = 800;
const CODE_MATCH_MIN_LINES = 3;
const CODE_MATCH_RATIO = 0.3;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const SHELL_LANGS = new Set(["sh", "bash", "shell", "zsh", "console"]);
const PNPM_BUILTINS = new Set([
  "add",
  "install",
  "remove",
  "uninstall",
  "update",
  "up",
  "exec",
  "dlx",
  "why",
  "list",
  "ls",
  "outdated",
  "config",
  "store",
  "prune",
  "dedupe",
  "env",
  "publish",
  "pack",
  "link",
  "unlink",
  "node",
  "patch",
  "rebuild",
  "root",
  "login",
  "logout",
  "whoami",
  "init",
  "ci",
  "version",
  "view",
  "info",
  "search",
  "audit",
  "fund",
  "doctor",
  "help",
]);

function normalizeCodeLine(line) {
  let value = line.trim();
  if (!value || value.startsWith("//") || value.startsWith("*") || value.startsWith("/*")) {
    return "";
  }
  value = value.replace(/\s+/g, " ");
  return value.length >= 20 ? value : "";
}

async function sourceLineIndex(root) {
  const files = [];
  for (const [dir, filter] of [
    [join(root, "packages"), (path) => SOURCE_EXTENSIONS.has(extname(path))],
    [join(root, "scripts"), (path) => SOURCE_EXTENSIONS.has(extname(path))],
  ]) {
    files.push(...(await walkAbsolute(dir, filter)));
  }
  const index = new Map();
  for (const file of files) {
    let text;
    try {
      text = await readText(file);
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      const line = normalizeCodeLine(raw);
      if (!line) continue;
      let owners = index.get(line);
      if (!owners) {
        owners = new Set();
        index.set(line, owners);
      }
      owners.add(relativePath(root, file));
    }
  }
  return index;
}

function shellCommands(block) {
  if (!SHELL_LANGS.has(block.lang)) return [];
  const commands = [];
  for (let index = 0; index < block.lines.length; index += 1) {
    let line = block.lines[index].trim().replace(/^>\s*/, "");
    if (!line || line.startsWith("#")) continue;
    line = line.replace(/^\$\s*/, "");
    if (/(?:\s\\|\\)$/.test(line)) line = line.replace(/\s*\\$/, "");
    if (!/^(?:\$ )?(?:pnpm|npm|node|npx|git|opencode|bash|sh|chmod|mkdir|cp|mv|rm|ls|cat|find|grep|sed|awk|curl|python)\b/.test(line)) {
      continue;
    }
    commands.push({ line: block.startLine + index + 1, command: line });
  }
  return commands;
}

function findCommands({ root, file, blocks, packageScripts, scriptFiles }) {
  const findings = [];
  for (const block of blocks) {
    for (const item of shellCommands(block)) {
      const command = item.command;
      let match = /^(?:pnpm|npm)(?:\s+run)?\s+([^\s]+)/.exec(command);
      if (match) {
        const name = match[1];
        if (name.startsWith("-") || PNPM_BUILTINS.has(name) || packageScripts.has(name)) continue;
        findings.push({
          file,
          line: item.line,
          command,
          reason: `unknown package script: ${name}`,
        });
        continue;
      }
      match = /^node\s+(?:\.\/)?(scripts\/[^\s]+)/.exec(command);
      if (match) {
        const target = match[1];
        if (!existsSync(join(root, target))) {
          findings.push({
            file,
            line: item.line,
            command,
            reason: `missing script file: ${target}`,
          });
        } else if (!scriptFiles.has(target)) {
          findings.push({
            file,
            line: item.line,
            command,
            reason: `not referenced by package.json/scripts inventory: ${target}`,
          });
        }
      }
    }
  }
  return findings;
}

async function missingPath(path) {
  try {
    await stat(path);
    return false;
  } catch {
    return true;
  }
}

async function main() {
  const options = parseArgs();
  const root = options.root ? resolveRoot(options.root) : ROOT;
  const files = await markdownFiles(root);
  if (await pathExists(join(root, "README.md"))) files.unshift(join(root, "README.md"));

  const packageScripts = new Set();
  try {
    const pkg = JSON.parse(await readText(join(root, "package.json")));
    for (const name of Object.keys(pkg.scripts ?? {})) packageScripts.add(name);
  } catch {
    // A directory without package.json still gets a report.
  }
  const scriptFiles = new Set();
  for (const file of await walkAbsolute(join(root, "scripts"), () => true)) {
    scriptFiles.add(relativePath(root, file));
  }

  const linkTargets = [];
  const documents = [];
  const deadLinks = [];
  const codeBlocks = [];
  const unscripted = [];
  const longDocuments = [];

  for (const file of files) {
    const text = await readText(file);
    const rel = relativePath(root, file);
    const lines = text.split("\n").length;
    documents.push({ file: rel, chars: text.length, lines, title: firstHeading(text) });
    if (text.length > DEFAULT_LONG_CHARS || lines > DEFAULT_LONG_LINES) {
      longDocuments.push({ file: rel, chars: text.length, lines });
    }
    for (const link of parseMarkdownLinks(text)) {
      if (isExternalTarget(link.target)) continue;
      const target = resolveTarget(file, link.target);
      if (!target) continue;
      linkTargets.push({ file: rel, target, line: link.line });
      linkTargets.push({ file: rel, target: relativePath(root, target), line: link.line });
      if (await missingPath(target)) {
        deadLinks.push({ file: rel, line: link.line, target: link.target });
      }
    }
    const blocks = parseFences(text);
    for (const block of blocks) {
      const significant = [...new Set(block.lines.map(normalizeCodeLine).filter(Boolean))];
      codeBlocks.push({
        file: rel,
        line: block.startLine,
        lang: block.lang,
        significantLines: significant.length,
        lines: block.lines,
        block,
      });
    }
    unscripted.push(
      ...findCommands({
        root,
        file: rel,
        blocks,
        packageScripts,
        scriptFiles,
      }),
    );
  }

  const sourceIndex = await sourceLineIndex(root);
  const suspicious = [];
  for (const entry of codeBlocks) {
    if (entry.significantLines < CODE_MATCH_MIN_LINES) continue;
    const owners = new Map();
    let matched = 0;
    const samples = [];
    for (const line of new Set(entry.lines.map(normalizeCodeLine).filter(Boolean))) {
      const files = sourceIndex.get(line);
      if (!files) continue;
      matched += 1;
      samples.push(line.slice(0, 80));
      for (const file of files) owners.set(file, (owners.get(file) ?? 0) + 1);
    }
    const ratio = matched / entry.significantLines;
    if (matched < CODE_MATCH_MIN_LINES || ratio < CODE_MATCH_RATIO) continue;
    const source = [...owners.entries()].sort((a, b) => b[1] - a[1])[0];
    suspicious.push({
      file: entry.file,
      line: entry.line,
      lang: entry.lang,
      matchedLines: matched,
      significantLines: entry.significantLines,
      ratio: Number(ratio.toFixed(2)),
      source: source?.[0],
      sample: samples.slice(0, 3),
    });
  }

  const referenced = new Set();
  for (const link of linkTargets) {
    if (typeof link.target === "string") referenced.add(link.target);
  }
  const unreferenced = [];
  const entries = new Set(["README.md", "docs/INDEX.md"]);
  for (const doc of documents) {
    if (entries.has(doc.file)) continue;
    if (!referenced.has(doc.file)) unreferenced.push(doc);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    root,
    thresholds: {
      longChars: DEFAULT_LONG_CHARS,
      longLines: DEFAULT_LONG_LINES,
      codeMatchMinLines: CODE_MATCH_MIN_LINES,
      codeMatchRatio: CODE_MATCH_RATIO,
    },
    summary: {
      documents: documents.length,
      deadLinks: deadLinks.length,
      unreferencedFiles: unreferenced.length,
      suspiciousCodeBlocks: suspicious.length,
      unscriptedCommands: unscripted.length,
      longDocuments: longDocuments.length,
    },
    deadLinks,
    unreferencedFiles: unreferenced,
    suspiciousCodeBlocks: suspicious,
    unscriptedCommands: unscripted,
    longDocuments,
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const lines = [
    "# Dead text audit",
    "",
    `Root: \`${root}\``,
    "",
    "| category | count |",
    "|---|---:|",
    `| documents | ${report.summary.documents} |`,
    `| dead links | ${report.summary.deadLinks} |`,
    `| unreferenced files | ${report.summary.unreferencedFiles} |`,
    `| suspicious code blocks | ${report.summary.suspiciousCodeBlocks} |`,
    `| unscripted commands | ${report.summary.unscriptedCommands} |`,
    `| long documents | ${report.summary.longDocuments} |`,
    "",
    "## Dead links",
    "",
    ...(deadLinks.length
      ? deadLinks.map((item) => `- ${item.file}:${item.line} -> \`${item.target}\``)
      : ["(none)"]),
    "",
    "## Unreferenced files",
    "",
    ...(unreferenced.length
      ? unreferenced.map((item) => `- ${item.file} (${item.chars} chars)`)
      : ["(none)"]),
    "",
    "## Suspicious code blocks",
    "",
    ...(suspicious.length
      ? suspicious.map(
          (item) =>
            `- ${item.file}:${item.line} ${item.matchedLines}/${item.significantLines} lines match \`${item.source ?? "?"}\``,
        )
      : ["(none)"]),
    "",
    "## Unscripted commands",
    "",
    ...(unscripted.length
      ? unscripted.map(
          (item) => `- ${item.file}:${item.line} \`${item.command}\` (${item.reason})`,
        )
      : ["(none)"]),
    "",
    "## Long documents",
    "",
    ...(longDocuments.length
      ? longDocuments.map(
          (item) => `- ${item.file} (${item.chars} chars, ${item.lines} lines)`,
        )
      : ["(none)"]),
    "",
  ];
  process.stdout.write(lines.join("\n"));
}

function resolveRoot(value) {
  return resolve(process.cwd(), value);
}

main().catch((error) => {
  console.error(`[audit-dead-text] ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
