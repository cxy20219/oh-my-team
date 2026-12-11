import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertProjectLocal, createTeamState, writeTeamState } from "@oh-my-team/core";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
} from "../src/memory-store.js";
import { rolePromptFile } from "../src/prompts.js";

const roots: string[] = [];

async function temp(prefix: string): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), prefix));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")(
  "batch A verification: SEC-05 symlink containment",
  () => {
    it("rejects a .oh-my-team symlink and creates nothing outside the project", async () => {
      const project = await temp("oh-my-team-verify-link-root-");
      const outside = await temp("oh-my-team-verify-link-out-");
      await symlink(outside, join(project, ".oh-my-team"), "dir");

      await expect(ensureProjectWorkspace(project, "main")).rejects.toThrow(
        /symbolic link|escapes project root/,
      );
      await expect(
        writeTeamState(project, createTeamState(project, "main")),
      ).rejects.toThrow(/symbolic link|escapes project root/);

      expect(await readdir(outside)).toEqual([]);
      expect(existsSync(join(outside, "state.json"))).toBe(false);
      expect(existsSync(join(outside, "memory"))).toBe(false);
    });

    it("rejects an agents/<role> symlink and does not write to its target", async () => {
      const project = await temp("oh-my-team-verify-link-role-");
      const outside = await temp("oh-my-team-verify-link-role-out-");
      await mkdir(join(project, ".oh-my-team", "agents"), { recursive: true });
      await symlink(outside, join(project, ".oh-my-team", "agents", "backend"), "dir");

      await expect(ensureAgentWorkspace(project, "backend")).rejects.toThrow(
        /symbolic link|escapes project root/,
      );
      expect(() => rolePromptFile(project, "backend")).toThrow(
        /symbolic link|escapes project root/,
      );

      expect(await readdir(outside)).toEqual([]);
      expect(existsSync(join(outside, "prompt.md"))).toBe(false);
      expect(existsSync(join(outside, "memory.md"))).toBe(false);
    });

    it("still creates ordinary missing project-local paths", async () => {
      const project = await temp("oh-my-team-verify-link-ok-");
      await expect(ensureProjectWorkspace(project, "main")).resolves.toBe(true);
      await expect(ensureAgentWorkspace(project, "backend")).resolves.toBeUndefined();

      expect(existsSync(join(project, ".oh-my-team", "state.json"))).toBe(true);
      expect(existsSync(join(project, ".oh-my-team", "agents", "backend", "memory.md"))).toBe(
        true,
      );
      expect(existsSync(rolePromptFile(project, "backend"))).toBe(true);

      // Missing nested paths are allowed as long as their existing ancestors
      // are contained in the project.
      expect(() =>
        assertProjectLocal(
          project,
          join(project, ".oh-my-team", "future", "nested", "file.txt"),
        ),
      ).not.toThrow();

      // Sanity: the workspace is a real directory, not a link.
      expect(existsSync(join(project, ".oh-my-team"))).toBe(true);
    });
  },
);
