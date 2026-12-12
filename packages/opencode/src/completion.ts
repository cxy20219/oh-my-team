export interface CompletionPart {
  type?: string;
  state?: { status?: string };
}

export interface CompletionMessage {
  type?: string;
  finish?: string;
  content?: CompletionPart[];
}

/**
 * A worker's last assistant message is a terminal answer when it finished with
 * `stop` and no tool part is still running. Used only as a fallback when the
 * host does not emit session.idle/execution.succeeded for a finished worker.
 */
export function lastAssistantFinal(messages: CompletionMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.type === "user") return false;
    if (message?.type !== "assistant") continue;
    if (message.finish !== "stop") return false;
    const tools = (message.content ?? []).filter((part) => part.type === "tool");
    return tools.every(
      (part) => part.state?.status !== "running" && part.state?.status !== "pending",
    );
  }
  return false;
}

/** Debounce before treating a finished message as a completed worker turn. */
export function completionDelayMs(): number {
  const raw = process.env.OH_MY_TEAM_COMPLETION_DELAY_MS;
  if (raw === undefined) return 5_000;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 5_000;
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function cancelCompletion(sessionID: string): void {
  const timer = timers.get(sessionID);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(sessionID);
  }
}

export function clearCompletionTimers(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
}

/** Test hook: drop pending completion checks between tests. */
export function clearCompletionTimersForTests(): void {
  clearCompletionTimers();
}

export function scheduleCompletion(
  sessionID: string,
  check: () => void,
  delayMs = completionDelayMs(),
): void {
  cancelCompletion(sessionID);
  const timer = setTimeout(() => {
    timers.delete(sessionID);
    check();
  }, delayMs) as ReturnType<typeof setTimeout> & { unref?: () => void };
  timer.unref?.();
  timers.set(sessionID, timer);
}
