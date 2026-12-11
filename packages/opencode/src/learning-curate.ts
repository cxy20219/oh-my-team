import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readUsage } from "./learning-usage.js";

const DAY = 86_400_000;
const STALE = 30 * DAY;
const WEEK = 7 * DAY;

export interface CurateResult {
  archived: Array<{ role: string; id: string; reason: string }>;
  regressions: Array<{ role: string; id: string; failure: number; harmful: number }>;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function roles(root: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, ".oh-my-team", "agents"), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function existingRegressions(root: string, role: string): Promise<Set<string>> {
  const path = join(root, ".oh-my-team", "agents", role, "learning", "regression.jsonl");
  try {
    const text = await readFile(path, "utf8");
    return new Set(
      text
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line).id as string;
          } catch {
            return undefined;
          }
        })
        .filter((id): id is string => typeof id === "string"),
    );
  } catch {
    return new Set();
  }
}

export async function curateLearning(root: string, now = Date.now()): Promise<CurateResult> {
  const archived: CurateResult["archived"] = [];
  const regressions: CurateResult["regressions"] = [];

  for (const role of await roles(root)) {
    const skillsPath = join(root, ".oh-my-team", "agents", role, "skills.json");
    let index;
    try {
      index = JSON.parse(await readFile(skillsPath, "utf8"));
    } catch {
      continue;
    }
    if (!Array.isArray(index.skills)) continue;

    const stats = new Map<string, { success: number; failure: number; helpful: number; harmful: number; last: string | null }>();
    for (const event of await readUsage(root, role)) {
      if (typeof event.id !== "string" || typeof event.at !== "string") continue;
      const item = stats.get(event.id) ?? { success: 0, failure: 0, helpful: 0, harmful: 0, last: null };
      if (event.event === "success") item.success += 1;
      if (event.event === "failure") item.failure += 1;
      if (event.event === "helpful") item.helpful += 1;
      if (event.event === "harmful") item.harmful += 1;
      if (!item.last || event.at > item.last) item.last = event.at;
      stats.set(event.id, item);
    }

    const seenRegression = await existingRegressions(root, role);
    const keep: Array<Record<string, unknown>> = [];
    for (const skill of index.skills) {
      if (!skill || typeof skill.id !== "string") continue;
      if (skill.pinned === true || skill.id.startsWith("core-")) {
        keep.push(skill);
        continue;
      }
      const item = stats.get(skill.id) ?? { success: 0, failure: 0, helpful: 0, harmful: 0, last: null };
      const stale = !item.last || now - Date.parse(item.last) > STALE;
      const failing = item.failure >= 3 && (item.success === 0 || item.failure > item.success);
      const harmful = item.harmful >= 2;
      if (item.failure >= 2 || item.harmful >= 1) {
        regressions.push({ role, id: skill.id, failure: item.failure, harmful: item.harmful });
        if (!seenRegression.has(skill.id)) {
          await appendFile(
            join(root, ".oh-my-team", "agents", role, "learning", "regression.jsonl"),
            JSON.stringify({
              version: 1,
              at: new Date(now).toISOString(),
              role,
              id: skill.id,
              failure: item.failure,
              harmful: item.harmful,
              action: "needs-regression",
              test: `packages/opencode/test/regressions/${role}-${skill.id}.test.ts`,
            }) + "\n",
          );
          seenRegression.add(skill.id);
        }
      }
      if (!stale && !failing && !harmful) {
        keep.push(skill);
        continue;
      }
      const reason = harmful ? "harmful" : failing ? "failure-rate" : "stale";
      archived.push({ role, id: skill.id, reason });
      const from = join(root, ".oh-my-team", "agents", role, "skills", skill.id);
      const to = join(root, ".oh-my-team", "agents", role, "archive", "skills", skill.id);
      if (await exists(from)) {
        await mkdir(join(root, ".oh-my-team", "agents", role, "archive", "skills"), { recursive: true });
        try {
          await rename(from, to);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY" || (error as NodeJS.ErrnoException).code === "EEXIST") {
            await rename(from, `${to}-${now}`);
          } else {
            throw error;
          }
        }
      }
      await appendFile(
        join(root, ".oh-my-team", "agents", role, "learning", "curator.jsonl"),
        JSON.stringify({ version: 1, at: new Date(now).toISOString(), role, id: skill.id, action: "archive", reason }) + "\n",
      );
    }

    if (keep.length !== index.skills.length) {
      await writeFile(skillsPath, JSON.stringify({ ...index, skills: keep }, null, 2) + "\n", "utf8");
    }
  }

  return { archived, regressions };
}

/**
 * Weekly automatic curation. The first check only records the baseline so a
 * newly installed project is never archived before it has a week of usage.
 */
export async function maybeRunWeeklyCurator(root: string, now = Date.now()): Promise<boolean> {
  const path = join(root, ".oh-my-team", "runtime", "curator.json");
  let lastRunAt: string | null = null;
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as { lastRunAt?: unknown };
    if (typeof value.lastRunAt === "string") lastRunAt = value.lastRunAt;
  } catch {
    lastRunAt = null;
  }
  if (!lastRunAt) {
    await mkdir(join(root, ".oh-my-team", "runtime"), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({ version: 1, lastRunAt: new Date(now).toISOString() }, null, 2) + "\n",
      "utf8",
    );
    return false;
  }
  if (now - Date.parse(lastRunAt) < WEEK) return false;
  const result = await curateLearning(root, now);
  await writeFile(
    path,
    JSON.stringify(
      {
        version: 1,
        lastRunAt: new Date(now).toISOString(),
        archived: result.archived.length,
        regressions: result.regressions.length,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return true;
}
