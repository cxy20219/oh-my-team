import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  listSkills,
  memoryPaths,
  recoverPending,
  mutateMemory,
  readBatches,
  readEntries,
  readQueue,
  readSkill,
  recallMemory,
  undoTidy,
  writeMemory,
} from "../src/memory-store.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-memory-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("memory store", () => {
  it("bootstraps team, chief and role workspaces", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    const paths = memoryPaths(project);
    expect(await readFile(paths.team, "utf8")).toContain("# Team Memory");
    expect(await readFile(join(project, ".oh-my-team", "agents", "chief", "memory.md"), "utf8")).toContain("chief");
    expect(await readFile(join(project, ".oh-my-team", "agents", "backend", "memory.md"), "utf8")).toContain("backend");
    expect(await readFile(join(project, ".oh-my-team", "agents", "backend", "prompt.md"), "utf8")).toContain(
      "角色提示词：后端开发",
    );
    expect(await readFile(join(project, ".oh-my-team", "agents", "chief", "prompt.md"), "utf8")).toContain(
      "你是 Chief",
    );
    expect(await readFile(paths.journal, "utf8")).toBe("");
  });

  it("keeps a user-edited agent prompt unless explicitly overridden", async () => {
    const project = await root();
    await ensureAgentWorkspace(project, "backend");
    const file = join(project, ".oh-my-team", "agents", "backend", "prompt.md");
    await writeFile(file, "# custom prompt\n", "utf8");

    await ensureAgentWorkspace(project, "backend");
    expect(await readFile(file, "utf8")).toBe("# custom prompt\n");

    await ensureAgentWorkspace(project, "backend", "# task override\n");
    expect(await readFile(file, "utf8")).toBe("# task override\n");
  });

  it("writes entries, revisions and journal", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const first = await mutateMemory(
      project,
      { kind: "agent", role: "backend" },
      () => ({ ops: [{ op: "add", text: "use pnpm" }], reason: "remember" }),
      "backend",
    );
    expect(first.revision).toBe(1);
    expect(first.entries).toHaveLength(1);
    const entries = await readEntries(project, { kind: "agent", role: "backend" });
    expect(entries[0]?.text).toBe("use pnpm");
    const journal = await readFile(memoryPaths(project).journal, "utf8");
    expect(journal).toContain('"by":"backend"');
  });

  it("archives oldest unpinned entries on overflow and queues maintenance", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    await mutateMemory(
      project,
      scope,
      () => ({
        ops: Array.from({ length: 40 }, (_, i) => ({
          op: "add" as const,
          text: `fact-${i}-${"x".repeat(40)}`,
        })),
        reason: "remember",
      }),
      "backend",
    );
    const entries = await readEntries(project, scope);
    const used = entries.reduce((sum, entry) => sum + Array.from(entry.text).length, 0);
    expect(used).toBeLessThanOrEqual(1000);
    const archive = await recallMemory(project, scope);
    expect(archive.archive.length).toBeGreaterThan(0);
    const queue = await readQueue(project);
    expect(queue.some((item) => item.reason === "overflow")).toBe(true);
  });

  it("refuses memory containing git conflict markers", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await writeFile(
      join(project, ".oh-my-team", "memory", "team.md"),
      "# Team Memory\n\n<<<<<<< HEAD\n- ours\n=======\n- theirs\n>>>>>>> other\n",
    );
    await expect(readEntries(project, { kind: "team" })).rejects.toThrow("conflict markers");
  });

  it("recovers an interrupted memory write", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const paths = memoryPaths(project);
    const target = join(project, ".oh-my-team", "agents", "backend", "memory.md");
    await ensureAgentWorkspace(project, "backend");
    await writeFile(
      paths.pending,
      JSON.stringify({ path: target, after: "# Agent Memory: backend\n\n- recovered [id: r1]\n" }),
    );
    await recoverPending(project);
    expect(await readFile(target, "utf8")).toContain("recovered");
    await expect(readFile(paths.pending, "utf8")).rejects.toThrow();
  });

  it("undoes a tidy batch when the file still matches", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const kept = { id: "keep", text: "keep", source: "agent", added: "2026-01-01T00:00:00.000Z", pinned: false };
    const removed = { id: "gone", text: "gone", source: "agent", added: "2026-01-02T00:00:00.000Z", pinned: false };
    await writeMemory(project, scope, [kept], {
      by: "chief",
      op: "tidy",
      before: [kept, removed],
      removed: [removed],
    });
    expect(await readBatches(project, scope)).toHaveLength(1);
    await undoTidy(project, scope);
    expect((await readEntries(project, scope)).map((entry) => entry.id).sort()).toEqual(["gone", "keep"]);
  });

  it("reads only the agent's own skills", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      JSON.stringify({ skills: [{ id: "api", title: "API", path: "skills/api/SKILL.md" }] }),
    );
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(project, ".oh-my-team", "agents", "backend", "skills", "api"), { recursive: true });
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills", "api", "SKILL.md"),
      "# API\n",
    );
    expect((await listSkills(project, "backend"))[0]?.id).toBe("api");
    expect((await readSkill(project, "backend", "api"))?.content).toContain("API");
    expect(await readSkill(project, "frontend", "api")).toBeUndefined();
  });
});
