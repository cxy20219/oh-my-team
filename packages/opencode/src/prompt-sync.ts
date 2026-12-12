import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEFAULT_ROLE_TEMPLATES } from "@oh-my-team/core";
import { CHIEF_SYSTEM } from "./chief-prompt.js";
import {
  defaultBasePrompt,
  defaultRolePrompt,
  defaultTeamRules,
} from "./prompts.js";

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

function legacyDefault(key: string, text: string): boolean {
  if (key === "base") {
    return (
      text.includes("vault_shell") ||
      text.includes("vault_request") ||
      text.includes("team_wait") ||
      text.includes("单次 shell 输出目标 ≤200 行或 8K chars") ||
      text.includes("大范围搜索先用 `rg -l`")
    );
  }
  if (key === "chief") {
    return (
      text.includes("vault_request") ||
      text.includes("vault_unlock") ||
      text.includes("vault_shell") ||
      text.includes("team_wait") ||
      (!text.includes("## 等待与委派") && text.includes("## 隐私与密钥"))
    );
  }
  return false;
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

/**
 * Sync managed runtime prompts with the plugin defaults.
 *
 * A file is updated only when it still matches the default recorded in the
 * manifest (or is a known legacy vault prompt). Customized files are preserved.
 */
export async function syncRuntimePrompts(root: string): Promise<PromptSyncResult> {
  const agentsDir = join(root, ".oh-my-team", "agents");
  await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  const manifestPath = join(agentsDir, MANIFEST);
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
    const current = await readText(target.path);
    const defaultHash = hash(target.content);
    const currentHash = current === undefined ? undefined : hash(current);
    defaults[target.key] = defaultHash;

    if (current === undefined) {
      await mkdir(dirname(target.path), { recursive: true, mode: 0o700 });
      await writeFile(target.path, target.content, { encoding: "utf8", mode: 0o600 });
      updated.push(target.key);
      continue;
    }
    if (current === target.content) {
      unchanged.push(target.key);
      continue;
    }

    const lastDefault = manifest?.defaults[target.key];
    const unmodified = lastDefault !== undefined && currentHash === lastDefault;
    const legacy = legacyDefault(target.key, current);
    if (unmodified || legacy) {
      await writeFile(target.path, target.content, { encoding: "utf8", mode: 0o600 });
      updated.push(target.key);
      continue;
    }
    preserved.push(target.key);
  }

  const next: Manifest = { version: 1, defaults };
  await writeFile(manifestPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return { updated, preserved, unchanged };
}

export function promptManifestPath(root: string): string {
  return join(root, ".oh-my-team", "agents", MANIFEST);
}

export function promptManifestExists(root: string): boolean {
  return existsSync(promptManifestPath(root));
}
