import { appendFile, lstat, readdir, readFile, rename } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertProjectLocal, ensurePrivateDir, writePrivateFile } from "@oh-my-team/core";
import { listSkills, roleDir, type SkillInfo } from "./memory-store.js";
import { assertNoSymlinkPath } from "./skill-files.js";
import { readUsage } from "./learning-usage.js";
import { skillSimilarity, type SimilarSkill } from "./learning-merge.js";
import { log } from "./logger.js";

const DAY = 86_400_000;
const STALE = 30 * DAY;
const WEEK = 7 * DAY;
const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface CurateResult {
  archived: Array<{ role: string; id: string; reason: string }>;
  regressions: Array<{ role: string; id: string; failure: number; harmful: number }>;
  duplicates: Array<{ role: string; id: string; pair: string; score: number }>;
}

export interface CurateOptions {
  /** Compute the same decisions without moving or writing anything. */
  dryRun?: boolean;
}

interface SkillStats {
  success: number;
  failure: number;
  helpful: number;
  harmful: number;
  last: string | null;
}

async function roles(root: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, ".oh-my-team", "agents"), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function safeLearningPath(root: string, path: string): Promise<boolean> {
  try {
    assertProjectLocal(root, path);
    await assertNoSymlinkPath(root, path);
    return true;
  } catch (error) {
    log(root, "WARN", "curator path rejected", { path }, error);
    return false;
  }
}

async function existingRegressions(root: string, role: string): Promise<Set<string>> {
  const path = join(root, ".oh-my-team", "agents", role, "learning", "regression.jsonl");
  if (!(await safeLearningPath(root, path))) return new Set();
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

function assertSkillID(id: string): void {
  if (!SKILL_ID_PATTERN.test(id) || id === "." || id === "..") {
    throw new Error(`invalid skill id: ${id}`);
  }
}

/** Resolve one direct child; reject absolute paths, separators, `.` and `..`. */
function directChild(parent: string, id: string): string {
  assertSkillID(id);
  const path = join(parent, id);
  const rel = relative(parent, path);
  if (
    !rel ||
    rel !== id ||
    rel === "." ||
    rel === ".." ||
    rel.includes("/") ||
    rel.includes("\\") ||
    isAbsolute(rel)
  ) {
    throw new Error(`path is not a direct child of ${parent}: ${id}`);
  }
  return path;
}

/** Reject symlinks in every existing component of `target`. */
async function assertNoSymlinkSegments(root: string, target: string): Promise<void> {
  const rootPath = resolve(root);
  const targetPath = resolve(target);
  const rel = relative(rootPath, targetPath);
  if (isOutside(rel)) throw new Error(`path escapes project root: ${target}`);
  if (!rel) return;
  let current = rootPath;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`symbolic link is not allowed: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
  }
}

function isOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

async function readRawSkills(
  root: string,
  role: string,
): Promise<{ path: string; index: Record<string, unknown>; skills: unknown[] } | undefined> {
  const path = join(roleDir(root, role), "skills.json");
  try {
    assertProjectLocal(root, path);
    await assertNoSymlinkSegments(root, path);
  } catch (error) {
    log(root, "WARN", "skills.json rejected: unsafe path", { role, path }, error);
    return undefined;
  }
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    log(root, "WARN", "skills.json read failed", { role, path }, error);
    return undefined;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    log(root, "WARN", "skills.json rejected: not a regular file", { role, path });
    return undefined;
  }
  let index: unknown;
  try {
    index = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    log(root, "WARN", "skills.json rejected: invalid JSON", { role, path }, error);
    return undefined;
  }
  if (!index || typeof index !== "object" || Array.isArray(index)) return undefined;
  const value = index as { skills?: unknown };
  if (!Array.isArray(value.skills)) return undefined;
  return {
    path,
    index: index as Record<string, unknown>,
    skills: value.skills,
  };
}

function activeSkillMap(skills: SkillInfo[]): Map<string, SkillInfo> {
  return new Map(skills.map((skill) => [skill.id, skill]));
}

async function moveSkill(
  root: string,
  role: string,
  id: string,
  from: string,
  to: string,
  now: number,
): Promise<boolean> {
  try {
    assertProjectLocal(root, from);
    await assertNoSymlinkSegments(root, from);
    assertProjectLocal(root, to);
    await assertNoSymlinkSegments(root, to);
  } catch (error) {
    log(root, "WARN", "curator refused unsafe skill path", { role, id, from, to }, error);
    return false;
  }

  let fromExists = false;
  try {
    const info = await lstat(from);
    if (info.isSymbolicLink()) {
      log(root, "WARN", "curator refused symlinked skill directory", { role, id, from });
      return false;
    }
    fromExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      log(root, "WARN", "curator could not inspect skill directory", { role, id, from }, error);
      return false;
    }
  }

  if (fromExists) {
    const archiveRoot = join(roleDir(root, role), "archive", "skills");
    try {
      assertProjectLocal(root, archiveRoot);
      await assertNoSymlinkSegments(root, archiveRoot);
      await ensurePrivateDir(archiveRoot);
      await assertNoSymlinkSegments(root, archiveRoot);
    } catch (error) {
      log(root, "WARN", "curator could not prepare archive directory", { role, id }, error);
      return false;
    }
    try {
      await rename(from, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOTEMPTY" || (error as NodeJS.ErrnoException)?.code === "EEXIST") {
        try {
          await rename(from, `${to}-${now}`);
        } catch (fallback) {
          log(root, "WARN", "curator archive rename failed", { role, id, from, to }, fallback);
          return false;
        }
      } else {
        log(root, "WARN", "curator archive rename failed", { role, id, from, to }, error);
        return false;
      }
    }
  }
  return true;
}

function duplicateSuggestions(
  skills: SimilarSkill[],
): Array<{ id: string; pair: string; score: number }> {
  const ordered = [...skills].sort((left, right) => {
    const confidence = (right.confidence ?? 0) - (left.confidence ?? 0);
    if (confidence !== 0) return confidence;
    const leftAt = left.createdAt ?? left.updatedAt ?? "";
    const rightAt = right.createdAt ?? right.updatedAt ?? "";
    if (leftAt !== rightAt) return leftAt.localeCompare(rightAt);
    return left.id.localeCompare(right.id);
  });
  const kept: SimilarSkill[] = [];
  const suggestions: Array<{ id: string; pair: string; score: number }> = [];
  for (const skill of ordered) {
    let best: { skill: SimilarSkill; score: number } | undefined;
    for (const candidate of kept) {
      const score = skillSimilarity(candidate, skill).score;
      if (score < 0.7) continue;
      if (!best || score > best.score) best = { skill: candidate, score };
    }
    if (best) suggestions.push({ id: skill.id, pair: best.skill.id, score: best.score });
    else kept.push(skill);
  }
  return suggestions;
}

export async function curateLearning(
  root: string,
  now = Date.now(),
  options: CurateOptions = {},
): Promise<CurateResult> {
  const dryRun = options.dryRun === true;
  const archived: CurateResult["archived"] = [];
  const regressions: CurateResult["regressions"] = [];
  const duplicates: CurateResult["duplicates"] = [];

  for (const role of await roles(root)) {
    try {
      assertProjectLocal(root, roleDir(root, role));
      await assertNoSymlinkSegments(root, roleDir(root, role));
    } catch (error) {
      log(root, "WARN", "curator skipped unsafe role directory", { role }, error);
      continue;
    }

    const raw = await readRawSkills(root, role);
    if (!raw) continue;

    const active = await listSkills(root, role);
    if (active.length === 0) continue;
    const activeByID = activeSkillMap(active);
    const duplicateCandidates: SimilarSkill[] = [];
    for (const skill of raw.skills) {
      if (!skill || typeof skill !== "object") continue;
      const entry = skill as Record<string, unknown>;
      if (typeof entry.id !== "string" || entry.pinned === true || entry.id.startsWith("core-")) {
        continue;
      }
      const trusted = activeByID.get(entry.id);
      if (!trusted || entry.path !== trusted.path) continue;
      duplicateCandidates.push({ ...trusted, ...entry, id: entry.id });
    }
    const suggestions = duplicateSuggestions(duplicateCandidates);
    if (suggestions.length > 0) {
      duplicates.push(
        ...suggestions.map((suggestion) => ({
          role,
          id: suggestion.id,
          pair: suggestion.pair,
          score: suggestion.score,
        })),
      );
      if (!dryRun) {
        const curatorLog = join(root, ".oh-my-team", "agents", role, "learning", "curator.jsonl");
        if (await safeLearningPath(root, curatorLog)) {
          await ensurePrivateDir(dirname(curatorLog));
          await appendFile(
            curatorLog,
            suggestions
              .map(
                (suggestion) =>
                  JSON.stringify({
                    version: 1,
                    at: new Date(now).toISOString(),
                    role,
                    id: suggestion.id,
                    pair: suggestion.pair,
                    score: suggestion.score,
                    action: "suggest-merge",
                  }) + "\n",
              )
              .join(""),
            { encoding: "utf8", mode: 0o600 },
          );
        }
      }
    }

    const stats = new Map<string, SkillStats>();
    for (const event of await readUsage(root, role)) {
      if (typeof event.id !== "string" || typeof event.at !== "string") continue;
      const item = stats.get(event.id) ?? {
        success: 0,
        failure: 0,
        helpful: 0,
        harmful: 0,
        last: null,
      };
      if (event.event === "success") item.success += 1;
      if (event.event === "failure") item.failure += 1;
      if (event.event === "helpful") item.helpful += 1;
      if (event.event === "harmful") item.harmful += 1;
      if (!item.last || event.at > item.last) item.last = event.at;
      stats.set(event.id, item);
    }

    const seenRegression = await existingRegressions(root, role);
    const keep: unknown[] = [];
    const skillsRoot = join(roleDir(root, role), "skills");
    const archiveRoot = join(roleDir(root, role), "archive", "skills");
    for (const skill of raw.skills) {
      if (!skill || typeof skill !== "object") {
        keep.push(skill);
        continue;
      }
      const entry = skill as Record<string, unknown>;
      if (typeof entry.id !== "string") {
        keep.push(skill);
        continue;
      }
      const id = entry.id;
      const trusted = activeByID.get(id);
      if (!trusted || entry.path !== trusted.path) {
        // Unvalidated, inactive, or duplicate entries are never archived. They
        // stay in the index so curator cannot act on an unverified id/path.
        keep.push(skill);
        continue;
      }
      if (entry.pinned === true || id.startsWith("core-")) {
        keep.push(skill);
        continue;
      }

      const item = stats.get(id) ?? {
        success: 0,
        failure: 0,
        helpful: 0,
        harmful: 0,
        last: null,
      };
      const lastAt = item.last ? Date.parse(item.last) : Number.NaN;
      // No usage record means "no last-used evidence", not "30 days idle".
      // A newly promoted/imported skill must survive its first curation pass.
      const stale = Number.isFinite(lastAt) && now - lastAt > STALE;
      const failing = item.failure >= 3 && (item.success === 0 || item.failure > item.success);
      const harmful = item.harmful >= 2;
      if (item.failure >= 2 || item.harmful >= 1) {
        regressions.push({ role, id, failure: item.failure, harmful: item.harmful });
        if (!dryRun && !seenRegression.has(id)) {
          const regressionPath = join(root, ".oh-my-team", "agents", role, "learning", "regression.jsonl");
          if (await safeLearningPath(root, regressionPath)) {
            await appendFile(
              regressionPath,
              JSON.stringify({
                version: 1,
                at: new Date(now).toISOString(),
                role,
                id,
                failure: item.failure,
                harmful: item.harmful,
                action: "needs-regression",
                test: `packages/opencode/test/regressions/${role}-${id}.test.ts`,
              }) + "\n",
            );
            seenRegression.add(id);
          }
        }
      }
      if (!stale && !failing && !harmful) {
        keep.push(skill);
        continue;
      }

      const reason = harmful ? "harmful" : failing ? "failure-rate" : "stale";
      let from: string;
      let to: string;
      try {
        from = directChild(skillsRoot, id);
        to = directChild(archiveRoot, id);
      } catch (error) {
        log(root, "WARN", "curator skipped unsafe skill id", { role, id }, error);
        keep.push(skill);
        continue;
      }
      if (dryRun) {
        archived.push({ role, id, reason });
        keep.push(skill);
        continue;
      }
      if (!(await moveSkill(root, role, id, from, to, now))) {
        keep.push(skill);
        continue;
      }
      archived.push({ role, id, reason });
      const curatorLog = join(root, ".oh-my-team", "agents", role, "learning", "curator.jsonl");
      if (await safeLearningPath(root, curatorLog)) {
        await appendFile(
          curatorLog,
          JSON.stringify({ version: 1, at: new Date(now).toISOString(), role, id, action: "archive", reason }) + "\n",
        );
      }
    }

    if (!dryRun && keep.length !== raw.skills.length) {
      await writePrivateFile(
        raw.path,
        JSON.stringify({ ...raw.index, skills: keep }, null, 2) + "\n",
      );
    }
  }

  return { archived, regressions, duplicates };
}

/**
 * Weekly automatic curation. The first check only records the baseline so a
 * newly installed project is never archived before it has a week of usage.
 */
export async function maybeRunWeeklyCurator(root: string, now = Date.now()): Promise<boolean> {
  const path = join(root, ".oh-my-team", "runtime", "curator.json");
  if (!(await safeLearningPath(root, path))) return false;
  let lastRunAt: string | null = null;
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as { lastRunAt?: unknown };
    if (typeof value.lastRunAt === "string") lastRunAt = value.lastRunAt;
  } catch {
    lastRunAt = null;
  }
  if (!lastRunAt) {
    if (!(await safeLearningPath(root, path))) return false;
    await ensurePrivateDir(dirname(path));
    await assertNoSymlinkPath(root, path);
    await writePrivateFile(
      path,
      JSON.stringify({ version: 1, lastRunAt: new Date(now).toISOString() }, null, 2) + "\n",
    );
    return false;
  }
  if (now - Date.parse(lastRunAt) < WEEK) return false;
  const result = await curateLearning(root, now);
  if (!(await safeLearningPath(root, path))) return false;
  await ensurePrivateDir(dirname(path));
  await assertNoSymlinkPath(root, path);
  await writePrivateFile(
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
  );
  return true;
}
