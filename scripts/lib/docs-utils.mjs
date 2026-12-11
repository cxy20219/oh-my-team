import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function repoRoot(importMetaUrl) {
  return resolve(dirname(fileURLToPath(importMetaUrl)), "..");
}

export function parseArgs(argv = process.argv.slice(2)) {
  const options = { root: undefined, json: false, write: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--write") options.write = true;
    else if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root needs a value");
      options.root = value;
      index += 1;
    }
  }
  return options;
}

export async function readText(path) {
  return readFile(path, "utf8");
}

export async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".oh-my-team", "worktrees"]);

export async function walkFiles(root, relativeDirs, filter) {
  const files = [];
  async function visit(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".gitkeep") {
        if (entry.name !== ".oh-my-team") continue;
      }
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await visit(path);
      } else if (entry.isFile()) {
        if (entry.name === ".gitkeep") continue;
        if (!filter || filter(path)) files.push(path);
      }
    }
  }
  for (const dir of relativeDirs) {
    await visit(join(root, dir));
  }
  return files.sort();
}

export async function walkAbsolute(root, filter) {
  const files = [];
  async function visit(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".oh-my-team") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await visit(path);
      } else if (entry.isFile() && (!filter || filter(path))) {
        files.push(path);
      }
    }
  }
  await visit(root);
  return files.sort();
}

export function relativePath(root, path) {
  return relative(root, path).split("\\").join("/");
}

export function markdownFiles(root) {
  return walkFiles(
    root,
    ["docs", "harness"],
    (path) => extname(path) === ".md" && !path.includes("/docs/archive/"),
  );
}

const LINK = /!?\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^)]*["'])?\s*\)/g;
const LINK_DEFINITION = /^\s*\[[^\]]+\]:\s*(\S+)/gm;

export function parseMarkdownLinks(text) {
  const links = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    LINK.lastIndex = 0;
    let match;
    while ((match = LINK.exec(line)) !== null) {
      links.push({ target: match[1], line: index + 1 });
    }
  }
  LINK_DEFINITION.lastIndex = 0;
  let definition;
  while ((definition = LINK_DEFINITION.exec(text)) !== null) {
    const before = text.slice(0, definition.index);
    links.push({
      target: definition[1],
      line: before.split("\n").length,
    });
  }
  return links;
}

export function isExternalTarget(target) {
  return (
    !target ||
    target.startsWith("#") ||
    target.startsWith("/") ||
    /^[a-z][a-z0-9+.-]*:/i.test(target)
  );
}

export function cleanTarget(target) {
  let value = target.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1);
  value = value.split("#")[0].split("?")[0];
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function resolveTarget(file, target) {
  const cleaned = cleanTarget(target);
  if (!cleaned) return undefined;
  return resolve(dirname(file), cleaned);
}

export function parseFences(text) {
  const blocks = [];
  const lines = text.split("\n");
  let current = undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!current) {
      const open = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
      if (open) {
        current = {
          marker: open[1],
          lang: (open[2] || "").toLowerCase(),
          startLine: index + 1,
          lines: [],
        };
      }
      continue;
    }
    const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (close && close[1][0] === current.marker[0] && close[1].length >= current.marker.length) {
      blocks.push(current);
      current = undefined;
      continue;
    }
    current.lines.push(line);
  }
  return blocks;
}

export function firstHeading(text) {
  const match = /^#\s+(.+?)\s*$/m.exec(text);
  return match ? match[1].trim() : undefined;
}

export function firstParagraph(text) {
  const lines = text.split("\n").slice(1);
  const collected = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("```") || line.startsWith("|")) {
      if (collected.length > 0) break;
      continue;
    }
    collected.push(line.replace(/^[-*]\s+/, ""));
    if (collected.join(" ").length > 120) break;
  }
  return collected.join(" ").slice(0, 160);
}
