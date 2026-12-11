import { createHash } from "node:crypto";
import {
  cleanEntryText,
  memoryLimit,
  readTeamState,
  renderMemory,
  renderMemoryDelta,
  renderSkillCatalog,
  type MemoryEntry,
  type MemoryScope,
} from "@oh-my-team/core";
import {
  enqueue,
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  listSkills,
  mutateMemory,
  readEntries,
  readEntriesWithRevision,
  readTidyState,
  readSnapshot,
  recoverPending,
  writeReviewed,
  writeSnapshot,
  type MemorySnapshot,
} from "./memory-store.js";
import { runMaintenance } from "./memory-maintenance.js";
import { containsSecretText } from "./learning-extract.js";
import { runDailyLearning } from "./learning-tools.js";
import { maybeRunWeeklyCurator } from "./learning-curate.js";
import { ensureRoleSessions } from "./cross-device.js";
import { recordAssistantSnapshot } from "./session-latest.js";
import { resolveTeamRole, type TeamRole } from "./team-role.js";
import type { Ctx } from "./state-sync.js";
import { log } from "./logger.js";
import { isProjectInitialized } from "./project-store.js";

export type { TeamRole } from "./team-role.js";

const injectionLocks = new Map<string, Promise<void>>();
const IDLE_DEBOUNCE_MS = 60_000;
const MAX_IDLE_ENTRIES = 500;
const idleRuns = new Map<string, number>();
const pendingDailyReview = new Map<string, { messageID: string; at: number }>();

/** Test/diagnostic helper: latest user message waiting for daily L2 review. */
export function pendingDailyReviewFor(
  root: string,
  role: string,
): { messageID: string; at: number } | undefined {
  return pendingDailyReview.get(`${root}:${role}`);
}

export function resetIdleHookState(): void {
  idleRuns.clear();
  pendingDailyReview.clear();
}

const INSTANT_MEMORY_MAX = 2_000;
const INSTANT_KEYWORD = /(记住|以后都?|不要|不对|应该|偏好|失败原因|别忘了)/;

function latestUserText(messages: ReadonlyArray<unknown>): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as {
      type?: string;
      text?: string;
      content?: Array<{ type?: string; text?: string }>;
    };
    if (!message || message.type !== "user") continue;
    const text =
      message.text ??
      (message.content ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n");
    if (text?.trim()) return text;
  }
  return undefined;
}

/** L1: keyword-matched user facts go straight to memory without a model. */
export async function applyInstantMemory(
  root: string,
  role: TeamRole,
  messages: ReadonlyArray<unknown>,
): Promise<boolean> {
  const raw = latestUserText(messages);
  if (!raw || !INSTANT_KEYWORD.test(raw)) return false;
  const scope: MemoryScope = role.role === "chief" ? { kind: "team" } : role.scope;
  const max = Math.min(INSTANT_MEMORY_MAX, memoryLimit(scope));
  const text = cleanEntryText(raw).slice(0, max);
  if (text.length < 4 || containsSecretText(text)) return false;
  const entries = await readEntries(root, scope);
  // A duplicate is still "handled" by L1: it must not fall through to a tidy
  // pass that would call the maintenance model.
  if (entries.some((entry) => cleanEntryText(entry.text) === text)) return true;
  await mutateMemory(
    root,
    scope,
    () => ({ ops: [{ op: "add", text }], reason: "instant" }),
    `instant:${role.role}`,
  );
  return true;
}

/** ISO week key; tidy runs weekly (or on overflow), not every day. */
export function weekKey(date = new Date()): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function idleDebounced(root: string, sessionID: string, now = Date.now()): boolean {
  const key = `${root}:${sessionID}`;
  const previous = idleRuns.get(key);
  if (previous !== undefined && now - previous < IDLE_DEBOUNCE_MS) return true;
  idleRuns.delete(key);
  idleRuns.set(key, now);
  if (idleRuns.size > MAX_IDLE_ENTRIES) {
    const oldest = idleRuns.keys().next().value;
    if (oldest !== undefined) idleRuns.delete(oldest);
  }
  return false;
}

function safePart(value: string): string {
  return value.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase();
}

function memoryKey(seq: number, scope: string, mode: string): string {
  return `oh-my-team.memory.${String(seq).padStart(10, "0")}.${scope}.${mode}`;
}

function wrap(
  scope: string,
  revision: number,
  mode: "snapshot" | "delta",
  text: string,
): string {
  return `<oh-my-team-memory scope="${scope}" revision="${revision}" mode="${mode}">\n${text}\n</oh-my-team-memory>`;
}

async function roleFor(
  root: string,
  sessionID: string,
  agentID: string,
  chiefAgentID: string,
): Promise<TeamRole | undefined> {
  return resolveTeamRole(root, sessionID, agentID, chiefAgentID);
}

export async function injectMemory(
  ctx: Ctx,
  root: string,
  sessionID: string,
  role: TeamRole,
  system?: Array<{ type: "text"; text: string }>,
): Promise<void> {
  const key = `${root}:${sessionID}`;
  const previous = injectionLocks.get(key) ?? Promise.resolve();
  const run = previous.then(async () => {
    await recoverPending(root);
    const team = await readEntriesWithRevision(root, { kind: "team" });
    const agent = await readEntriesWithRevision(root, role.scope);
    const teamHash = createHash("sha1").update(JSON.stringify(team.entries)).digest("hex");
    const agentHash = createHash("sha1").update(JSON.stringify(agent.entries)).digest("hex");
    const skills = await listSkills(root, role.role);
    const skillsHash = createHash("sha1").update(JSON.stringify(skills)).digest("hex");
    const snapshot = await readSnapshot(root, sessionID);
    const texts: string[] = [];
    let seq = snapshot?.nextSeq ?? 0;

    if (!snapshot) {
      texts.push(wrap("team", team.revision, "snapshot", renderMemory({ kind: "team" }, team.entries)));
      texts.push(
        wrap(
          `agent:${role.role}`,
          agent.revision,
          "snapshot",
          renderMemory(role.scope, agent.entries),
        ),
      );
      if (skills.length > 0) {
        texts.push(
          wrap(
            `skills:${role.role}`,
            0,
            "snapshot",
            renderSkillCatalog(
              role.role,
              skills.map((skill) => ({
                id: skill.id,
                ...(skill.title ? { title: skill.title } : {}),
                ...(skill.description ? { description: skill.description } : {}),
                path: skill.path,
              })),
            ),
          ),
        );
      }
    } else {
      const teamEntries = snapshot.teamEntries ?? [];
      const agentEntries = snapshot.agentEntries ?? [];
      const teamChanged =
        snapshot.teamHash !== undefined
          ? snapshot.teamHash !== teamHash
          : JSON.stringify(teamEntries) !== JSON.stringify(team.entries);
      const agentChanged =
        snapshot.agentHash !== undefined
          ? snapshot.agentHash !== agentHash
          : JSON.stringify(agentEntries) !== JSON.stringify(agent.entries);
      if (teamChanged || snapshot.teamRevision !== team.revision) {
        const delta = renderMemoryDelta(teamEntries, team.entries);
        if (delta) {
          texts.push(wrap("team", team.revision, "delta", delta));
        }
      }
      if (agentChanged || snapshot.agentRevision !== agent.revision) {
        const delta = renderMemoryDelta(agentEntries, agent.entries);
        if (delta) {
          texts.push(wrap(`agent:${role.role}`, agent.revision, "delta", delta));
        }
      }
      if (skills.length > 0 && snapshot.skillsHash !== skillsHash) {
        texts.push(
          wrap(
            `skills:${role.role}`,
            0,
            "delta",
            renderSkillCatalog(
              role.role,
              skills.map((skill) => ({
                id: skill.id,
                ...(skill.title ? { title: skill.title } : {}),
                ...(skill.description ? { description: skill.description } : {}),
                path: skill.path,
              })),
            ),
          ),
        );
      }
    }

    if (texts.length === 0) return;
    for (const text of texts) {
      const scopeName = text.includes('scope="team"')
        ? "team"
        : text.includes(`scope="agent:${role.role}"`)
          ? `agent.${safePart(role.role)}`
          : `skills.${safePart(role.role)}`;
      try {
        await ctx.session.instructions.entry.put({
          sessionID,
          key: memoryKey(seq, scopeName, text.includes('mode="delta"') ? "delta" : "snapshot"),
          value: text,
        });
      } catch (error) {
        log(root, "ERROR", "memory injection failed", { sessionID }, error);
        console.error(`[oh-my-team] memory injection failed for ${sessionID}`, error);
        return;
      }
      seq += 1;
    }
    if (system) system.push({ type: "text", text: texts.join("\n\n") });
    const next: MemorySnapshot = {
      teamRevision: team.revision,
      agentRevision: agent.revision,
      nextSeq: seq,
      updatedAt: new Date().toISOString(),
      teamEntries: team.entries,
      agentEntries: agent.entries,
      teamHash,
      agentHash,
      skillsHash,
    };
    await writeSnapshot(root, sessionID, next);
  });
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  injectionLocks.set(key, tail);
  try {
    await run;
  } finally {
    if (injectionLocks.get(key) === tail) injectionLocks.delete(key);
  }
}

/** Test/diagnostic helper for the per-session injection queue map. */
export function injectionLockCount(): number {
  return injectionLocks.size;
}

export async function registerMemoryHooks(
  ctx: Ctx,
  chiefAgentID: string,
): Promise<void> {
  await ctx.session.hook("context", async (event) => {
    const root = ctx.location.project.canonical;
    if (!isProjectInitialized(root)) return;
    const role = await roleFor(root, event.sessionID, event.agent, chiefAgentID);
    if (!role) return;
    recordAssistantSnapshot(event.sessionID, event.messages);
    await ensureProjectWorkspace(root);
    if (role.role === "chief") {
      try {
        await ensureRoleSessions(ctx, root, {
          agent: event.agent,
          chiefAgentID,
          sessionID: event.sessionID,
        });
      } catch (error) {
        log(root, "ERROR", "role session bootstrap failed", undefined, error);
        console.error("[oh-my-team] role session bootstrap failed", error);
      }
    } else {
      await ensureAgentWorkspace(root, role.role);
    }
    try {
      await injectMemory(ctx, root, event.sessionID, role, event.system);
    } catch (error) {
      log(root, "ERROR", "memory injection skipped", { sessionID: event.sessionID }, error);
      console.error(`[oh-my-team] memory injection skipped for ${event.sessionID}`, error);
    }
  });

  await ctx.session.hook("experimental.idle", async (event) => {
    if (event.background.length > 0) return;
    const root = ctx.location.project.canonical;
    if (!isProjectInitialized(root)) return;
    if (idleDebounced(root, event.sessionID)) return;
    const info = await ctx.session.get({ sessionID: event.sessionID });
    const role = await roleFor(root, event.sessionID, info.agent ?? "", chiefAgentID);
    if (!role) return;
    // P1: no idle LLM review. Keep a marker for the daily L2 pass and let
    // memory maintenance handle only tidy/overflow.
    const messages = await ctx.session.context({ sessionID: event.sessionID });
    let instantWrote = false;
    if (ctx.options.instantMemory !== false) {
      try {
        instantWrote = await applyInstantMemory(root, role, messages);
      } catch (error) {
        log(root, "ERROR", "instant memory write failed", { role: role.role }, error);
      }
    }
    const latest = messages.at(-1);
    if (latest?.id) {
      pendingDailyReview.set(`${root}:${role.role}`, {
        messageID: String(latest.id),
        at: Date.now(),
      });
    }
    // L2: one unified memory+skill review per role per local day. A pass that
    // already wrote instant memory stays model-free and defers L2.
    if (!instantWrote && ctx.options.dailyReflect !== false) {
      try {
        await runDailyLearning(ctx, root, role, chiefAgentID, event.sessionID);
      } catch (error) {
        log(root, "ERROR", "daily learning review failed", { role: role.role }, error);
      }
    }
    if (ctx.options.curatorAuto !== false) {
      try {
        await maybeRunWeeklyCurator(root);
      } catch (error) {
        log(root, "ERROR", "weekly curator failed", undefined, error);
      }
    }
    // L1 must stay model-free: a write in this pass must not immediately
    // enqueue a tidy that would call the maintenance model.
    if (!instantWrote) {
      const week = weekKey();
      const tidied = await readTidyState(root);
      const ownEntries = await readEntries(root, role.scope);
      if (ownEntries.length > 0 && tidied[`agent:${role.role}`] !== week) {
        await enqueue(root, role.scope, "tidy", role.role === "chief" ? 30 : 20);
      }
      if (role.role === "chief") {
        const teamEntries = await readEntries(root, { kind: "team" });
        if (teamEntries.length > 0 && tidied.team !== week) {
          await enqueue(root, { kind: "team" }, "tidy", 20);
        }
      }
    }
    await runMaintenance(ctx, root, role, event.sessionID);
  });
}

export async function syncMemoryScope(
  ctx: Ctx,
  root: string,
  role: TeamRole,
  scope: MemoryScope,
  sessionID?: string,
): Promise<void> {
  const seen = new Set<string>();
  const state = await readTeamState(root).catch(() => undefined);
  for (const session of state?.sessions ?? []) {
    if (!session.sessionID) continue;
    if (scope.kind === "agent" && session.role !== scope.role) continue;
    seen.add(session.sessionID);
    await injectMemory(ctx, root, session.sessionID, {
      role: session.role,
      scope: { kind: "agent", role: session.role },
    });
  }
  if (sessionID && !seen.has(sessionID)) {
    await injectMemory(ctx, root, sessionID, role);
  }
}

export function scopeForRole(role: string): MemoryScope {
  return { kind: "agent", role };
}
