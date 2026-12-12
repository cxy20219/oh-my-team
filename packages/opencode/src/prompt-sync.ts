import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertProjectLocal, DEFAULT_ROLE_TEMPLATES } from "@oh-my-team/core";
import { CHIEF_SYSTEM } from "./chief-prompt.js";
import {
  defaultBasePrompt,
  defaultRolePrompt,
  defaultTeamRules,
} from "./prompts.js";
import { assertNoSymlinkPath } from "./skill-files.js";

export interface PromptSyncResult {
  updated: string[];
  preserved: string[];
  unchanged: string[];
}

const MANIFEST = ".prompt-sync.json";

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}



interface Manifest {
  version: 1;
  defaults: Record<string, string>;
}

async function readManifest(path: string): Promise<Manifest | undefined> {
  const text = await readText(path);
  if (!text) return undefined;
  try {
    const value = JSON.parse(text) as Partial<Manifest>;
    if (value.version !== 1 || !value.defaults || typeof value.defaults !== "object") {
      return undefined;
    }
    return value as Manifest;
  } catch {
    return undefined;
  }
}

async function writeAtomic(root: string, path: string, content: string): Promise<void> {
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Sync managed runtime prompts with the plugin defaults.
 *
 * A file is updated only when it still matches the default recorded in the
 * manifest. Customized or unknown files are preserved; no substring heuristic
 * is allowed to overwrite them.
 */
export async function syncRuntimePrompts(root: string): Promise<PromptSyncResult> {
  const agentsDir = join(root, ".oh-my-team", "agents");
  assertProjectLocal(root, agentsDir);
  await assertNoSymlinkPath(root, agentsDir);
  await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  const manifestPath = join(agentsDir, MANIFEST);
  assertProjectLocal(root, manifestPath);
  await assertNoSymlinkPath(root, manifestPath);
  const manifest = await readManifest(manifestPath);
  const defaults: Record<string, string> = {};
  const updated: string[] = [];
  const preserved: string[] = [];
  const unchanged: string[] = [];

  const targets: Array<{ key: string; path: string; content: string }> = [
    { key: "base", path: join(agentsDir, "base.md"), content: defaultBasePrompt() },
    { key: "teamRules", path: join(agentsDir, "team-rules.md"), content: defaultTeamRules() },
    {
      key: "chief",
      path: join(agentsDir, "chief", "prompt.md"),
      content: `${CHIEF_SYSTEM.trim()}\n`,
    },
  ];

  const entries = await readdir(agentsDir, { withFileTypes: true }).catch(() => []);
  const standard = new Set(DEFAULT_ROLE_TEMPLATES.map((template) => template.role));
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !standard.has(entry.name)) continue;
    targets.push({
      key: `role:${entry.name}`,
      path: join(agentsDir, entry.name, "prompt.md"),
      content: defaultRolePrompt(entry.name),
    });
  }

  for (const target of targets) {
    assertProjectLocal(root, target.path);
    await assertNoSymlinkPath(root, target.path);
    const current = await readText(target.path);
    const defaultHash = hash(target.content);
    const currentHash = current === undefined ? undefined : hash(current);
    defaults[target.key] = defaultHash;

    if (current === undefined) {
      await writeAtomic(root, target.path, target.content);
      updated.push(target.key);
      continue;
    }
    if (current === target.content) {
      unchanged.push(target.key);
      continue;
    }

    const lastDefault = manifest?.defaults[target.key];
    if (lastDefault !== undefined && currentHash === lastDefault) {
      await writeAtomic(root, target.path, target.content);
      updated.push(target.key);
      continue;
    }
    preserved.push(target.key);
  }

  const next: Manifest = { version: 1, defaults };
  const manifestText = `${JSON.stringify(next, null, 2)}\n`;
  // Setup and compaction both sync; skip the atomic write when nothing moved.
  if ((await readText(manifestPath)) !== manifestText) {
    await writeAtomic(root, manifestPath, manifestText);
  }
  return { updated, preserved, unchanged };
}

export function promptManifestPath(root: string): string {
  return join(root, ".oh-my-team", "agents", MANIFEST);
}
