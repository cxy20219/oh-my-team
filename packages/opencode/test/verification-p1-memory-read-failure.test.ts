import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureProjectWorkspace,
  memoryPaths,
  mutateMemory,
  readEntries,
} from "../src/memory-store.js";

const readGate = vi.hoisted(() => ({ path: undefined as string | undefined }));

// Simulate a transient OS-level read failure (EIO) without relying on file
// permissions, so the regression check also works in root/container CI.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (readGate.path && String(args[0]) === readGate.path) {
        const error = new Error("simulated EIO") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
      return actual.readFile(...args);
    },
  };
});

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-memory-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  readGate.path = undefined;
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("P1-4 verification: memory read failures", () => {
  it("treats a missing memory file as empty", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await rm(memoryPaths(project).team, { force: true });

    await expect(readEntries(project, { kind: "team" })).resolves.toEqual([]);
  });

  it("aborts mutateMemory on a non-ENOENT read error and preserves the old file", async () => {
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
    expect(before).toContain("keep this fact");

    readGate.path = file;
    try {
      await expect(readEntries(project, scope)).rejects.toMatchObject({ code: "EIO" });
      await expect(
        mutateMemory(
          project,
          scope,
          () => ({ ops: [{ op: "add", text: "must not be written" }], reason: "remember" }),
          "chief",
        ),
      ).rejects.toMatchObject({ code: "EIO" });
    } finally {
      readGate.path = undefined;
    }

    expect(await readFile(file, "utf8")).toBe(before);
    const entries = await readEntries(project, scope);
    expect(entries.some((entry) => entry.text.includes("keep this fact"))).toBe(true);
    expect(entries.some((entry) => entry.text.includes("must not be written"))).toBe(false);
  });
});
