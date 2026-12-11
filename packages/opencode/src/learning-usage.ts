import { appendFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensurePrivateDir, nowIso } from "@oh-my-team/core";
import { listSkills } from "./memory-store.js";

export interface LearningUsageEvent {
  version: 1;
  at: string;
  role: string;
  kind: "skill";
  id: string;
  event: "read" | "promote" | "success" | "failure" | "helpful" | "harmful";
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

/**
 * Record a task/verification/feedback outcome for active skills.
 * With a sessionID, only skills already read in that session are updated;
 * otherwise every active skill of the role receives the event.
 */
export async function recordSkillOutcome(
  root: string,
  role: string,
  event: "success" | "failure" | "helpful" | "harmful",
  options: { skillID?: string; sessionID?: string; onlyRead?: boolean } = {},
): Promise<string[]> {
  let skills = await listSkills(root, role);
  if (options.skillID) skills = skills.filter((skill) => skill.id === options.skillID);
  else if (options.sessionID) {
    const used = new Set(
      (await readUsage(root, role))
        .filter((item) => item.event === "read" && item.sessionID === options.sessionID)
        .map((item) => item.id),
    );
    if (used.size === 0 && options.onlyRead) return [];
    if (used.size > 0) skills = skills.filter((skill) => used.has(skill.id));
  } else if (options.onlyRead) {
    return [];
  }
  for (const skill of skills) {
    await appendUsage(root, role, {
      kind: "skill",
      id: skill.id,
      event,
      ...(options.sessionID ? { sessionID: options.sessionID } : {}),
    });
  }
  return skills.map((skill) => skill.id);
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
