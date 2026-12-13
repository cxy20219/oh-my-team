import { escapeBoundaryText } from "@oh-my-team/core";
import type { WorkAttachmentLike } from "./work-envelope.js";

export type WorkStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "review"
  | "done"
  | "failed"
  | "cancelled";

export interface WorkNoteLike {
  fromRole: string;
  text: string;
  at?: string;
}

export interface WorkBoardItem {
  id: string;
  ref?: string;
  toRole: string;
  status: WorkStatus;
  goal: string;
  attachments?: WorkAttachmentLike[];
  createdAt?: string;
  updatedAt?: string;
  endedAt?: string;
}

export interface WorkDetailLike extends WorkBoardItem {
  fromRole?: string;
  background: string;
  acceptance: string;
  boundaries?: string;
  parentId?: string;
  result?: string;
  question?: string;
  answer?: string;
  notes?: WorkNoteLike[];
}

export interface WorkBoardSession {
  role: string;
  title?: string;
  status?: string;
}

/** Work fields are untrusted model data; wrap them before injection. */
export function renderWorkData(text: string): string {
  return `<oh-my-team-work trust="data">\n${escapeBoundaryText(text)}\n</oh-my-team-work>`;
}

function clip(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit).join("")}…`;
}

function firstLine(value: string, limit = 80): string {
  const line = (value.split(/\r?\n/, 1)[0] ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(line);
  return chars.length <= limit ? line : `${chars.slice(0, limit).join("")}…`;
}

function cell(value: string): string {
  return value.replaceAll("|", "\\|");
}

function refNumber(work: WorkBoardItem): number {
  const match = /^W?(\d+)/i.exec(work.ref ?? work.id);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function timestamp(work: WorkBoardItem): number {
  const value = work.endedAt ?? work.updatedAt ?? work.createdAt;
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

const ACTIVE_STATUSES = new Set<WorkStatus>([
  "queued",
  "running",
  "waiting_input",
  "review",
]);
const TERMINAL_STATUSES = new Set<WorkStatus>(["done", "failed", "cancelled"]);

/**
 * Compact work board for team_status/work_status. Active works are kept in
 * session order (or ref order without sessions); terminal rows are capped so
 * cancelled/failed history cannot grow the board forever.
 */
export function renderWorkBoard(
  works: ReadonlyArray<WorkBoardItem>,
  sessions: ReadonlyArray<WorkBoardSession> = [],
): string {
  const order = new Map(sessions.map((session, index) => [session.role, index]));
  const active = works
    .filter((work) => ACTIVE_STATUSES.has(work.status))
    .sort((a, b) => {
      const left = order.get(a.toRole) ?? Number.MAX_SAFE_INTEGER;
      const right = order.get(b.toRole) ?? Number.MAX_SAFE_INTEGER;
      return left - right || refNumber(a) - refNumber(b);
    });
  const recentTerminal = works
    .filter((work) => TERMINAL_STATUSES.has(work.status))
    .sort((a, b) => timestamp(b) - timestamp(a))
    .slice(0, 3);

  const selected = [...active, ...recentTerminal];
  if (selected.length === 0) {
    return renderWorkData("# Work Board\n\n(no active works)");
  }
  const lines = [
    "# Work Board",
    "",
    "| ref | role | status | goal | attachments |",
    "|---|---|---|---|---|",
  ];
  for (const work of selected) {
    lines.push(
      `| ${cell(work.ref ?? work.id)} | ${cell(work.toRole)} | ${work.status} | ${cell(
        firstLine(work.goal),
      )} | ${work.attachments?.length ?? 0} |`,
    );
  }
  return renderWorkData(lines.join("\n"));
}

/** Full single-work view used by work_status for one Work. */
export function renderWorkDetail(work: WorkDetailLike): string {
  const ref = work.ref?.trim() || work.id;
  const lines = [
    `# Work #${ref}`,
    "",
    `- role: ${work.toRole}`,
    `- from: ${work.fromRole?.trim() || "-"}`,
    `- status: ${work.status}`,
  ];
  if (work.parentId) lines.push(`- parent: ${work.parentId}`);
  if (work.createdAt) lines.push(`- created: ${work.createdAt}`);
  if (work.updatedAt) lines.push(`- updated: ${work.updatedAt}`);
  if (work.endedAt) lines.push(`- ended: ${work.endedAt}`);
  lines.push(
    "",
    `Goal: ${work.goal.trim() || "(none)"}`,
    `Background / 已确认结论: ${work.background.trim() || "(none)"}`,
    "",
    "Attachments:",
  );
  const attachments = work.attachments ?? [];
  if (attachments.length === 0) {
    lines.push("- (none)");
  } else {
    for (const attachment of attachments) {
      const purpose = attachment.purpose?.trim();
      lines.push(
        `- ${attachment.name} → ${attachment.path}${purpose ? ` (${purpose})` : ""}`,
      );
    }
  }
  lines.push(
    "",
    `Acceptance: ${work.acceptance.trim() || "(none)"}`,
    `Boundaries: ${work.boundaries?.trim() || "(none)"}`,
    "",
    `Result: ${clip(work.result?.trim() || "(none)", 8_000)}`,
    `Question: ${clip(work.question?.trim() || "(none)", 4_000)}`,
    `Answer: ${clip(work.answer?.trim() || "(none)", 4_000)}`,
  );
  const notes = (work.notes ?? []).slice(-20);
  if (notes.length > 0) {
    lines.push("", "Notes:");
    for (const note of notes) {
      lines.push(
        `- [${note.at ?? "-"}] ${note.fromRole}: ${clip(note.text, 500)}`,
      );
    }
  }
  lines.push("");
  return renderWorkData(lines.join("\n"));
}
