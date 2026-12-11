import { createHash, randomBytes } from "node:crypto";

export const MEMORY_LIMITS = {
  team: 8_000,
  chief: 3_000,
  agent: 1_000,
} as const;

export const MEMORY_ENTRY_LIMIT = 2_000;

/** Maximum size of a rendered skill catalog injected into a prompt. */
export const SKILL_CATALOG_LIMIT = 12_000;

/**
 * Escape characters that could close an injected data boundary. The rendered
 * memory/skill blocks are plain prompt text, so entities are sufficient and do
 * not change the underlying stored files.
 */
export function escapeBoundaryText(text: string): string {
  return text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export type MemoryScopeKind = "team" | "agent";

export interface MemoryScope {
  kind: MemoryScopeKind;
  role?: string;
}

export interface MemoryEntry {
  id: string;
  text: string;
  source: string;
  added: string;
  pinned: boolean;
  until?: string;
}

export interface MemoryUsage {
  used: number;
  limit: number;
  remaining: number;
}

export type MemoryOp =
  | { op: "add"; text: string; source?: string; pinned?: boolean }
  | { op: "update"; id: string; text?: string; pinned?: boolean }
  | { op: "remove"; id: string };

export interface ApplyResult {
  entries: MemoryEntry[];
  changed: boolean;
}

const META = /^(.*?)\s*\[([^\[\]]*)\]\s*$/s;

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseMeta(meta: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of meta.split(";")) {
    const index = part.indexOf(":");
    if (index === -1) continue;
    const key = part.slice(0, index).trim().toLowerCase();
    const value = part.slice(index + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}

export function cleanEntryText(text: string): string {
  return text
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\s*-\s*/, "")
    .trim();
}

export function entryBody(entry: MemoryEntry): string {
  return cleanEntryText(entry.text);
}

export function bodySize(entry: MemoryEntry): number {
  return Array.from(entryBody(entry)).length;
}

export function memoryUsage(entries: MemoryEntry[], limit: number): MemoryUsage {
  const used = entries.reduce((total, entry) => total + bodySize(entry), 0);
  return { used, limit, remaining: Math.max(0, limit - used) };
}

export function newEntryId(entries: MemoryEntry[]): string {
  const used = new Set(entries.map((entry) => entry.id));
  for (;;) {
    const id = randomBytes(3).toString("hex");
    if (!used.has(id)) return id;
  }
}

export function formatEntry(entry: MemoryEntry): string {
  const meta = [
    `id: ${entry.id}`,
    `source: ${entry.source || "unknown"}`,
    `added: ${entry.added}`,
    `pinned: ${entry.pinned ? "true" : "false"}`,
    ...(entry.until ? [`until: ${entry.until}`] : []),
  ].join("; ");
  return `- ${cleanEntryText(entry.text)} [${meta}]`;
}

function hashId(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 6);
}

export function hasConflictMarkers(text: string): boolean {
  return /^(?:<<<<<<<|=======|>>>>>>>)(?:\s|$)/m.test(text);
}

export function parseMemory(text: string): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("- ")) continue;
    const match = META.exec(line);
    const body = cleanEntryText(match ? (match[1] ?? "") : line.slice(2));
    if (!body) continue;
    const meta = match ? parseMeta(match[2] ?? "") : {};
    const id = meta.id?.trim() || hashId(body);
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      text: body,
      source: meta.source || "unknown",
      added: meta.added || new Date().toISOString(),
      pinned: meta.pinned === "true",
      ...(meta.until ? { until: meta.until } : {}),
    });
  }
  return entries;
}

export interface RenderOptions {
  /**
   * Escape boundary-closing `<`/`>` characters. Enabled for prompt injection;
   * pass false when rendering the canonical on-disk memory file.
   */
  escape?: boolean;
}

export function renderMemory(
  scope: MemoryScope,
  entries: MemoryEntry[],
  options: RenderOptions = {},
): string {
  const title =
    scope.kind === "team"
      ? "# Team Memory"
      : `# Agent Memory: ${scope.role ?? "agent"}`;
  const text = `${title}\n\n${entries.map(formatEntry).join("\n")}${
    entries.length > 0 ? "\n" : ""
  }`;
  return options.escape === false ? text : escapeBoundaryText(text);
}

function assertEntrySize(body: string): void {
  const size = Array.from(body).length;
  if (size > MEMORY_ENTRY_LIMIT) {
    throw new Error(
      `memory entry exceeds ${MEMORY_ENTRY_LIMIT} characters (got ${size})`,
    );
  }
}

export function applyMemoryOps(
  entries: MemoryEntry[],
  ops: MemoryOp[],
  options: { source: string; added?: string } = { source: "unknown" },
): ApplyResult {
  const next = entries.map((entry) => ({ ...entry }));
  let changed = false;
  const added = options.added ?? new Date().toISOString();
  for (const op of ops) {
    if (op.op === "add") {
      const body = cleanEntryText(op.text);
      if (!body) continue;
      assertEntrySize(body);
      next.push({
        id: newEntryId(next),
        text: body,
        source: op.source || options.source,
        added,
        pinned: op.pinned === true,
      });
      changed = true;
      continue;
    }
    const index = next.findIndex((entry) => entry.id === op.id);
    if (index === -1) continue;
    if (op.op === "remove") {
      next.splice(index, 1);
      changed = true;
      continue;
    }
    const entry = next[index]!;
    if (op.text !== undefined) {
      const body = cleanEntryText(op.text);
      if (body) assertEntrySize(body);
      if (body && body !== entry.text) {
        entry.text = body;
        changed = true;
      }
    }
    if (op.pinned !== undefined && op.pinned !== entry.pinned) {
      entry.pinned = op.pinned;
      changed = true;
    }
  }
  return { entries: next, changed };
}

export function planOverflow(
  entries: MemoryEntry[],
  limit: number,
): { kept: MemoryEntry[]; removed: MemoryEntry[]; usage: MemoryUsage } {
  const ordered = [...entries].sort((a, b) => a.added.localeCompare(b.added));
  const removed: MemoryEntry[] = [];
  let used = entries.reduce((total, entry) => total + bodySize(entry), 0);
  for (const entry of ordered) {
    if (used <= limit) break;
    if (entry.pinned) continue;
    const index = entries.findIndex((item) => item.id === entry.id);
    if (index === -1) continue;
    entries.splice(index, 1);
    removed.push(entry);
    used -= bodySize(entry);
  }
  return {
    kept: entries,
    removed,
    usage: memoryUsage(entries, limit),
  };
}

export function renderMemoryDelta(
  before: MemoryEntry[],
  after: MemoryEntry[],
  maxChars = 1_500,
  options: RenderOptions = {},
): string {
  const previous = new Map(before.map((entry) => [entry.id, entry]));
  const next = new Map(after.map((entry) => [entry.id, entry]));
  const lines: string[] = [];
  for (const entry of after) {
    const old = previous.get(entry.id);
    if (!old) lines.push(`+ [id: ${entry.id}] ${entry.text}`);
    else if (old.text !== entry.text || old.pinned !== entry.pinned) {
      lines.push(`~ [id: ${entry.id}] ${entry.text}${entry.pinned ? " [pinned]" : ""}`);
    }
  }
  for (const entry of before) {
    if (!next.has(entry.id)) lines.push(`- [id: ${entry.id}] ${entry.text}`);
  }
  let result = "";
  for (const line of lines) {
    if (Array.from(result).length + Array.from(line).length + 1 > maxChars) {
      const text = `${result}${result ? "\n" : ""}... (${lines.length - result.split("\n").length + 1} more changes; use memory_status)`;
      return options.escape === false ? text : escapeBoundaryText(text);
    }
    result += `${result ? "\n" : ""}${line}`;
  }
  return options.escape === false ? result : escapeBoundaryText(result);
}

export function renderSkillCatalog(
  role: string,
  skills: Array<{ id: string; title?: string; description?: string; path: string }>,
): string {
  if (skills.length === 0) return "";
  const safe = (value: string): string => escapeBoundaryText(value);
  const header = `<oh-my-team-skills role="${safe(role).replace(/"/g, "&quot;")}">`;
  const footer = "</oh-my-team-skills>";
  const lines: string[] = [];
  let used = Array.from(header).length + Array.from(footer).length + 2;
  let truncated = false;
  for (const skill of skills) {
    const line = `- ${safe(skill.id)}: ${safe(skill.title ?? skill.id)}${
      skill.description ? ` — ${safe(skill.description)}` : ""
    } (${safe(skill.path)})`;
    const size = Array.from(line).length + 1;
    if (used + size > SKILL_CATALOG_LIMIT) {
      truncated = true;
      break;
    }
    lines.push(line);
    used += size;
  }
  if (truncated) lines.push("…[truncated]");
  return [header, ...lines, footer].join("\n");
}

export function parseOps(value: unknown): MemoryOp[] {
  if (!value || typeof value !== "object") return [];
  const ops = (value as { ops?: unknown }).ops;
  if (!Array.isArray(ops)) return [];
  const result: MemoryOp[] = [];
  for (const item of ops) {
    if (!item || typeof item !== "object") continue;
    const op = item as Record<string, unknown>;
    if (op.op === "add" && typeof op.text === "string") {
      result.push({
        op: "add",
        text: op.text,
        ...(typeof op.source === "string" ? { source: op.source } : {}),
        ...(typeof op.pinned === "boolean" ? { pinned: op.pinned } : {}),
      });
    } else if (op.op === "update" && typeof op.id === "string") {
      result.push({
        op: "update",
        id: op.id,
        ...(typeof op.text === "string" ? { text: op.text } : {}),
        ...(typeof op.pinned === "boolean" ? { pinned: op.pinned } : {}),
      });
    } else if (op.op === "remove" && typeof op.id === "string") {
      result.push({ op: "remove", id: op.id });
    }
  }
  return result;
}

export function memoryLimit(scope: MemoryScope): number {
  if (scope.kind === "team") return MEMORY_LIMITS.team;
  if (scope.role === "chief") return MEMORY_LIMITS.chief;
  return MEMORY_LIMITS.agent;
}
