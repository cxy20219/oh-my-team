export interface LiveTool {
  sessionID: string;
  name: string;
  callID?: string;
  startedAt: number;
}

const live = new Map<string, LiveTool>();

/** Track the currently running tool for each session from host events. */
export function trackToolEvent(event: {
  type: string;
  data?: Record<string, unknown>;
}): void {
  const sessionID =
    typeof event.data?.sessionID === "string" ? event.data.sessionID : undefined;
  if (!sessionID) return;
  const callID = typeof event.data?.id === "string" ? event.data.id : undefined;
  switch (event.type) {
    case "session.tool.input.started": {
      const name = typeof event.data?.name === "string" ? event.data.name : "tool";
      live.set(sessionID, { sessionID, name, ...(callID ? { callID } : {}), startedAt: Date.now() });
      return;
    }
    case "session.tool.called": {
      const current = live.get(sessionID);
      live.set(sessionID, {
        sessionID,
        name: current?.name ?? "tool",
        ...(callID ? { callID } : current?.callID ? { callID: current.callID } : {}),
        startedAt: current?.startedAt ?? Date.now(),
      });
      return;
    }
    case "session.tool.success":
    case "session.tool.failed": {
      const current = live.get(sessionID);
      if (!current || !callID || current.callID === callID) live.delete(sessionID);
      return;
    }
    case "session.execution.started":
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted":
    case "session.idle":
      live.delete(sessionID);
      return;
    default:
      return;
  }
}

export function liveTool(sessionID: string | undefined): LiveTool | undefined {
  return sessionID ? live.get(sessionID) : undefined;
}

export function clearLiveTools(): void {
  live.clear();
}

export function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}
