import { appendFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensurePrivateDir, nowIso } from "@oh-my-team/core";

export interface LearningUsageEvent {
  version: 1;
  at: string;
  role: string;
  kind: "skill";
  id: string;
  event: "read" | "promote" | "success" | "failure";
  sessionID?: string;
}

export function usagePath(root: string, role: string): string {
  return join(root, ".oh-my-team", "agents", role, "learning", "usage.jsonl");
}

export async function appendUsage(
  root: string,
  role: string,
  event: Omit<LearningUsageEvent, "version" | "at" | "role">,
): Promise<void> {
  const path = usagePath(root, role);
  await ensurePrivateDir(dirname(path));
  const line: LearningUsageEvent = {
    version: 1,
    at: nowIso(),
    role,
    ...event,
  };
  await appendFile(path, `${JSON.stringify(line)}\n`, "utf8");
}

export async function readUsage(root: string, role: string): Promise<LearningUsageEvent[]> {
  let text: string;
  try {
    text = await readFile(usagePath(root, role), "utf8");
  } catch {
    return [];
  }
  const events: LearningUsageEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as LearningUsageEvent;
      if (
        value?.version === 1 &&
        typeof value.at === "string" &&
        typeof value.id === "string" &&
        typeof value.event === "string"
      ) {
        events.push({ ...value, role });
      }
    } catch {
      // Ignore a torn line; usage is advisory.
    }
  }
  return events;
}
