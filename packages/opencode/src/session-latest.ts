const MAX_SESSIONS = 500;
const MAX_TEXT = 20_000;
const MAX_TOOLS = 50;

export interface AssistantSnapshot {
  finish?: string;
  text: string;
  tools: string[];
}

interface MessagePart {
  type?: string;
  text?: string;
  name?: string;
  state?: { status?: string };
}

interface MessageLike {
  type?: string;
  finish?: string;
  content?: MessagePart[];
}

const latest = new Map<string, AssistantSnapshot>();

function touch(sessionID: string, snapshot: AssistantSnapshot): void {
  latest.delete(sessionID);
  latest.set(sessionID, snapshot);
  if (latest.size > MAX_SESSIONS) {
    const oldest = latest.keys().next().value;
    if (oldest !== undefined) latest.delete(oldest);
  }
}

/**
 * Keep only the latest assistant text/tool summary, bounded per session.
 * This lets team_collect read results without requesting the full history when
 * the context hook has already seen the session's messages.
 */
export function recordAssistantSnapshot(
  sessionID: string,
  messages: ReadonlyArray<unknown> | undefined,
): void {
  if (!messages) return;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as MessageLike | undefined;
    if (!message || message.type !== "assistant") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n")
      .trim()
      .slice(0, MAX_TEXT);
    const tools = content
      .filter((part) => part.type === "tool")
      .map((part) => `${part.name ?? "tool"}:${part.state?.status ?? "?"}`)
      .slice(0, MAX_TOOLS);
    touch(sessionID, {
      text,
      tools,
      ...(message.finish ? { finish: message.finish } : {}),
    });
    return;
  }
}

export function readAssistantSnapshot(
  sessionID: string,
): AssistantSnapshot | undefined {
  return latest.get(sessionID);
}

export function forgetAssistantSnapshot(sessionID: string): void {
  latest.delete(sessionID);
}

export function clearAssistantSnapshots(): void {
  latest.clear();
}

/** Test/diagnostic helper for the bounded snapshot cache. */
export function assistantSnapshotCount(): number {
  return latest.size;
}
