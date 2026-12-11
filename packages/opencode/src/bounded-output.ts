import { git } from "./git.js";

export const TOOL_OUTPUT_MAX_CHARS = 24_000;
export const GIT_LOG_MAX_LINES = 20;
export const GIT_STAT_MAX_LINES = 100;
export const GIT_STAT_MAX_BYTES = 8_000;

export function clipText(
  text: string,
  max = TOOL_OUTPUT_MAX_CHARS,
  label = "truncated",
): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n...[${label}: ${text.length - max} chars omitted]`;
}

export function clipLines(
  text: string,
  maxLines = GIT_STAT_MAX_LINES,
  maxBytes = GIT_STAT_MAX_BYTES,
): string {
  if (!text) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineBytes = Buffer.byteLength(line) + (kept.length > 0 ? 1 : 0);
    if (kept.length >= maxLines || bytes + lineBytes > maxBytes) {
      return `${kept.join("\n")}\n...[truncated: ${lines.length - index} lines omitted]`;
    }
    kept.push(line);
    bytes += lineBytes;
  }
  return text;
}

export async function recentCommits(
  directory: string,
  range: string,
): Promise<string> {
  const text = await git(directory, [
    "log",
    "--oneline",
    "-n",
    String(GIT_LOG_MAX_LINES),
    range,
  ]);
  return clipLines(text, GIT_LOG_MAX_LINES, GIT_STAT_MAX_BYTES);
}

export async function diffstat(
  directory: string,
  range: string,
): Promise<string> {
  const text = await git(directory, [
    "diff",
    "--stat",
    "--stat-count",
    String(GIT_STAT_MAX_LINES),
    range,
  ]);
  return clipLines(text, GIT_STAT_MAX_LINES, GIT_STAT_MAX_BYTES);
}

export async function countCommits(
  directory: string,
  range: string,
): Promise<number> {
  const value = await git(directory, ["rev-list", "--count", range]);
  const count = Number.parseInt(value, 10);
  if (!Number.isFinite(count)) throw new Error(`invalid commit count: ${value}`);
  return count;
}
