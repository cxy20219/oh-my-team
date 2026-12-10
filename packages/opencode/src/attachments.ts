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

/**
 * Read the caller's most recent user message that has attachments. This is how
 * a Chief forwards screenshots and documents to a worker without copying them
 * into the prompt text.
 */
export async function callerAttachments(
  ctx: Ctx,
  callerSessionID: string | undefined,
  projectRoot: string,
  maxMessages = 5,
): Promise<Attachment[]> {
  if (!callerSessionID) return [];
  const messages = await ctx.session.context({ sessionID: callerSessionID });
  const users = messages
    .filter((message) => message.type === "user")
    .slice(-maxMessages)
    .reverse();
  for (const message of users) {
    const files: Attachment[] = [];
    for (const file of message.files ?? []) {
      const attachment =
        file.source.type === "uri"
          ? { uri: file.source.uri, ...(file.name ? { name: file.name } : {}) }
          : { uri: `data:${file.mime};base64,${file.data}`, ...(file.name ? { name: file.name } : {}) };
      if (allowed(projectRoot, attachment.uri)) files.push(attachment);
    }
    if (files.length > 0) return dedupe(files);
  }
  return [];
}
