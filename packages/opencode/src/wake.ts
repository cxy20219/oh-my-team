import type { TeamSession } from "@oh-my-team/core";
import { log } from "./logger.js";

/** Completion events inside this window are merged into one Chief prompt. */
export const WAKE_WINDOW_MS = 15_000;

/** Keep the notification short; the full state is already injected. */
export const WAKE_BLOCKER_MAX = 240;

export interface WakeEntry {
  sessionID: string;
  role: string;
  status: "review" | "blocked";
  blocker: string;
}

export type WakeSend = (input: {
  managerSessionID: string;
  text: string;
}) => Promise<void>;

export interface WakeNotifierOptions {
  root: string;
  send: WakeSend;
  /** Test hook: shorten the aggregation window. */
  windowMs?: number;
}

/** `wakeOnDone` defaults on; only an explicit "false"/"0" disables it. */
export function wakeOnDoneEnabled(options: Record<string, unknown>): boolean {
  const value = options["wakeOnDone"];
  if (value === false) return false;
  if (value === undefined || value === null) return true;
  const text = String(value).trim().toLowerCase();
  return text !== "false" && text !== "0";
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clip(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit).join("")}…`;
}

/**
 * Build the short prompt sent to the Chief. It lists only the sessions that
 * just finished or blocked; the full state table is injected separately.
 */
export function wakeText(entries: WakeEntry[]): string {
  const lines = [...entries]
    .sort((a, b) => a.role.localeCompare(b.role))
    .map((entry) => {
      const blocker = oneLine(entry.blocker);
      return `- ${entry.role}: ${entry.status}${blocker ? ` (${clip(blocker, WAKE_BLOCKER_MAX)})` : ""}`;
    });
  return [
    "[oh-my-team] Worker update:",
    ...lines,
    "Use team_status or team_collect to inspect and verify; do not wait for more workers.",
  ].join("\n");
}

/**
 * Aggregate review/blocked transitions and wake the Chief once per window.
 *
 * Dedupe before sending is owned by the state mutator (`notifiedStatus`); this
 * class only merges the decisions it is given. A send failure is logged and
 * dropped: state writes have already completed and must not be rolled back.
 */
export class WakeNotifier {
  private readonly root: string;
  private readonly send: WakeSend;
  private readonly windowMs: number;
  private readonly pending = new Map<string, WakeEntry>();
  private managerSessionID: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(options: WakeNotifierOptions) {
    this.root = options.root;
    this.send = options.send;
    this.windowMs = Math.max(0, options.windowMs ?? WAKE_WINDOW_MS);
  }

  record(sessions: TeamSession[], managerSessionID: string | undefined): void {
    if (this.disposed || !managerSessionID) return;
    let added = false;
    for (const session of sessions) {
      if (!session.sessionID) continue;
      // Never wake the manager about itself, even if legacy state contains it.
      if (session.sessionID === managerSessionID) continue;
      if (session.status !== "review" && session.status !== "blocked") continue;
      this.pending.set(session.sessionID, {
        sessionID: session.sessionID,
        role: session.role,
        status: session.status,
        blocker: session.blocker ?? "",
      });
      added = true;
    }
    if (!added) return;
    this.managerSessionID = managerSessionID;
    this.schedule();
  }

  /** Send the pending batch now; the timer normally calls this. */
  async flush(): Promise<void> {
    const entries = [...this.pending.values()];
    const manager = this.managerSessionID;
    this.pending.clear();
    if (this.disposed || entries.length === 0 || !manager) return;
    try {
      await this.send({ managerSessionID: manager, text: wakeText(entries) });
    } catch (error) {
      log(
        this.root,
        "ERROR",
        "wake notification failed",
        { managerSessionID: manager, roles: entries.map((entry) => entry.role) },
        error,
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    if (this.timer !== undefined) return;
    const timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.windowMs) as ReturnType<typeof setTimeout> & { unref?: () => void };
    // A pending wake must never keep the host process alive.
    timer.unref?.();
    this.timer = timer;
  }
}
