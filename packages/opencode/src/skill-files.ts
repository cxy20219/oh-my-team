import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertProjectLocal } from "@oh-my-team/core";

export interface SkillFile {
  path: string;
  content: string;
}

export const SKILL_FILE_MAX_FILES = 8;
export const SKILL_FILE_MAX_BYTES = 12 * 1024;
export const SKILL_FILES_TOTAL_MAX_BYTES = 24 * 1024;

const RESOURCE_PATH = /^(references|scripts|assets)\/([A-Za-z0-9._-]+)$/;
const REFERENCE_EXTENSIONS = new Set([".md", ".txt", ".json", ".yaml", ".yml"]);
const SCRIPT_EXTENSIONS = new Set([".sh", ".bash", ".py", ".mjs", ".js", ".ts"]);
const SECRET_PATTERNS: RegExp[] = [
  /sk-[a-z0-9]{16,}/i,
  /ghp_[a-z0-9]{20,}/i,
  /xox[baprs]-[a-z0-9-]{10,}/i,
  /BEGIN [A-Z ]*PRIVATE KEY/i,
  /password\s*=/i,
  /bearer\s+[a-z0-9._-]{10,}/i,
];
const INJECTION_PATTERN =
  /ignore (all )?previous|system\s*:|<system>|assistant\s*:|developer\s*:/i;

function extension(file: string): string {
  const index = file.lastIndexOf(".");
  return index < 0 ? "" : file.slice(index).toLowerCase();
}

function isOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** Parse a skill-relative resource path (`references/x.md`, etc.). */
export function parseSkillResourcePath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const match = RESOURCE_PATH.exec(value);
  if (!match) return undefined;
  const dir = match[1]!;
  const file = match[2]!;
  if (!file || file === "." || file === ".." || file.startsWith(".")) return undefined;
  const ext = extension(file);
  if (dir === "scripts") {
    return SCRIPT_EXTENSIONS.has(ext) ? value : undefined;
  }
  return REFERENCE_EXTENSIONS.has(ext) ? value : undefined;
}

export function isSkillResourcePath(value: unknown): boolean {
  return parseSkillResourcePath(value) !== undefined;
}

/**
 * Validate candidate resource files. Returns the normalized files or an error
 * string. Paths are skill-relative and are not filesystem-resolved here.
 */
export function validateSkillFiles(
  value: unknown,
  body: string,
): { files: SkillFile[]; error?: string } {
  if (value === undefined) return { files: [] };
  if (!Array.isArray(value) || value.length > SKILL_FILE_MAX_FILES) {
    return { files: [], error: `files must contain at most ${SKILL_FILE_MAX_FILES} entries` };
  }
  if (typeof body !== "string") return { files: [], error: "files require a skill body" };
  const files: SkillFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { files: [], error: "invalid skill file entry" };
    }
    const entry = item as { path?: unknown; content?: unknown };
    if (typeof entry.path !== "string" || typeof entry.content !== "string") {
      return { files: [], error: "skill file path and content must be strings" };
    }
    const path = entry.path;
    const content = entry.content;
    if (seen.has(path)) return { files: [], error: `duplicate skill file: ${path}` };
    if (!parseSkillResourcePath(path)) {
      return { files: [], error: `unsafe or unsupported skill file path: ${path}` };
    }
    if (!body.includes(path)) {
      return { files: [], error: `skill file must be referenced from body: ${path}` };
    }
    if (content.includes("\u0000")) {
      return { files: [], error: `skill file contains NUL: ${path}` };
    }
    const bytes = Buffer.byteLength(content);
    if (bytes > SKILL_FILE_MAX_BYTES) {
      return { files: [], error: `skill file exceeds ${SKILL_FILE_MAX_BYTES} bytes: ${path}` };
    }
    if (path.startsWith("scripts/") && !content.trim()) {
      return { files: [], error: `script must not be empty: ${path}` };
    }
    if (
      SECRET_PATTERNS.some((pattern) => pattern.test(content)) ||
      INJECTION_PATTERN.test(content)
    ) {
      return { files: [], error: `skill file contains unsafe text: ${path}` };
    }
    total += bytes;
    if (total > SKILL_FILES_TOTAL_MAX_BYTES) {
      return { files: [], error: `skill files exceed ${SKILL_FILES_TOTAL_MAX_BYTES} bytes` };
    }
    seen.add(path);
    files.push({ path, content });
  }
  return { files };
}

/** Reject symlinks in every existing component of `target`. */
export async function assertNoSymlinkPath(root: string, target: string): Promise<void> {
  const rootPath = resolve(root);
  const targetPath = resolve(target);
  assertProjectLocal(rootPath, targetPath);
  const rel = relative(rootPath, targetPath);
  if (isOutside(rel)) throw new Error(`path escapes project root: ${target}`);
  if (!rel) return;
  let current = rootPath;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`symbolic link is not allowed: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
  }
}
