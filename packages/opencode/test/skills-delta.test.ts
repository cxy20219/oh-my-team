import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  injectMemory,
  type TeamRole,
} from "../src/memory-hooks.js";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  readSnapshot,
  writeSnapshot,
  type MemorySnapshot,
} from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-skills-delta-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function ctxWith(entries: Array<{ key: string; value: string }>): Ctx {
  return {
    session: {
      instructions: {
        entry: {
          put: async (input: { key: string; value: string }) => {
            entries.push({ key: input.key, value: input.value });
          },
        },
      },
    },
  } as unknown as Ctx;
}

async function skillsFile(
  project: string,
  skills: Array<{ id: string; title: string }>,
): Promise<void> {
  await writeFile(
    join(project, ".oh-my-team", "agents", "backend", "skills.json"),
    `${JSON.stringify({
      version: 1,
      skills: skills.map((skill) => ({
        id: skill.id,
        title: skill.title,
        path: `skills/${skill.id}/SKILL.md`,
      })),
    })}\n`,
    "utf8",
  );
}

describe("skills instruction deltas", () => {
  it("writes a full catalog once, then only added/removed lines", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    await skillsFile(project, [
      { id: "alpha", title: "Alpha" },
      { id: "beta", title: "Beta" },
    ]);
    const entries: Array<{ key: string; value: string }> = [];
    const ctx = ctxWith(entries);

    await injectMemory(ctx, project, "ses_backend", role);
    const first = entries.find((entry) => entry.key.includes(".skills.backend.snapshot"));
    expect(first?.value).toContain('mode="snapshot"');
    expect(first?.value).toContain("alpha");
    expect(first?.value).toContain("beta");

    await skillsFile(project, [
      { id: "alpha", title: "Alpha" },
      { id: "gamma", title: "Gamma" },
    ]);
    await injectMemory(ctx, project, "ses_backend", role);
    const delta = entries.filter((entry) => entry.key.includes(".skills.backend.delta")).at(-1);
    expect(delta?.value).toContain('mode="delta"');
    expect(delta?.value).toContain("+ gamma: Gamma");
    expect(delta?.value).toContain("- beta: Beta");
    expect(delta?.value).not.toContain("+ alpha");
    expect(delta?.value).not.toContain("- alpha");
  });

  it("falls back to a full catalog delta for a legacy snapshot without a skill list", async () => {
    const project = await root();
    const role: TeamRole = { role: "backend", scope: { kind: "agent", role: "backend" } };
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    await skillsFile(project, [{ id: "alpha", title: "Alpha" }]);
    const entries: Array<{ key: string; value: string }> = [];
    const ctx = ctxWith(entries);
    await injectMemory(ctx, project, "ses_backend", role);

    const snapshot = (await readSnapshot(project, "ses_backend"))!;
    const legacy = { ...snapshot };
    delete (legacy as { skills?: unknown }).skills;
    await writeSnapshot(project, "ses_backend", legacy as MemorySnapshot);

    // No skill change: write the list back without a host delta.
    const putsBefore = entries.length;
    await injectMemory(ctx, project, "ses_backend", role);
    expect(entries.length).toBe(putsBefore);
    expect((await readSnapshot(project, "ses_backend") as { skills?: unknown[] }).skills).toHaveLength(1);

    const secondLegacy = { ...(await readSnapshot(project, "ses_backend"))! };
    delete (secondLegacy as { skills?: unknown }).skills;
    await writeSnapshot(project, "ses_backend", secondLegacy as MemorySnapshot);

    await skillsFile(project, [
      { id: "alpha", title: "Alpha" },
      { id: "gamma", title: "Gamma" },
    ]);
    await injectMemory(ctx, project, "ses_backend", role);
    const delta = entries.filter((entry) => entry.key.includes(".skills.backend.delta")).at(-1);
    expect(delta?.value).toContain('mode="delta"');
    // Legacy fallback sends the whole current catalog once.
    expect(delta?.value).toContain("- alpha: Alpha");
    expect(delta?.value).toContain("- gamma: Gamma");

    const next = await readSnapshot(project, "ses_backend");
    expect((next as { skills?: unknown[] } | undefined)?.skills).toHaveLength(2);
  });
});
