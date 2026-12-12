import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultBasePrompt } from "../src/prompts.js";
import { promptManifestPath, syncRuntimePrompts } from "../src/prompt-sync.js";

const roots: string[] = [];

async function project(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-prompt-sync-"));
  roots.push(value);
  return value;
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("runtime prompt sync", () => {
  it("creates managed prompts and a manifest", async () => {
    const root = await project();
    const result = await syncRuntimePrompts(root);
    expect(result.updated).toContain("base");
    expect(result.updated).toContain("chief");
    const base = await readFile(join(root, ".oh-my-team", "agents", "base.md"), "utf8");
    expect(base).toBe(defaultBasePrompt());
    const manifest = JSON.parse(await readFile(promptManifestPath(root), "utf8"));
    expect(manifest.version).toBe(1);
    expect(manifest.defaults.base).toBe(hash(defaultBasePrompt()));
  });

  it("updates an unmodified default and preserves a custom file", async () => {
    const root = await project();
    await syncRuntimePrompts(root);
    const manifest = JSON.parse(await readFile(promptManifestPath(root), "utf8"));
    const basePath = join(root, ".oh-my-team", "agents", "base.md");

    const old = "old default\n";
    await writeFile(basePath, old, "utf8");
    manifest.defaults.base = hash(old);
    await writeFile(promptManifestPath(root), JSON.stringify(manifest), "utf8");
    await syncRuntimePrompts(root);
    expect(await readFile(basePath, "utf8")).toBe(defaultBasePrompt());

    const custom = "my custom base\n";
    await writeFile(basePath, custom, "utf8");
    const next = JSON.parse(await readFile(promptManifestPath(root), "utf8"));
    next.defaults.base = hash("another default\n");
    await writeFile(promptManifestPath(root), JSON.stringify(next), "utf8");
    const result = await syncRuntimePrompts(root);
    expect(result.preserved).toContain("base");
    expect(await readFile(basePath, "utf8")).toBe(custom);
  });

  it("migrates a legacy marker even when a manifest exists", async () => {
    const root = await project();
    await syncRuntimePrompts(root);
    const basePath = join(root, ".oh-my-team", "agents", "base.md");
    await writeFile(basePath, "old: 单次 shell 输出目标 ≤200 行或 8K chars\n", "utf8");
    const result = await syncRuntimePrompts(root);
    expect(result.updated).toContain("base");
    expect(await readFile(basePath, "utf8")).toBe(defaultBasePrompt());
  });

  it("migrates a known legacy vault prompt without a manifest", async () => {
    const root = await project();
    const agents = join(root, ".oh-my-team", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, "base.md"), "old: use vault_shell\n", "utf8");
    const result = await syncRuntimePrompts(root);
    expect(result.updated).toContain("base");
    expect(await readFile(join(agents, "base.md"), "utf8")).toBe(defaultBasePrompt());
  });
});
