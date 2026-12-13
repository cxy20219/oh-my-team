import { createHash, randomBytes } from "node:crypto";

export const MEMORY_LIMITS = {
  team: 8_000,
  chief: 3_000,
  agent: 1_000,
} as const;

/** Topic entries are read on demand, so they have their own limits. */
export const TOPIC_LIMITS = {
  topics: 40,
  charsPerTopic: 16_000,
  charsTotal: 48_000,
} as const;

export const TOPIC_NAME_MAX = 64;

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
  /** When set, the entry is a topic entry and is not injected as resident memory. */
  topic?: string;
}

export interface MemoryUsage {
  used: number;
  limit: number;
  remaining: number;
}

export interface TopicUsage {
  topics: number;
  used: number;
  byTopic: Record<string, number>;
  limitTopics: number;
  limitCharsPerTopic: number;
  limitCharsTotal: number;
}

export type MemoryOp =
  | { op: "add"; text: string; source?: string; pinned?: boolean; topic?: string }
  | {
      op: "update";
      id: string;
      text?: string;
      pinned?: boolean;
      /** A name moves the entry to that topic; "" or null returns it to resident memory. */
      topic?: string | null;
    }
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

/**
 * A topic name is display text stored in the entry metadata. Semicolons and
 * brackets would break the inline metadata block, so they are rejected.
 * An empty name means resident memory.
 */
export function cleanTopicName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/\s+/g, " ").trim();
  if (!name) return undefined;
  if (/[;\[\]\r\n]/.test(name)) {
    throw new Error("topic must not contain ; [ ] or newlines");
  }
  if (Array.from(name).length > TOPIC_NAME_MAX) {
    throw new Error(`topic exceeds ${TOPIC_NAME_MAX} characters`);
  }
  return name;
}

function topicLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/\s+/g, " ").trim();
  if (!name || /[;\[\]\r\n]/.test(name)) return undefined;
  return Array.from(name).slice(0, TOPIC_NAME_MAX).join("");
}

export function residentEntries(entries: MemoryEntry[]): MemoryEntry[] {
  return entries.filter((entry) => !entry.topic);
}

export function topicEntries(entries: MemoryEntry[]): MemoryEntry[] {
  return entries.filter((entry) => Boolean(entry.topic));
}

export function topicUsage(entries: MemoryEntry[]): TopicUsage {
  const byTopic: Record<string, number> = {};
  let used = 0;
  for (const entry of topicEntries(entries)) {
    const size = bodySize(entry);
    used += size;
    byTopic[entry.topic!] = (byTopic[entry.topic!] ?? 0) + size;
  }
  return {
    topics: Object.keys(byTopic).length,
    used,
    byTopic,
    limitTopics: TOPIC_LIMITS.topics,
    limitCharsPerTopic: TOPIC_LIMITS.charsPerTopic,
    limitCharsTotal: TOPIC_LIMITS.charsTotal,
  };
}

export function assertTopicLimits(entries: MemoryEntry[]): void {
  const usage = topicUsage(entries);
  if (usage.topics > usage.limitTopics) {
    throw new Error(
      `memory topics exceed ${usage.limitTopics} topics (got ${usage.topics})`,
    );
  }
  const largest = Object.entries(usage.byTopic).sort((a, b) => b[1] - a[1])[0];
  if (largest && largest[1] > usage.limitCharsPerTopic) {
    throw new Error(
      `topic "${largest[0]}" exceeds ${usage.limitCharsPerTopic} characters (got ${largest[1]})`,
    );
  }
  if (usage.used > usage.limitCharsTotal) {
    throw new Error(
      `memory topics exceed ${usage.limitCharsTotal} characters (used ${usage.used})`,
    );
  }
}

export function entryBody(entry: MemoryEntry): string {
  return cleanEntryText(entry.text);
}

export function bodySize(entry: MemoryEntry): number {
  return Array.from(entryBody(entry)).length;
}

export function memoryUsage(entries: MemoryEntry[], limit: number): MemoryUsage {
  const used = residentEntries(entries).reduce(
    (total, entry) => total + bodySize(entry),
    0,
  );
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
  const topic = topicLabel(entry.topic);
  const meta = [
    `id: ${entry.id}`,
    `source: ${entry.source || "unknown"}`,
    `added: ${entry.added}`,
    `pinned: ${entry.pinned ? "true" : "false"}`,
    ...(topic ? [`topic: ${topic}`] : []),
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
    const topic = topicLabel(meta.topic);
    entries.push({
      id,
      text: body,
      source: meta.source || "unknown",
      added: meta.added || new Date().toISOString(),
      pinned: meta.pinned === "true",
      ...(meta.until ? { until: meta.until } : {}),
      ...(topic ? { topic } : {}),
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

function renderMemoryText(
  scope: MemoryScope,
  entries: MemoryEntry[],
  options: RenderOptions,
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

/** The on-disk file keeps both resident and topic entries. */
export function renderMemoryFile(
  scope: MemoryScope,
  entries: MemoryEntry[],
  options: RenderOptions = {},
): string {
  return renderMemoryText(scope, entries, options);
}

/** Injected memory contains resident entries only; topics are read on demand. */
export function renderMemory(
  scope: MemoryScope,
  entries: MemoryEntry[],
  options: RenderOptions = {},
): string {
  return renderMemoryText(scope, residentEntries(entries), options);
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
      const topic = op.topic === undefined ? undefined : cleanTopicName(op.topic);
      next.push({
        id: newEntryId(next),
        text: body,
        source: op.source || options.source,
        added,
        pinned: op.pinned === true,
        ...(topic ? { topic } : {}),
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
    if (op.topic !== undefined) {
      const topic = op.topic === null ? undefined : cleanTopicName(op.topic);
      if (topic !== entry.topic) {
        if (topic) entry.topic = topic;
        else delete entry.topic;
        changed = true;
      }
    }
  }
  return { entries: next, changed };
}

function normalizedResidentText(entry: MemoryEntry): string {
  return cleanEntryText(entry.text).toLowerCase();
}

function earlierNumber(name: string): number {
  if (name === "earlier") return 1;
  return Number(name.slice("earlier-".length));
}

function earlierTopic(
  size: number,
  byTopic: Record<string, number>,
  topics: number,
  used: number,
): string | undefined {
  if (used + size > TOPIC_LIMITS.charsTotal) return undefined;
  const existing = Object.keys(byTopic)
    .filter((name) => name === "earlier" || /^earlier-\d+$/.test(name))
    .sort((a, b) => earlierNumber(a) - earlierNumber(b));
  for (const name of existing) {
    if ((byTopic[name] ?? 0) + size <= TOPIC_LIMITS.charsPerTopic) return name;
  }
  if (topics >= TOPIC_LIMITS.topics) return undefined;
  for (let index = 1; index <= TOPIC_LIMITS.topics + 1; index += 1) {
    const name = index === 1 ? "earlier" : `earlier-${index}`;
    if (byTopic[name] === undefined) return name;
  }
  return undefined;
}

export function planOverflow(
  entries: MemoryEntry[],
  limit: number,
): {
  kept: MemoryEntry[];
  removed: MemoryEntry[];
  moved: MemoryEntry[];
  deduped: number;
  usage: MemoryUsage;
} {
  // Exact duplicates are noise, not capacity pressure: resident entries are
  // compared by normalized text, keeping pinned (then oldest) over the rest.
  const groups = new Map<string, MemoryEntry[]>();
  for (const entry of residentEntries(entries)) {
    const key = normalizedResidentText(entry);
    const bucket = groups.get(key);
    if (bucket) bucket.push(entry);
    else groups.set(key, [entry]);
  }
  const dropped = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keep = [...group].sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        a.added.localeCompare(b.added) ||
        a.id.localeCompare(b.id),
    )[0]!;
    for (const entry of group) {
      if (entry.id !== keep.id) dropped.add(entry.id);
    }
  }
  if (dropped.size > 0) {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (dropped.has(entries[index]!.id)) entries.splice(index, 1);
    }
  }

  let latest: MemoryEntry | undefined;
  for (const entry of residentEntries(entries)) {
    if (!latest || entry.added >= latest.added) latest = entry;
  }

  let usage = memoryUsage(entries, limit);
  const moved: MemoryEntry[] = [];
  const removed: MemoryEntry[] = [];
  if (usage.used <= limit) {
    return { kept: entries, removed, moved, deduped: dropped.size, usage };
  }

  const topics = topicUsage(entries);
  const byTopic = { ...topics.byTopic };
  let topicCount = topics.topics;
  let topicUsed = topics.used;
  const candidates = residentEntries(entries)
    .filter((entry) => !entry.pinned && entry.id !== latest?.id)
    .sort(
      (a, b) =>
        a.added.localeCompare(b.added) || a.id.localeCompare(b.id),
    );

  for (const entry of candidates) {
    if (usage.used <= limit) break;
    const index = entries.findIndex((item) => item.id === entry.id);
    if (index === -1) continue;
    const size = bodySize(entry);
    const topic = earlierTopic(size, byTopic, topicCount, topicUsed);
    if (!topic) {
      entries.splice(index, 1);
      removed.push(entry);
      usage = memoryUsage(entries, limit);
      continue;
    }
    const existed = byTopic[topic] !== undefined;
    entry.topic = topic;
    byTopic[topic] = (byTopic[topic] ?? 0) + size;
    if (!existed) topicCount += 1;
    topicUsed += size;
    moved.push(entry);
    usage = memoryUsage(entries, limit);
  }

  return {
    kept: entries,
    removed,
    moved,
    deduped: dropped.size,
    usage: memoryUsage(entries, limit),
  };
}

export function renderMemoryDelta(
  before: MemoryEntry[],
  after: MemoryEntry[],
  maxChars = 1_500,
  options: RenderOptions = {},
): string {
  const previous = new Map(residentEntries(before).map((entry) => [entry.id, entry]));
  const next = new Map(residentEntries(after).map((entry) => [entry.id, entry]));
  const lines: string[] = [];
  for (const entry of next.values()) {
    const old = previous.get(entry.id);
    if (!old) lines.push(`+ [id: ${entry.id}] ${entry.text}`);
    else if (old.text !== entry.text || old.pinned !== entry.pinned) {
      lines.push(`~ [id: ${entry.id}] ${entry.text}${entry.pinned ? " [pinned]" : ""}`);
    }
  }
  for (const entry of previous.values()) {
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
        ...(typeof op.topic === "string" ? { topic: op.topic } : {}),
      });
    } else if (op.op === "update" && typeof op.id === "string") {
      result.push({
        op: "update",
        id: op.id,
        ...(typeof op.text === "string" ? { text: op.text } : {}),
        ...(typeof op.pinned === "boolean" ? { pinned: op.pinned } : {}),
        ...(op.topic === null
          ? { topic: null }
          : typeof op.topic === "string"
            ? { topic: op.topic }
            : {}),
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
