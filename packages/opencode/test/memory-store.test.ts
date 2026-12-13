import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
import { flushLogs, logFile } from "../src/logger.js";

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
      "角色：后端开发",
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

  it("refuses secret-like memory text", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };

    await expect(
      mutateMemory(
        project,
        scope,
        () => ({
          ops: [{ op: "add", text: "password: hunter2" }],
          reason: "remember",
        }),
        "backend",
      ),
    ).rejects.toThrow(/secret/i);

    expect(await readEntries(project, scope)).toHaveLength(0);
  });

  it("moves the oldest entries to earlier topics on overflow instead of archiving", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const result = await mutateMemory(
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
    expect(result.removed).toEqual([]);
    expect(result.moved.length).toBeGreaterThan(0);
    expect(result.deduped).toBe(0);
    const entries = await readEntries(project, scope);
    const resident = entries.filter((entry) => !entry.topic);
    expect(resident.reduce((sum, entry) => sum + Array.from(entry.text).length, 0)).toBeLessThanOrEqual(1000);
    expect(entries.filter((entry) => entry.topic === "earlier").length).toBeGreaterThan(0);
    expect((await recallMemory(project, scope)).archive).toEqual([]);
    expect((await readQueue(project)).some((item) => item.reason === "overflow")).toBe(false);
  });

  it("archives only when earlier topics are full", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    await mutateMemory(
      project,
      scope,
      () => ({
        ops: [{ op: "add", text: `old:${"x".repeat(596)}` }],
        reason: "seed",
      }),
      "backend",
    );
    await mutateMemory(
      project,
      scope,
      () => ({
        ops: Array.from({ length: 24 }, (_, i) => ({
          op: "add" as const,
          text: "t".repeat(2_000),
          topic: `bulk-${i}`,
        })),
        reason: "seed-topics",
      }),
      "backend",
    );
    const result = await mutateMemory(
      project,
      scope,
      () => ({ ops: [{ op: "add", text: `new:${"n".repeat(596)}` }], reason: "apply" }),
      "backend",
    );
    expect(result.moved).toEqual([]);
    expect(result.removed).toHaveLength(1);
    const entries = await readEntries(project, scope);
    const resident = entries.filter((entry) => !entry.topic);
    expect(resident).toHaveLength(1);
    expect(resident[0]?.text.startsWith("new:")).toBe(true);
    expect((await recallMemory(project, scope)).archive.some((item) => item.text.startsWith("old:"))).toBe(true);
    expect((await readQueue(project)).some((item) => item.reason === "overflow")).toBe(true);
  });

  it("rejects pinned-only overflow and queues maintenance first", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    await mutateMemory(
      project,
      scope,
      () => ({
        ops: [{ op: "add", text: "p".repeat(900), pinned: true }],
        reason: "seed",
      }),
      "backend",
    );
    await expect(
      mutateMemory(
        project,
        scope,
        () => ({
          ops: [{ op: "add", text: "q".repeat(900), pinned: true }],
          reason: "apply",
        }),
        "backend",
      ),
    ).rejects.toThrow(/memory exceeds 1000 characters.*memory_tidy/);
    expect((await readQueue(project)).some((item) => item.reason === "overflow")).toBe(true);
    expect(await readEntries(project, scope)).toHaveLength(1);
  });

  it("soft-archives forgotten entries with a reason and timestamp", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const added = await mutateMemory(
      project,
      scope,
      () => ({ ops: [{ op: "add", text: "forget me" }], reason: "remember" }),
      "backend",
    );
    const id = added.entries[0]!.id;
    await mutateMemory(
      project,
      scope,
      () => ({ ops: [{ op: "remove", id }], reason: "forget" }),
      "backend",
    );
    expect(await readEntries(project, scope)).toEqual([]);
    const recalled = await recallMemory(project, scope);
    const archived = recalled.archive.find((entry) => entry.id === id);
    expect(archived?.text).toBe("forget me");
    expect(archived?.reason).toBe("forget");
    expect(typeof archived?.archivedAt).toBe("string");
    const journal = (await readFile(memoryPaths(project).journal, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { retired?: string[]; retiredCount?: number });
    const last = journal.at(-1)!;
    expect(last.retired).toEqual([id]);
    expect(last.retiredCount).toBe(1);
  });

  it("soft-archives the old text when an entry is updated", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const added = await mutateMemory(
      project,
      scope,
      () => ({ ops: [{ op: "add", text: "old text" }], reason: "remember" }),
      "backend",
    );
    const id = added.entries[0]!.id;
    await mutateMemory(
      project,
      scope,
      () => ({
        ops: [{ op: "update", id, text: "new text" }],
        reason: "apply",
      }),
      "backend",
    );
    expect((await readEntries(project, scope))[0]?.text).toBe("new text");
    const archived = (await recallMemory(project, scope)).archive.filter(
      (entry) => entry.id === id,
    );
    expect(archived).toHaveLength(1);
    expect(archived[0]?.text).toBe("old text");
    expect(archived[0]?.reason).toBe("apply");
  });

  it("archives tidy removals and merges once and still undoes the batch", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const before = await mutateMemory(
      project,
      scope,
      () => ({
        ops: [
          { op: "add", text: "merge a" },
          { op: "add", text: "merge b" },
          { op: "add", text: "remove c" },
        ],
        reason: "remember",
      }),
      "backend",
    );
    const [a, b, c] = before.entries;
    await mutateMemory(
      project,
      scope,
      () => ({
        ops: [
          { op: "update", id: a!.id, text: "merged a+b" },
          { op: "remove", id: b!.id },
          { op: "remove", id: c!.id },
        ],
        reason: "tidy",
      }),
      "backend",
    );
    expect((await readEntries(project, scope)).map((entry) => entry.text)).toEqual([
      "merged a+b",
    ]);
    const archive = (await recallMemory(project, scope)).archive;
    expect(archive.map((entry) => entry.text).sort()).toEqual([
      "merge a",
      "merge b",
      "remove c",
    ]);
    expect(archive.every((entry) => entry.reason === "tidy")).toBe(true);

    const batches = await readBatches(project, scope);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.retired?.map((entry) => entry.id).sort()).toEqual(
      [a!.id, b!.id, c!.id].sort(),
    );
    expect(batches[0]?.retiredCount).toBe(3);
    await undoTidy(project, scope);
    expect((await readEntries(project, scope)).map((entry) => entry.text).sort()).toEqual([
      "merge a",
      "merge b",
      "remove c",
    ]);
  });

  it("does not archive an entry twice when it is removed and overflows", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const entries = ["gone a", "gone b"].map((text, index) => ({
      id: `gone-${index}`,
      text,
      source: "agent",
      added: `2026-01-0${index + 1}T00:00:00.000Z`,
      pinned: false,
    }));
    await writeMemory(project, scope, [], {
      by: "backend",
      op: "overflow",
      before: entries,
      removed: entries,
      reason: "overflow",
    });
    const archive = (await recallMemory(project, scope)).archive;
    expect(archive.map((entry) => entry.id).sort()).toEqual(["gone-0", "gone-1"]);
  });

  it("does not archive pinned-only changes or auto-remove pinned entries", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const added = await mutateMemory(
      project,
      scope,
      () => ({ ops: [{ op: "add", text: "keep pinned" }], reason: "remember" }),
      "backend",
    );
    const id = added.entries[0]!.id;
    await mutateMemory(
      project,
      scope,
      () => ({ ops: [{ op: "update", id, pinned: true }], reason: "apply" }),
      "backend",
    );
    expect((await recallMemory(project, scope)).archive).toEqual([]);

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
    const live = await readEntries(project, scope);
    expect(live.some((entry) => entry.id === id && entry.text === "keep pinned")).toBe(true);
    expect((await recallMemory(project, scope)).archive.some((entry) => entry.id === id)).toBe(
      false,
    );
  });

  it("aborts without changing memory when the archive cannot be written", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    const added = await mutateMemory(
      project,
      scope,
      () => ({ ops: [{ op: "add", text: "must survive" }], reason: "remember" }),
      "backend",
    );
    const id = added.entries[0]!.id;
    const archiveDir = join(project, ".oh-my-team", "agents", "backend", "archive");
    await mkdir(archiveDir, { recursive: true });
    await mkdir(join(archiveDir, `${new Date().toISOString().slice(0, 10)}.jsonl`));

    await expect(
      mutateMemory(
        project,
        scope,
        () => ({ ops: [{ op: "remove", id }], reason: "forget" }),
        "backend",
      ),
    ).rejects.toThrow();
    expect((await readEntries(project, scope)).map((entry) => entry.text)).toEqual([
      "must survive",
    ]);
    await expect(readFile(memoryPaths(project).pending, "utf8")).rejects.toThrow();
  });

  it("rejects writes past the topic count limit without changing memory", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "agent" as const, role: "backend" };
    await expect(
      mutateMemory(
        project,
        scope,
        () => ({
          ops: Array.from({ length: 41 }, (_, i) => ({
            op: "add" as const,
            text: `fact ${i}`,
            topic: `topic-${i}`,
          })),
          reason: "apply",
        }),
        "backend",
      ),
    ).rejects.toThrow(/exceed 40 topics/);
    expect(await readEntries(project, scope)).toEqual([]);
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

  it("refuses to overwrite memory with a non-ENOENT read failure (P1-4)", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const scope = { kind: "team" as const };
    const file = memoryPaths(project).team;
    await mutateMemory(
      project,
      scope,
      () => ({ ops: [{ op: "add", text: "keep this fact" }], reason: "remember" }),
      "chief",
    );
    const before = await readFile(file, "utf8");

    // Parse/validation failures must abort the write instead of writing an
    // empty base plus only the new entry.
    await writeFile(
      file,
      `${before}\n<<<<<<< HEAD\n- ours\n=======\n- theirs\n>>>>>>> other\n`,
      "utf8",
    );
    await expect(
      mutateMemory(
        project,
        scope,
        () => ({ ops: [{ op: "add", text: "new fact" }], reason: "remember" }),
        "chief",
      ),
    ).rejects.toThrow("conflict markers");
    expect(await readFile(file, "utf8")).toContain("keep this fact");
    expect(await readFile(file, "utf8")).not.toContain("new fact");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the old memory when the file cannot be read (P1-4)",
    async () => {
      const project = await root();
      await ensureProjectWorkspace(project, "main");
      const scope = { kind: "team" as const };
      const file = memoryPaths(project).team;
      await mutateMemory(
        project,
        scope,
        () => ({ ops: [{ op: "add", text: "keep this fact" }], reason: "remember" }),
        "chief",
      );
      const before = await readFile(file, "utf8");

      await chmod(file, 0o000);
      try {
        await expect(
          mutateMemory(
            project,
            scope,
            () => ({ ops: [{ op: "add", text: "lost fact" }], reason: "remember" }),
            "chief",
          ),
        ).rejects.toThrow();
        await expect(readEntries(project, scope)).rejects.toThrow();
      } finally {
        await chmod(file, 0o600);
      }
      expect(await readFile(file, "utf8")).toBe(before);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects agent writes through a symlinked role directory (SEC-05)",
    async () => {
      const project = await root();
      const outside = await root();
      await ensureProjectWorkspace(project, "main");
      const agents = join(project, ".oh-my-team", "agents");
      await mkdir(agents, { recursive: true });
      await symlink(outside, join(agents, "backend"), "dir");

      await expect(ensureAgentWorkspace(project, "backend")).rejects.toThrow(
        /symbolic link|escapes project root/,
      );
      expect(existsSync(join(outside, "memory.md"))).toBe(false);
    },
  );

  it("does not log a rejection when no pending write exists", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await recoverPending(project);
    await flushLogs(project);
    const text = await readFile(logFile(project), "utf8").catch(() => "");
    expect(text).not.toContain("memory pending rejected");
  });

  it("recovers an interrupted memory write with a validated pending record", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const paths = memoryPaths(project);
    const target = join(project, ".oh-my-team", "agents", "backend", "memory.md");
    await ensureAgentWorkspace(project, "backend");
    const before = "# Agent Memory: backend\n";
    const after = "# Agent Memory: backend\n\n- recovered [id: r1]\n";
    await writeFile(target, before);
    const hash = (value: string) =>
      `sha256:${createHash("sha256").update(value).digest("hex")}`;
    await writeFile(
      paths.pending,
      JSON.stringify({
        path: target,
        scope: "agent:backend",
        before,
        after,
        beforeHash: hash(before),
        afterHash: hash(after),
        size: Buffer.byteLength(after),
      }),
    );
    await recoverPending(project);
    expect(await readFile(target, "utf8")).toContain("recovered");
    await expect(readFile(paths.pending, "utf8")).rejects.toThrow();
  });

  it("rejects forged pending paths, relative paths and invalid scopes", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const paths = memoryPaths(project);
    const target = join(project, ".oh-my-team", "agents", "backend", "memory.md");
    await ensureAgentWorkspace(project, "backend");
    const before = "# Agent Memory: backend\n";
    const after = "# Agent Security Test\n";
    await writeFile(target, before);
    const hash = (value: string) =>
      `sha256:${createHash("sha256").update(value).digest("hex")}`;

    const readme = join(project, "README.md");
    const source = join(project, "src", "index.ts");
    await mkdir(join(project, "src"), { recursive: true });
    const cases = [
      { pendingPath: readme, file: readme, scope: "agent:backend" },
      { pendingPath: source, file: source, scope: "agent:backend" },
      { pendingPath: join(project, ".oh-my-team", "project.json"), file: join(project, ".oh-my-team", "project.json"), scope: "agent:backend" },
      { pendingPath: join(project, ".oh-my-team", "state.json"), file: join(project, ".oh-my-team", "state.json"), scope: "agent:backend" },
      { pendingPath: "README.md", file: readme, scope: "agent:backend" },
      { pendingPath: target, file: target, scope: "agent:../outside" },
      { pendingPath: target, file: target, scope: "agent:" },
    ];
    for (const record of cases) {
      await writeFile(record.file, "# Original\n");
      await writeFile(
        paths.pending,
        JSON.stringify({
          path: record.pendingPath,
          scope: record.scope,
          before,
          after,
          beforeHash: hash(before),
          afterHash: hash(after),
          size: Buffer.byteLength(after),
        }),
      );
      await recoverPending(project);
      expect(await readFile(record.file, "utf8")).toBe("# Original\n");
      await expect(readFile(paths.pending, "utf8")).rejects.toThrow();
    }
  });

  it("rejects symlinked pending targets without writing outside", async () => {
    const project = await root();
    const outside = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    const target = join(project, ".oh-my-team", "agents", "backend", "memory.md");
    const outsideFile = join(outside, "memory.md");
    await writeFile(outsideFile, "# Outside\n");
    await rm(target, { force: true });
    await symlink(outsideFile, target);
    const after = "# Pwned\n";
    await writeFile(
      memoryPaths(project).pending,
      JSON.stringify({
        path: target,
        scope: "agent:backend",
        before: "# Outside\n",
        after,
        beforeHash: `sha256:${createHash("sha256").update("# Outside\n").digest("hex")}`,
        afterHash: `sha256:${createHash("sha256").update(after).digest("hex")}`,
        size: Buffer.byteLength(after),
      }),
    );
    await recoverPending(project);
    expect(await readFile(outsideFile, "utf8")).toBe("# Outside\n");
    await expect(readFile(memoryPaths(project).pending, "utf8")).rejects.toThrow();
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
    await mkdir(join(project, ".oh-my-team", "agents", "backend", "skills", "api"), { recursive: true });
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills", "api", "SKILL.md"),
      "# API\n",
    );
    expect((await listSkills(project, "backend"))[0]?.id).toBe("api");
    expect((await readSkill(project, "backend", "api"))?.content).toContain("API");
    expect(await readSkill(project, "frontend", "api")).toBeUndefined();
  });

  it("reads skill resources by relative path and rejects escapes", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await ensureAgentWorkspace(project, "backend");
    const skillDir = join(project, ".oh-my-team", "agents", "backend", "skills", "api");
    await mkdir(join(skillDir, "references"), { recursive: true });
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# API\n\nRead [notes](references/notes.md).\n");
    await writeFile(join(skillDir, "references", "notes.md"), "# Notes\n\nStable cursor.\n");
    await writeFile(join(skillDir, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      JSON.stringify({ skills: [{ id: "api", title: "API", path: "skills/api/SKILL.md" }] }),
    );

    const defaultRead = await readSkill(project, "backend", "api");
    expect(defaultRead?.path).toBe("SKILL.md");
    expect(defaultRead?.content).toContain("API");
    const note = await readSkill(project, "backend", "api", "references/notes.md");
    expect(note?.path).toBe("references/notes.md");
    expect(note?.content).toContain("Stable cursor");
    expect(await readSkill(project, "backend", "api", "../secret.md")).toBeUndefined();
    expect(await readSkill(project, "backend", "api", "references/../SKILL.md")).toBeUndefined();
    expect(await readSkill(project, "backend", "api", "/etc/passwd")).toBeUndefined();
    expect(await readSkill(project, "backend", "api", "references/.hidden.md")).toBeUndefined();
  });
});
