import { randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  lstat,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import {
  assertProjectLocal,
  ensurePrivateDir,
  nowIso,
  writePrivateFile,
} from "@oh-my-team/core";
import {
  SKILLS_FILE_MAX_BYTES,
  roleDir,
  withMemoryProjectLock,
} from "./memory-store.js";
import { assertNoSymlinkPath } from "./skill-files.js";
import { log } from "./logger.js";

const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SIMILARITY_THRESHOLD = 0.55;
const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "use",
  "using",
  "when",
  "with",
  "的",
  "了",
  "和",
  "与",
  "在",
  "是",
  "为",
]);

export interface SimilarSkill {
  id: string;
  title?: string;
  description?: string;
  keywords?: string[];
  trigger?: string[];
  confidence?: number;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

function normalizedTitle(value: string | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim();
}

function textTokens(parts: Array<string | undefined>): Set<string> {
  const tokens = new Set<string>();
  for (const part of parts) {
    const normalized = (part ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!normalized) continue;
    for (const token of normalized.split(/\s+/)) {
      if (!token || STOPWORDS.has(token)) continue;
      tokens.add(token);
      if (/[\u3400-\u9fff]/.test(token)) {
        const chars = [...token];
        for (const char of chars) {
          if (!STOPWORDS.has(char)) tokens.add(char);
        }
        for (let index = 0; index + 1 < chars.length; index += 1) {
          tokens.add(`${chars[index]}${chars[index + 1]}`);
        }
      }
    }
  }
  return tokens;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Combined title + description + keywords tokens (compatibility helper). */
export function skillTokens(skill: SimilarSkill): Set<string> {
  return textTokens([
    skill.title,
    skill.description,
    ...(skill.keywords ?? []),
  ]);
}

export function skillSimilarity(
  left: SimilarSkill,
  right: SimilarSkill,
): { similar: boolean; score: number } {
  const leftTitle = normalizedTitle(left.title);
  const rightTitle = normalizedTitle(right.title);
  if (leftTitle && leftTitle === rightTitle) return { similar: true, score: 1 };

  const titleScore = jaccard(
    textTokens([left.title]),
    textTokens([right.title]),
  );
  const descriptionScore = jaccard(
    textTokens([left.description]),
    textTokens([right.description]),
  );
  const combinedScore = jaccard(
    textTokens([left.title, left.description]),
    textTokens([right.title, right.description]),
  );
  const keywordScore =
    left.keywords?.length && right.keywords?.length
      ? jaccard(textTokens(left.keywords), textTokens(right.keywords))
      : 0;
  const score = Math.max(titleScore, descriptionScore, combinedScore, keywordScore);
  return { similar: score >= SIMILARITY_THRESHOLD, score };
}

export function findSimilarSkill(
  candidate: SimilarSkill,
  skills: SimilarSkill[],
): { skill: SimilarSkill; score: number } | undefined {
  let best: { skill: SimilarSkill; score: number } | undefined;
  for (const skill of skills) {
    if (skill.id === candidate.id) continue;
    const result = skillSimilarity(candidate, skill);
    if (!result.similar) continue;
    if (!best || result.score > best.score) best = { skill, score: result.score };
  }
  return best;
}

interface SkillIndexEntry extends SimilarSkill {
  id: string;
  path: string;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeAtomic(root: string, path: string, text: string): Promise<void> {
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writePrivateFile(tmp, text);
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

function directChild(parent: string, id: string): string {
  if (!SKILL_ID_PATTERN.test(id)) throw new Error(`invalid skill id: ${id}`);
  const path = join(parent, id);
  if (basename(path) !== id) throw new Error(`invalid skill path: ${id}`);
  assertProjectLocal(parent, path);
  return path;
}

async function readSkills(
  root: string,
  role: string,
): Promise<{ path: string; before: string; skills: SkillIndexEntry[] }> {
  const path = join(roleDir(root, role), "skills.json");
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`skills.json for ${role} is not a file`);
  if (info.size > SKILLS_FILE_MAX_BYTES) {
    throw new Error(`skills.json for ${role} exceeds ${SKILLS_FILE_MAX_BYTES} bytes`);
  }
  const before = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(before);
  } catch {
    throw new Error(`invalid skills.json for ${role}`);
  }
  const values = (parsed as { skills?: unknown })?.skills;
  if (!Array.isArray(values)) throw new Error(`invalid skills.json for ${role}`);
  const skills = values.filter(
    (item): item is SkillIndexEntry =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as SkillIndexEntry).id === "string" &&
      typeof (item as SkillIndexEntry).path === "string",
  );
  return { path, before, skills };
}

function stripFrontmatter(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

const RESOURCE_DIRS = ["references", "scripts", "assets"] as const;
type ResourceDir = (typeof RESOURCE_DIRS)[number];

interface SourceResource {
  dir: ResourceDir;
  name: string;
  source: string;
  bytes: Buffer;
  mode: number;
}

interface MigratedResource {
  from: string;
  path: string;
  destination: string;
  bytes: Buffer;
  mode: number;
}

export interface MergeResult {
  role: string;
  from: string;
  into: string;
  archive: string;
  reference: string;
  files: Array<{ from: string; path: string }>;
}

async function readResources(
  root: string,
  fromRoot: string,
): Promise<SourceResource[]> {
  const resources: SourceResource[] = [];
  for (const dir of RESOURCE_DIRS) {
    const dirPath = join(fromRoot, dir);
    let info;
    try {
      info = await lstat(dirPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error(`resource directory is a symlink: ${dir}`);
    if (!info.isDirectory()) throw new Error(`resource path is not a directory: ${dir}`);
    await assertNoSymlinkPath(root, dirPath);
    for (const entry of await readdir(dirPath, { withFileTypes: true })) {
      const source = join(dirPath, entry.name);
      const resourceInfo = await lstat(source);
      if (resourceInfo.isSymbolicLink()) {
        throw new Error(`resource is a symlink: ${dir}/${entry.name}`);
      }
      if (!resourceInfo.isFile()) {
        throw new Error(`resource is not a file: ${dir}/${entry.name}`);
      }
      resources.push({
        dir,
        name: entry.name,
        source,
        bytes: await readFile(source),
        mode: resourceInfo.mode & 0o777,
      });
    }
  }
  return resources;
}

async function uniqueDestination(
  root: string,
  intoRoot: string,
  resource: SourceResource,
  from: string,
): Promise<MigratedResource> {
  const dir = join(intoRoot, resource.dir);
  assertProjectLocal(root, dir);
  await assertNoSymlinkPath(root, dir);
  const ext = extname(resource.name);
  const stem = ext ? resource.name.slice(0, -ext.length) : resource.name;
  const base = `merged-${from}-${stem}`;
  for (let index = 1; index < 1_000; index += 1) {
    const name = index === 1 ? `${base}${ext}` : `${base}-${index}${ext}`;
    const destination = join(dir, name);
    assertProjectLocal(root, destination);
    try {
      await lstat(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      return {
        from: `${resource.dir}/${resource.name}`,
        path: `${resource.dir}/${name}`,
        destination,
        bytes: resource.bytes,
        mode: resource.mode,
      };
    }
  }
  throw new Error(`could not find a free merge destination for ${resource.dir}/${resource.name}`);
}

async function writeResource(root: string, resource: MigratedResource): Promise<void> {
  assertProjectLocal(root, resource.destination);
  await assertNoSymlinkPath(root, resource.destination);
  await ensurePrivateDir(dirname(resource.destination));
  await writeFile(resource.destination, resource.bytes, {
    mode: resource.mode || 0o600,
  });
  await chmod(resource.destination, resource.mode || 0o600);
}

export async function mergeSkills(
  root: string,
  role: string,
  from: string,
  into: string,
): Promise<MergeResult> {
  return withMemoryProjectLock(root, () => mergeSkillsLocked(root, role, from, into));
}

async function mergeSkillsLocked(
  root: string,
  role: string,
  from: string,
  into: string,
): Promise<MergeResult> {
  if (from === into) throw new Error("merge source and target must differ");
  const index = await readSkills(root, role);
  const fromEntry = index.skills.find((skill) => skill.id === from);
  const intoEntry = index.skills.find((skill) => skill.id === into);
  if (!fromEntry) throw new Error(`skill ${from} is not active`);
  if (!intoEntry) throw new Error(`skill ${into} is not active`);

  const skillsRoot = join(roleDir(root, role), "skills");
  const fromRoot = directChild(skillsRoot, from);
  const intoRoot = directChild(skillsRoot, into);
  assertProjectLocal(root, fromRoot);
  assertProjectLocal(root, intoRoot);
  await assertNoSymlinkPath(root, fromRoot);
  await assertNoSymlinkPath(root, intoRoot);

  const fromFile = join(fromRoot, "SKILL.md");
  const intoFile = join(intoRoot, "SKILL.md");
  const referenceName = `merged-${from}.md`;
  const reference = join(intoRoot, "references", referenceName);
  assertProjectLocal(root, fromFile);
  assertProjectLocal(root, intoFile);
  assertProjectLocal(root, reference);
  await assertNoSymlinkPath(root, fromFile);
  await assertNoSymlinkPath(root, intoFile);
  await assertNoSymlinkPath(root, reference);

  const fromBefore = await readText(fromFile);
  const intoBefore = await readText(intoFile);
  if (!fromBefore) throw new Error(`skill ${from} has no SKILL.md`);
  if (!intoBefore) throw new Error(`skill ${into} has no SKILL.md`);
  const referenceBefore = await readText(reference);
  if (referenceBefore !== null) {
    throw new Error(`merge reference for ${from} already exists`);
  }

  const sourceResources = await readResources(root, fromRoot);
  const resources: MigratedResource[] = [];
  for (const resource of sourceResources) {
    resources.push(await uniqueDestination(root, intoRoot, resource, from));
  }

  const archiveRoot = join(roleDir(root, role), "archive", "skills");
  assertProjectLocal(root, archiveRoot);
  await assertNoSymlinkPath(root, archiveRoot);
  const archive = directChild(archiveRoot, `${from}-${Date.now()}`);
  const nextSkills = index.skills.filter((skill) => skill.id !== from);
  const afterSkills = `${JSON.stringify({ skills: nextSkills }, null, 2)}\n`;
  if (Buffer.byteLength(afterSkills) > SKILLS_FILE_MAX_BYTES) {
    throw new Error(`skills.json would exceed ${SKILLS_FILE_MAX_BYTES} bytes`);
  }
  const body = stripFrontmatter(fromBefore);
  const referenceBody = `# ${fromEntry.title ?? from}\n\n${body}\n`;
  const description = (fromEntry.description ?? "").replace(/\s+/g, " ").trim();
  const referencePath = `references/${referenceName}`;
  const migratedPaths = resources.map((resource) => resource.path);
  const section = [
    `## Merged from ${from}`,
    "",
    description || "(no description)",
    "",
    ...[referencePath, ...migratedPaths].map((path) => `- ${path}`),
    "",
  ].join("\n");
  const intoAfter = `${intoBefore.trimEnd()}\n\n${section}`;

  const targetDirs = new Set<string>([
    dirname(reference),
    ...resources.map((resource) => dirname(resource.destination)),
  ]);
  const missingDirs: string[] = [];
  for (const dir of targetDirs) {
    assertProjectLocal(root, dir);
    try {
      await lstat(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      missingDirs.push(dir);
    }
  }

  let referenceWritten = false;
  let intoWritten = false;
  let archiveMoved = false;
  let indexWritten = false;
  try {
    for (const resource of resources) await writeResource(root, resource);
    await writeAtomic(root, reference, referenceBody);
    referenceWritten = true;
    await writeAtomic(root, intoFile, intoAfter);
    intoWritten = true;
    await ensurePrivateDir(archiveRoot);
    await assertNoSymlinkPath(root, archiveRoot);
    await rename(fromRoot, archive);
    archiveMoved = true;
    await writeAtomic(root, index.path, afterSkills);
    indexWritten = true;
    const curatorLog = join(
      root,
      ".oh-my-team",
      "agents",
      role,
      "learning",
      "curator.jsonl",
    );
    assertProjectLocal(root, curatorLog);
    await assertNoSymlinkPath(root, curatorLog);
    await ensurePrivateDir(dirname(curatorLog));
    await appendFile(
      curatorLog,
      JSON.stringify({
        version: 1,
        at: nowIso(),
        role,
        action: "merge",
        from,
        into,
        files: resources.map((resource) => ({
          from: resource.from,
          path: resource.path,
        })),
      }) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (error) {
    log(root, "WARN", "skill merge failed", { role, from, into }, error);
    if (indexWritten) {
      await writeAtomic(root, index.path, index.before).catch((rollbackError) => {
        log(root, "WARN", "skill merge index rollback failed", { role }, rollbackError);
      });
    }
    if (archiveMoved) {
      await rename(archive, fromRoot).catch((rollbackError) => {
        log(root, "WARN", "skill merge archive rollback failed", { role, from }, rollbackError);
      });
    }
    if (intoWritten) {
      await writeAtomic(root, intoFile, intoBefore).catch((rollbackError) => {
        log(root, "WARN", "skill merge target rollback failed", { role, into }, rollbackError);
      });
    }
    for (const resource of resources) {
      await rm(resource.destination, { force: true }).catch(() => undefined);
    }
    if (referenceWritten) {
      await rm(reference, { force: true }).catch(() => undefined);
    }
    for (const dir of missingDirs.reverse()) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }

  return {
    role,
    from,
    into,
    archive: relative(root, archive),
    reference: referencePath,
    files: resources.map((resource) => ({
      from: resource.from,
      path: resource.path,
    })),
  };
}
