/**
 * Work envelope rendering. Structural types keep this module independent from
 * the work store; the caller passes the active Work plus the sender label.
 */
export interface WorkAttachmentLike {
  name: string;
  path: string;
  purpose?: string;
}

export interface WorkLike {
  id: string;
  ref?: string;
  fromRole?: string;
  goal: string;
  background: string;
  acceptance: string;
  boundaries?: string;
  attachments?: WorkAttachmentLike[];
}

function nonEmpty(value: string | undefined, fallback: string): string {
  const text = value?.trim();
  return text ? text : fallback;
}

/**
 * Render the only user-message context a worker gets for one Work. Historical
 * chats and attachments from earlier tasks are intentionally not accepted.
 */
export function renderWorkEnvelope(work: WorkLike, fromLabel: string): string {
  const ref = work.ref?.trim() || work.id;
  const from = nonEmpty(fromLabel, work.fromRole?.trim() || "caller");
  const attachments = work.attachments ?? [];
  const lines = [
    `[Work #${ref} from ${from} · 本次任务]`,
    `Goal: ${nonEmpty(work.goal, "(missing; use work_ask)")}`,
    `Background / 已确认结论: ${nonEmpty(work.background, "(none; use work_ask if needed)")}`,
    "Attachments:",
  ];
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
    `Acceptance: ${nonEmpty(work.acceptance, "(missing; use work_ask)")}`,
    `Boundaries: ${nonEmpty(work.boundaries, "(none)")}`,
    "完成后用最终回答关闭本次工作；缺信息用 work_ask。",
    "---",
    nonEmpty(work.goal, "(missing; use work_ask)"),
  );
  return `${lines.join("\n")}\n`;
}
