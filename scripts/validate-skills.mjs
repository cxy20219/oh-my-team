#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";

const DEFAULT_ROOT = ".oh-my-team";
const RESOURCE_DIRS = ["references", "scripts", "assets"];
const SCRIPT_EXTENSIONS = new Set([
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".py",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".rb",
  ".go",
  ".rs",
  ".ps1",
  ".bat",
  ".cmd",
  ".lua",
  ".pl",
]);
const SECRET_PATTERNS = [
  /\bsk-[a-z0-9]{16,}\b/i,
  /\bghp_[a-z0-9]{20,}\b/i,
  /\bxox[baprs]-[a-z0-9-]{10,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /BEGIN [A-Z ]*PRIVATE KEY/i,
  /\bpassword\s*[:=]\s*\S+/i,
  /\bbearer\s+[a-z0-9._-]{10,}\b/i,
  /\bapi[_-]?key\s*[:=]\s*\S+/i,
];
const REQUIRED_SECTIONS = [
  { key: "何时使用", names: ["何时使用", "when to use", "usage"] },
  { key: "边界", names: ["边界", "boundar", "scope"] },
  { key: "执行流程", names: ["执行流程", "workflow", "process", "steps"] },
  { key: "验证", names: ["验证", "verification", "verify", "validation"] },
];

function usage() {
  return [
    "Validate project-local oh-my-team skills.",
    "",
    "Usage:",
    "  node scripts/validate-skills.mjs [--root .oh-my-team] [--strict] [--json]",
    "",
    "Errors always fail; --strict makes warnings fail too.",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, strict: false, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--strict") options.strict = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root needs a value");
      options.root = value;
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function listDirectories(path) {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function listEntries(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function readText(path) {
  return readFile(path, "utf8");
}

function unquote(value) {
  const text = value.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")))
  ) {
    if (text.startsWith('"')) {
      try {
        return JSON.parse(text);
      } catch {
        return text.slice(1, -1);
      }
    }
    return text.slice(1, -1);
  }
  return text;
}

function parseFrontmatter(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") {
    return { error: "frontmatter missing: first line must be ---" };
  }
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === "---") {
      end = index;
      break;
    }
  }
  if (end === -1) {
    return { error: "frontmatter missing closing ---" };
  }

  const fields = {};
  let currentKey;
  let blockStyle;
  let blockLines = [];
  const flushBlock = () => {
    if (!currentKey || !blockStyle) return;
    fields[currentKey] = blockLines.join(blockStyle === "|" ? "\n" : " ").trim();
    currentKey = undefined;
    blockStyle = undefined;
    blockLines = [];
  };

  for (let index = 1; index < end; index += 1) {
    const line = lines[index] ?? "";
    if (!line.trim()) continue;
    if (blockStyle && /^\s+/.test(line)) {
      blockLines.push(line.trim());
      continue;
    }
    flushBlock();
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      return { error: `frontmatter invalid line ${index + 1}: ${line}` };
    }
    const [, key, rawValue] = match;
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      return { error: `frontmatter duplicate key: ${key}` };
    }
    if (rawValue === "|" || rawValue === ">") {
      currentKey = key;
      blockStyle = rawValue;
      blockLines = [];
      fields[key] = "";
    } else {
      fields[key] = unquote(rawValue);
    }
  }
  flushBlock();
  return { fields, body: lines.slice(end + 1).join("\n") };
}

function descriptionLength(value) {
  return Array.from(String(value ?? "").trim()).length;
}

function hasHeading(body, names) {
  const headings = [...body.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) =>
    String(match[1]).toLowerCase(),
  );
  return headings.some((heading) => names.some((name) => heading.includes(name)));
}

function secretMatches(text) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function scriptHasFailureContract(text) {
  return /--help|\busage\s*:|\bexit\s+[1-9]|\bprocess\.exit\(\s*[1-9]|\bsys\.exit\(\s*[1-9]|\bdie\(|\bfail\(|throw new Error/.test(
    text,
  );
}

function issue(level, code, message) {
  return { level, code, message };
}

async function validateSkill(root, role, id, file) {
  const group = {
    role,
    id,
    file: relative(root, file),
    errors: [],
    warnings: [],
  };
  let text;
  try {
    text = await readText(file);
  } catch {
    group.errors.push(issue("error", "missing-skill", "SKILL.md is missing or unreadable"));
    return group;
  }

  const parsed = parseFrontmatter(text);
  if (parsed.error) {
    group.errors.push(issue("error", "frontmatter", parsed.error));
  } else {
    const { fields, body } = parsed;
    const name = String(fields.name ?? "").trim();
    const description = String(fields.description ?? "").trim();
    if (!name) group.errors.push(issue("error", "name", "frontmatter name is required"));
    else if (name !== id) {
      group.errors.push(
        issue("error", "name-mismatch", `name ${name} must equal directory ${id}`),
      );
    }
    const length = descriptionLength(description);
    if (length < 1 || length > 1024) {
      group.errors.push(
        issue(
          "error",
          "description",
          `description must be 1-1024 Unicode characters (got ${length})`,
        ),
      );
    }
    for (const section of REQUIRED_SECTIONS) {
      if (!hasHeading(body, section.names)) {
        group.warnings.push(
          issue(
            "warning",
            "section-missing",
            `missing recommended section: ${section.key}`,
          ),
        );
      }
    }
    if (body.trim().length < 80) {
      group.warnings.push(issue("warning", "empty-body", "SKILL.md body is very short"));
    }
    if (/\b(TODO|FIXME|TBD)\b/.test(text)) {
      group.warnings.push(issue("warning", "todo", "contains TODO/FIXME/TBD marker"));
    }
    if (secretMatches(text)) {
      group.errors.push(issue("error", "secret", "possible secret or token in SKILL.md"));
    }
  }

  const skillDir = join(root, "agents", role, "skills", id);
  const rootEntries = await listEntries(skillDir);
  for (const entry of rootEntries) {
    if (entry.name === "SKILL.md") continue;
    if (!RESOURCE_DIRS.includes(entry.name)) {
      group.errors.push(
        issue(
          "error",
          "unexpected-entry",
          `only references/, scripts/, assets/ are allowed (found ${entry.name})`,
        ),
      );
      continue;
    }
    if (!entry.isDirectory()) {
      group.errors.push(issue("error", "resource-not-directory", `${entry.name} must be a directory`));
      continue;
    }
    const resourceDir = join(skillDir, entry.name);
    const resourceEntries = await listEntries(resourceDir);
    if (resourceEntries.length === 0) {
      group.errors.push(issue("error", "empty-resource-dir", `${entry.name}/ is empty`));
      continue;
    }
    for (const resource of resourceEntries) {
      const resourcePath = join(resourceDir, resource.name);
      const relPath = `${entry.name}/${resource.name}`;
      if (resource.isDirectory()) {
        group.errors.push(
          issue(
            "error",
            "nested-resource",
            `${relPath} is nested; resources must be one level`,
          ),
        );
        continue;
      }
      if (!text.includes(relPath)) {
        group.errors.push(
          issue("error", "unreferenced-resource", `${relPath} is not referenced by SKILL.md`),
        );
      }
      let size = 0;
      let resourceText = "";
      try {
        size = (await stat(resourcePath)).size;
        resourceText = await readText(resourcePath);
      } catch {
        group.errors.push(issue("error", "resource-unreadable", `${relPath} is unreadable`));
        continue;
      }
      if (entry.name === "scripts") {
        if (!SCRIPT_EXTENSIONS.has(extname(resource.name).toLowerCase())) {
          group.errors.push(
            issue("error", "script-extension", `${relPath} has an unsupported script extension`),
          );
        }
        if (size === 0) {
          group.errors.push(issue("error", "empty-script", `${relPath} is empty`));
        } else if (!scriptHasFailureContract(resourceText)) {
          group.warnings.push(
            issue(
              "warning",
              "script-contract",
              `${relPath} has no --help or non-zero failure explanation`,
            ),
          );
        }
      }
      if (secretMatches(resourceText)) {
        group.errors.push(
          issue("error", "secret", `possible secret or token in ${relPath}`),
        );
      }
    }
  }
  return group;
}

async function scan(root, strict) {
  const groups = [];
  const roles = await listDirectories(join(root, "agents"));
  for (const role of roles) {
    const skillIds = await listDirectories(join(root, "agents", role, "skills"));
    for (const id of skillIds) {
      const file = join(root, "agents", role, "skills", id, "SKILL.md");
      groups.push(await validateSkill(root, role, id, file));
    }
  }
  const errors = groups.reduce((total, group) => total + group.errors.length, 0);
  const warnings = groups.reduce((total, group) => total + group.warnings.length, 0);
  return {
    ok: errors === 0 && (!strict || warnings === 0),
    strict,
    root,
    skills: groups.length,
    errors,
    warnings,
    groups,
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error));
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  const root = resolve(process.cwd(), options.root);
  if (!existsSync(root)) {
    // A fresh checkout has no project state yet; there is nothing to validate.
    const result = {
      ok: true,
      strict: options.strict,
      root,
      skills: 0,
      errors: 0,
      warnings: 0,
      groups: [],
      absent: true,
    };
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("skills: 0, errors: 0, warnings: 0");
      console.log(`validate-skills: ok (root not created yet: ${root})`);
    }
    return;
  }
  if (!existsSync(join(root, "agents"))) {
    const result = {
      ok: false,
      strict: options.strict,
      root,
      skills: 0,
      errors: 1,
      warnings: 0,
      groups: [],
      error: `agents directory not found under ${root}`,
    };
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.error(`ERROR ${result.error}`);
    process.exitCode = 1;
    return;
  }

  const result = await scan(root, options.strict);
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const group of result.groups) {
      if (group.errors.length === 0 && group.warnings.length === 0) continue;
      console.log(`${group.file}`);
      for (const item of [...group.errors, ...group.warnings]) {
        console.log(`  ${item.level.toUpperCase()} [${item.code}] ${item.message}`);
      }
    }
    console.log(
      `skills: ${result.skills}, errors: ${result.errors}, warnings: ${result.warnings}`,
    );
    console.log(result.ok ? "validate-skills: ok" : "validate-skills: failed");
  }
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
