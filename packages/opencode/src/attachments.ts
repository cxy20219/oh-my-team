import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertProjectLocal } from "@oh-my-team/core";
import type { Ctx } from "./state-sync.js";

export interface Attachment {
  uri: string;
  name?: string;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

function allowed(root: string, uri: string): boolean {
  if (!uri.startsWith("file://")) return true;
  try {
    assertProjectLocal(canonical(root), canonical(fileURLToPath(uri)));
    return true;
  } catch {
    return false;
  }
}

function dedupe(items: Attachment[]): Attachment[] {
  const seen = new Set<string>();
  const result: Attachment[] = [];
  for (const item of items) {
    if (!item.uri || seen.has(item.uri)) continue;
    seen.add(item.uri);
    result.push(item);
  }
  return result;
}

function messageFiles(message: unknown, projectRoot: string): Attachment[] {
  if (!message || typeof message !== "object") return [];
  const files = (message as { files?: unknown }).files;
  if (!Array.isArray(files)) return [];
  const result: Attachment[] = [];
  for (const file of files) {
    if (!file || typeof file !== "object") continue;
    const value = file as {
      data?: unknown;
      mime?: unknown;
      name?: unknown;
      source?: { type?: unknown; uri?: unknown };
    };
    if (!value.source || typeof value.source !== "object") continue;
    const attachment =
      value.source.type === "uri" && typeof value.source.uri === "string"
        ? {
            uri: value.source.uri,
            ...(typeof value.name === "string" ? { name: value.name } : {}),
          }
        : value.source.type === "inline" && typeof value.data === "string"
          ? {
              uri: `data:${typeof value.mime === "string" ? value.mime : "application/octet-stream"};base64,${value.data}`,
              ...(typeof value.name === "string" ? { name: value.name } : {}),
            }
          : undefined;
    if (attachment && allowed(projectRoot, attachment.uri)) result.push(attachment);
  }
  return dedupe(result);
}

/**
 * Read the caller's most recent user message that has attachments. This is how
 * a Chief forwards screenshots and documents to a worker without copying them
 * into the prompt text. The user's text is deliberately not copied: the Chief
 * writes a short background, conclusion and task in the tool text instead.
 */
export async function callerAttachments(
  ctx: Ctx,
  callerSessionID: string | undefined,
  projectRoot: string,
  maxMessages = 5,
  options: { latestOnly?: boolean } = {},
): Promise<Attachment[]> {
  if (!callerSessionID) return [];
  const messages = await ctx.session.context({ sessionID: callerSessionID });
  const users = messages
    .filter((message) => message.type === "user")
    .slice(-maxMessages)
    .reverse();
  const candidates = options.latestOnly ? users.slice(0, 1) : users;
  for (const message of candidates) {
    const files = messageFiles(message, projectRoot);
    if (files.length > 0) return files;
  }
  return [];
}

/**
 * Resolve explicitly named attachments from recent user messages. Auto-forward
 * only looks at the current message; a Chief that needs an older file must name
 * it deliberately, which avoids silently reusing a previous round's attachment.
 */
export async function attachmentsByName(
  ctx: Ctx,
  callerSessionID: string | undefined,
  projectRoot: string,
  names: readonly string[],
  maxMessages = 5,
): Promise<Attachment[]> {
  if (!callerSessionID) return [];
  const wanted = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  if (wanted.length === 0) return [];
  const messages = await ctx.session.context({ sessionID: callerSessionID });
  const users = messages
    .filter((message) => message.type === "user")
    .slice(-maxMessages)
    .reverse();
  const found = new Map<string, Attachment>();
  for (const message of users) {
    for (const attachment of messageFiles(message, projectRoot)) {
      if (attachment.name && !found.has(attachment.name)) {
        found.set(attachment.name, attachment);
      }
    }
  }
  const missing = wanted.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new Error(`attachments not found: ${missing.join(", ")}`);
  }
  return wanted.map((name) => found.get(name)!).filter(Boolean);
}

/** Human-readable file names for tool results. */
export function attachmentNames(files: readonly Attachment[]): string[] {
  return [...new Set(files.map(attachmentName))];
}

function attachmentName(attachment: Attachment): string {
  if (attachment.name?.trim()) return attachment.name.trim();
  if (attachment.uri.startsWith("file://")) {
    try {
      return basename(fileURLToPath(attachment.uri));
    } catch {
      // Fall through to the generic label.
    }
  }
  return "附件";
}

/**
 * Prefix the worker prompt with the forwarded file list. Only applied when
 * files are actually forwarded, so text-only follow-ups keep their exact
 * wording and cost. Background and conclusion stay the Chief's job.
 */
export function forwardPrompt(text: string, files: Attachment[]): string {
  if (files.length === 0) return text;
  const names = [...new Set(files.map(attachmentName))].slice(0, 8);
  return [
    "[oh-my-team] 附件转发（来自 Chief）",
    `附件：${names.join(", ")}`,
    "背景、结论和任务见下方说明。",
    "---",
    text,
  ].join("\n");
}
