import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  assertProjectLocal,
  ensurePrivateDir,
  nowIso,
  writePrivateFile,
} from "@oh-my-team/core";
import {
  SKILL_ACTIVE_CHARS,
  SKILL_ACTIVE_MAX,
  SKILL_BODY_MAX,
  SKILLS_FILE_MAX_BYTES,
  SKILLS_MAX_ENTRIES,
  ensureAgentWorkspace,
  roleDir,
  withMemoryProjectLock,
} from "./memory-store.js";
import {
  candidateFilePath,
  candidateHash,
  learningDeviceID,
  newBatchID,
  readCandidate,
  readSchedule,
  writeAudit,
  writeCandidate,
  type LearningAudit,
  type LearningCandidate,
} from "./learning-store.js";
import { scheduleSnapshot, sha256 } from "./learning-audit.js";
import { appendUsage } from "./learning-usage.js";
import {
  assertNoSymlinkPath,
  validateSkillFiles,
  type SkillFile,
} from "./skill-files.js";
import { skillSimilarity, SIMILARITY_THRESHOLD } from "./learning-merge.js";

const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REQUIRED_SKILL_SECTIONS = [
  { key: "何时使用", names: ["何时使用", "when to use", "usage"] },
  { key: "边界", names: ["边界", "boundar", "scope"] },
  { key: "执行流程", names: ["执行流程", "workflow", "process", "steps"] },
  { key: "验证", names: ["验证", "verification", "verify", "validation"] },
] as const;

export interface PromoteResult {
  candidate: string;
  skillID: string;
  audit: string;
}

interface SkillIndexEntry {
  id: string;
  title?: string;
  description?: string;
  path: string;
  [key: string]: unknown;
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

function relativePath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function verifyCandidateContent(candidate: LearningCandidate): void {
  const hash = candidateHash({
    kind: candidate.kind,
    scope: candidate.scope,
    op: candidate.op,
    ...(candidate.proposedSkillID ? { proposedSkillID: candidate.proposedSkillID } : {}),
    ...(candidate.targetID ? { targetID: candidate.targetID } : {}),
    ...(candidate.targetIDs ? { targetIDs: candidate.targetIDs } : {}),
    ...(candidate.title !== undefined ? { title: candidate.title } : {}),
    ...(candidate.description !== undefined ? { description: candidate.description } : {}),
    ...(candidate.trigger ? { trigger: candidate.trigger } : {}),
    ...(candidate.keywords ? { keywords: candidate.keywords } : {}),
    ...(candidate.body !== undefined ? { body: candidate.body } : {}),
    ...(candidate.files ? { files: candidate.files } : {}),
    ...(candidate.ops ? { ops: candidate.ops } : {}),
  });
  const expected = `sha256:${hash}`;
  if (!candidate.contentHash || candidate.contentHash !== expected) {
    throw new Error(
      `candidate ${candidate.id} content hash mismatch; refusing to change its status`,
    );
  }
}

function skillsFilePath(root: string, role: string): string {
  return join(roleDir(root, role), "skills.json");
}

function hasRequiredSection(body: string, names: readonly string[]): boolean {
  const headings = [...body.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) =>
    String(match[1]).toLowerCase(),
  );
  return headings.some((heading) => names.some((name) => heading.includes(name)));
}

function skillBody(candidate: LearningCandidate): string {
  const body = typeof candidate.body === "string" ? candidate.body.trim() : "";
  if (!body || Array.from(body).length > SKILL_BODY_MAX) {
    throw new Error(`candidate ${candidate.id} has no valid skill body`);
  }
  const missing = REQUIRED_SKILL_SECTIONS.filter(
    (section) => !hasRequiredSection(body, section.names),
  ).map((section) => section.key);
  if (missing.length > 0) {
    throw new Error(
      `skill body is missing required section: ${missing.join(", ")}`,
    );
  }
  return body;
}

function skillMarkdown(candidate: LearningCandidate, body: string, name: string): string {
  const title = candidate.title?.trim() || candidate.proposedSkillID || candidate.id;
  const description = candidate.description?.trim() || "";
  const trimmed = body.trimStart();
  const hasHeading = /^#\s+\S/.test(trimmed);
  const parts = [
    "---",
    `name: ${JSON.stringify(name)}`,
    `description: ${JSON.stringify(description)}`,
    "---",
  ];
  if (!hasHeading) parts.push("", `# ${title}`);
  if (candidate.trigger?.length) parts.push("", `Trigger: ${candidate.trigger.join(", ")}`);
  if (candidate.keywords?.length) parts.push(`Keywords: ${candidate.keywords.join(", ")}`);
  parts.push("", hasHeading ? trimmed : body, "");
  return parts.join("\n");
}

function sha(text: string | null): string {
  return sha256(text ?? "");
}

async function readSkills(
  root: string,
  role: string,
): Promise<{ path: string; before: string | null; skills: SkillIndexEntry[] }> {
  const path = skillsFilePath(root, role);
  assertProjectLocal(root, path);
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { path, before: null, skills: [] };
    }
    throw error;
  }
  if (!info.isFile()) throw new Error(`skills.json for ${role} is not a file`);
  if (info.size > SKILLS_FILE_MAX_BYTES) {
    throw new Error(
      `skills.json for ${role} exceeds ${SKILLS_FILE_MAX_BYTES} bytes`,
    );
  }
  const before = await readText(path);
  if (!before) return { path, before: null, skills: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(before);
  } catch {
    throw new Error(`invalid skills.json for ${role}`);
  }
  const values = (parsed as { skills?: unknown })?.skills;
  const skills = Array.isArray(values)
    ? values.filter(
        (item): item is SkillIndexEntry =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as SkillIndexEntry).id === "string" &&
          typeof (item as SkillIndexEntry).path === "string",
      )
    : [];
  return { path, before, skills };
}

export async function promoteSkillCandidate(
  root: string,
  role: string,
  id: string,
  options: { confirmSimilar?: string } = {},
): Promise<PromoteResult> {
  return withMemoryProjectLock(root, () =>
    promoteSkillCandidateLocked(root, role, id, options),
  );
}

async function promoteSkillCandidateLocked(
  root: string,
  role: string,
  id: string,
  options: { confirmSimilar?: string },
): Promise<PromoteResult> {
  const candidate = await readCandidate(root, role, id);
  if (!candidate) throw new Error(`learning candidate ${id} not found`);
  verifyCandidateContent(candidate);
  if (candidate.kind !== "skill") {
    throw new Error(`candidate ${id} is not a skill candidate`);
  }
  if (candidate.status !== "draft") {
    throw new Error(`candidate ${id} is already ${candidate.status}`);
  }
  await ensureAgentWorkspace(root, role);
  const body = skillBody(candidate);
  const index = await readSkills(root, role);
  const updating = candidate.op === "update";
  const targetID = candidate.targetID?.trim() ?? "";
  const existing = updating
    ? index.skills.find((skill) => skill.id === targetID)
    : undefined;
  if (updating) {
    if (!SKILL_ID_PATTERN.test(targetID)) {
      throw new Error(`invalid update target: ${targetID || "(empty)"}`);
    }
    if (!existing) {
      throw new Error(`skill ${targetID} is not active`);
    }
  }
  const proposed = updating
    ? targetID
    : candidate.proposedSkillID?.trim() || slugify(candidate.title ?? "");
  if (!SKILL_ID_PATTERN.test(proposed)) {
    throw new Error(`invalid skill id: ${proposed || "(empty)"}`);
  }
  if (!updating) {
    if (index.skills.length >= SKILLS_MAX_ENTRIES) {
      throw new Error(`skills.json already has ${index.skills.length} entries`);
    }
    if (index.skills.some((skill) => skill.id === proposed)) {
      throw new Error(`skill ${proposed} is already active`);
    }
    if (index.skills.length + 1 > SKILL_ACTIVE_MAX.agent) {
      throw new Error(`active skill limit reached (${SKILL_ACTIVE_MAX.agent})`);
    }
  }
  const title = candidate.title?.trim() || existing?.title || proposed;
  const description = candidate.description?.trim() || existing?.description || "";
  let confirmedSimilar: string | undefined;
  if (!updating) {
    const candidateSkill = {
      id: proposed,
      title,
      description,
      ...(candidate.keywords ? { keywords: candidate.keywords } : {}),
    };
    const suggestions = index.skills
      .filter((skill) => skill.id !== proposed)
      .map((skill) => ({
        skill,
        score: skillSimilarity(candidateSkill, skill).score,
      }))
      .filter((item) => item.score >= SIMILARITY_THRESHOLD)
      .sort((left, right) => right.score - left.score);
    if (suggestions.length > 0) {
      const best = suggestions[0]!;
      if (options.confirmSimilar !== best.skill.id) {
        const lines = suggestions.map(
          (item) =>
            `- ${item.skill.id} (${item.skill.title ?? item.skill.id}, score=${item.score.toFixed(2)})`,
        );
        throw new Error(
          [
            "similar skill suggestions:",
            ...lines,
            "If they are the same skill, use merge_skills.",
            `If they are different, retry with confirmSimilar:"${best.skill.id}".`,
          ].join("\n"),
        );
      }
      confirmedSimilar = best.skill.id;
    }
  }
  const previousChars = existing
    ? Array.from(existing.title ?? "").length +
      Array.from(existing.description ?? "").length
    : 0;
  const chars =
    index.skills.reduce(
      (total, skill) =>
        total +
        Array.from(skill.title ?? "").length +
        Array.from(skill.description ?? "").length,
      0,
    ) -
    previousChars +
    Array.from(title).length +
    Array.from(description).length +
    Array.from(body).length;
  if (chars > SKILL_ACTIVE_CHARS.agent) {
    throw new Error(`active skill character limit reached (${SKILL_ACTIVE_CHARS.agent})`);
  }

  const validatedFiles = validateSkillFiles(candidate.files, body);
  if (validatedFiles.error) {
    throw new Error(`candidate ${candidate.id} has invalid skill files: ${validatedFiles.error}`);
  }
  const skillRoot = join(roleDir(root, role), "skills", proposed);
  const skillFile = join(skillRoot, "SKILL.md");
  assertProjectLocal(root, skillFile);
  await assertNoSymlinkPath(root, skillFile);
  const beforeSkill = await readText(skillFile);
  const afterSkill = skillMarkdown(candidate, body, proposed);
  const resources: Array<{ file: SkillFile; path: string; before: string | null }> = [];
  for (const file of validatedFiles.files) {
    const path = join(skillRoot, file.path);
    assertProjectLocal(root, path);
    await assertNoSymlinkPath(root, path);
    resources.push({ file, path, before: await readText(path) });
  }
  const nextEntry: SkillIndexEntry = {
    id: proposed,
    title,
    ...(description ? { description } : {}),
    path: `skills/${proposed}/SKILL.md`,
  };
  const nextSkills: SkillIndexEntry[] = updating
    ? index.skills.map((skill) => (skill.id === proposed ? nextEntry : skill))
    : [...index.skills, nextEntry];
  const afterSkills = `${JSON.stringify({ skills: nextSkills }, null, 2)}\n`;
  if (Buffer.byteLength(afterSkills) > SKILLS_FILE_MAX_BYTES) {
    throw new Error(`skills.json would exceed ${SKILLS_FILE_MAX_BYTES} bytes`);
  }

  const changes: LearningAudit["changes"] = [
    ...resources.map((resource) => ({
      path: relativePath(root, resource.path),
      before: resource.before,
      after: resource.file.content,
      beforeHash: resource.before === null ? null : sha(resource.before),
      afterHash: sha(resource.file.content),
    })),
    {
      path: relativePath(root, skillFile),
      before: beforeSkill,
      after: afterSkill,
      beforeHash: beforeSkill === null ? null : sha(beforeSkill),
      afterHash: sha(afterSkill),
    },
    {
      path: relativePath(root, index.path),
      before: index.before,
      after: afterSkills,
      beforeHash: index.before === null ? null : sha(index.before),
      afterHash: sha(afterSkills),
    },
  ];

  const written: Array<{ path: string; before: string | null }> = [];
  const candidateFile = candidateFilePath(root, role, candidate.id);
  const beforeCandidate = await readText(candidateFile);
  let candidateWritten = false;
  try {
    for (const resource of resources) {
      await writeAtomic(root, resource.path, resource.file.content);
      written.push({ path: resource.path, before: resource.before });
    }
    await writeAtomic(root, skillFile, afterSkill);
    written.push({ path: skillFile, before: beforeSkill });
    await writeAtomic(root, index.path, afterSkills);
    written.push({ path: index.path, before: index.before });

    const deviceID = await learningDeviceID(root);
    const batch = newBatchID(deviceID);
    const updatedCandidate: LearningCandidate = {
      ...candidate,
      status: "promoted",
      promotedSkillID: proposed,
      auditBatch: batch,
      updatedAt: nowIso(),
    };
    const writtenCandidate = await writeCandidate(root, role, updatedCandidate);
    candidateWritten = true;
    const afterCandidate = `${JSON.stringify(writtenCandidate, null, 2)}\n`;
    changes.push({
      path: relativePath(root, candidateFile),
      before: beforeCandidate,
      after: afterCandidate,
      beforeHash: beforeCandidate === null ? null : sha(beforeCandidate),
      afterHash: sha(afterCandidate),
    });

    const schedule = await readSchedule(root, role);
    const snapshot = scheduleSnapshot(schedule, deviceID);
    const audit: LearningAudit = {
      version: 1,
      batch,
      kind: "promote",
      agent: role,
      scope: `agent:${role}`,
      deviceID,
      trigger: "promote",
      status: "committed",
      startedAt: nowIso(),
      finishedAt: nowIso(),
      changes,
      schedule: { before: snapshot, after: snapshot },
      rejected: [],
      of: candidate.id,
      ...(confirmedSimilar
        ? { stats: { confirmedSimilar } }
        : {}),
    };
    await writeAudit(root, role, audit);
    await appendUsage(root, role, {
      kind: "skill",
      id: proposed,
      event: "promote",
    }).catch(() => undefined);
    return { candidate: candidate.id, skillID: proposed, audit: batch };
  } catch (error) {
    for (const item of written.reverse()) {
      if (item.before === null) {
        await rm(item.path, { force: true }).catch(() => undefined);
      } else {
        await writeAtomic(root, item.path, item.before).catch(() => undefined);
      }
    }
    if (candidateWritten) {
      if (beforeCandidate === null) {
        await rm(candidateFile, { force: true }).catch(() => undefined);
      } else {
        await writeAtomic(root, candidateFile, beforeCandidate).catch(() => undefined);
      }
    }
    throw error;
  }
}

export async function rejectLearningCandidate(
  root: string,
  role: string,
  id: string,
): Promise<LearningCandidate> {
  return withMemoryProjectLock(root, () =>
    rejectLearningCandidateLocked(root, role, id),
  );
}

async function rejectLearningCandidateLocked(
  root: string,
  role: string,
  id: string,
): Promise<LearningCandidate> {
  const candidate = await readCandidate(root, role, id);
  if (!candidate) throw new Error(`learning candidate ${id} not found`);
  verifyCandidateContent(candidate);
  if (candidate.status !== "draft") {
    throw new Error(`candidate ${id} is already ${candidate.status}`);
  }
  return writeCandidate(root, role, {
    ...candidate,
    status: "rejected",
    updatedAt: nowIso(),
  });
}
