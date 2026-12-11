import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureAgentWorkspace, ensureProjectWorkspace } from "../src/memory-store.js";
import { appendUsage, readUsage } from "../src/learning-usage.js";
import { curateLearning, maybeRunWeeklyCurator } from "../src/learning-curate.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-link-"));
  roots.push(value);
  return value;
}

async function project(): Promise<string> {
  const value = await root();
  await ensureProjectWorkspace(value, "main");
  await ensureAgentWorkspace(value, "backend");
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("learning path symlink containment", () => {
  it("rejects a symlinked usage.jsonl without writing outside", async () => {
    const projectRoot = await project();
    const outside = await root();
    const outsideFile = join(outside, "usage.jsonl");
    await writeFile(outsideFile, "outside\n");
    const learning = join(projectRoot, ".oh-my-team", "agents", "backend", "learning");
    await mkdir(learning, { recursive: true });
    await symlink(outsideFile, join(learning, "usage.jsonl"));

    await expect(
      appendUsage(projectRoot, "backend", { kind: "skill", id: "demo", event: "read" }),
    ).rejects.toThrow(/symbolic link|escapes/);
    await expect(readUsage(projectRoot, "backend")).rejects.toThrow(/symbolic link|escapes/);
    expect(await readFile(outsideFile, "utf8")).toBe("outside\n");
  });

  it("rejects a symlinked learning directory", async () => {
    const projectRoot = await project();
    const outside = await root();
    const learning = join(projectRoot, ".oh-my-team", "agents", "backend", "learning");
    await symlink(outside, learning);
    await expect(
      appendUsage(projectRoot, "backend", { kind: "skill", id: "demo", event: "read" }),
    ).rejects.toThrow(/symbolic link|escapes/);
    expect(await readFile(join(outside, "usage.jsonl"), "utf8").catch(() => "")).toBe("");
  });

  it("rejects a symlinked runtime directory for the weekly curator", async () => {
    const projectRoot = await project();
    const outside = await root();
    const runtime = join(projectRoot, ".oh-my-team", "runtime");
    await symlink(outside, runtime);
    expect(await maybeRunWeeklyCurator(projectRoot, Date.now())).toBe(false);
    expect(await readFile(join(outside, "curator.json"), "utf8").catch(() => "")).toBe("");
  });

  it("does not append curator logs through symlinked files", async () => {
    const projectRoot = await project();
    const outside = await root();
    const learning = join(projectRoot, ".oh-my-team", "agents", "backend", "learning");
    await mkdir(learning, { recursive: true });
    await mkdir(join(projectRoot, ".oh-my-team", "agents", "backend", "skills", "bad"), {
      recursive: true,
    });
    await writeFile(
      join(learning, "usage.jsonl"),
      Array.from({ length: 3 }, () =>
        JSON.stringify({
          version: 1,
          at: new Date().toISOString(),
          role: "backend",
          kind: "skill",
          id: "bad",
          event: "failure",
        }),
      ).join("\n") + "\n",
    );
    const regression = join(outside, "regression.jsonl");
    const curator = join(outside, "curator.jsonl");
    await writeFile(regression, "outside-regression\n");
    await writeFile(curator, "outside-curator\n");
    await symlink(regression, join(learning, "regression.jsonl"));
    await symlink(curator, join(learning, "curator.jsonl"));
    await writeFile(
      join(projectRoot, ".oh-my-team", "agents", "backend", "skills.json"),
      JSON.stringify({ skills: [{ id: "bad", title: "Bad", path: "skills/bad/SKILL.md" }] }),
    );

    await curateLearning(projectRoot, Date.now());
    expect(await readFile(regression, "utf8")).toBe("outside-regression\n");
    expect(await readFile(curator, "utf8")).toBe("outside-curator\n");
  });
});
