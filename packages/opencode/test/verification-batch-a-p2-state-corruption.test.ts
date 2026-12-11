import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  readTeamState,
  writeTeamState,
} from "@oh-my-team/core";
import { ensureRoleSessions } from "../src/cross-device.js";
import { ensureProjectWorkspace } from "../src/memory-store.js";
import { ensureProjectInfo, upsertProjectRole } from "../src/project-store.js";
import { loadOrCreateState } from "../src/state-sync.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-p21-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(projectRoot: string, calls: { create: number; get: number }): Ctx {
  let next = 0;
  return {
    location: { project: { canonical: projectRoot, id: "proj_verify" } },
    agent: {
      get: async () => {
        throw new Error("agent not found");
      },
      transform: async (callback: (editor: any) => void) => {
        callback({ update: () => undefined });
      },
    },
    session: {
      create: async (input: Record<string, any>) => {
        calls.create += 1;
        next += 1;
        return {
          id: `ses_created_${next}`,
          projectID: "proj_verify",
          agent: input.agent,
          location: input.location ?? { directory: projectRoot },
          model: input.model,
        };
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        calls.get += 1;
        throw new Error(`session not found: ${sessionID}`);
      },
      switchAgent: async () => undefined,
      prompt: async () => undefined,
    },
  } as unknown as Ctx;
}

async function corruptState(projectRoot: string): Promise<string> {
  const state = createTeamState(projectRoot, "main");
  state.sessions.push({
    role: "backend",
    title: "Backend",
    agent: "team-fake-backend",
    branch: "team/backend",
    directory: projectRoot,
    sessionID: "ses_old_binding",
    status: "running",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(projectRoot, state);

  // Invalid JSON that still carries the previous binding text.
  const corrupt = '{"version":1,"sessions":[{"role":"backend","sessionID":"ses_old_binding"}';
  const file = join(projectRoot, ".oh-my-team", "state.json");
  await writeFile(file, corrupt, "utf8");
  return corrupt;
}

describe("batch A verification: P2-1 corrupt state protection", () => {
  it("loadOrCreateState rethrows on corrupt state and leaves the file untouched", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const corrupt = await corruptState(project);
    const file = join(project, ".oh-my-team", "state.json");

    await expect(loadOrCreateState(project, "main")).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(corrupt);
    expect(corrupt).toContain("ses_old_binding");
    await expect(readTeamState(project)).rejects.toThrow();
  });

  it("ensureProjectWorkspace does not replace a corrupt state with an empty one", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const corrupt = await corruptState(project);
    const file = join(project, ".oh-my-team", "state.json");

    await expect(ensureProjectWorkspace(project, "main")).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(corrupt);
    expect(corrupt).toContain("ses_old_binding");
  });

  it("cross-device bootstrap aborts before creating sessions or overwriting bindings", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await upsertProjectRole(project, "backend", "Backend");
    await ensureProjectInfo(project);
    const corrupt = await corruptState(project);
    const file = join(project, ".oh-my-team", "state.json");
    const calls = { create: 0, get: 0 };

    await expect(
      ensureRoleSessions(fakeCtx(project, calls), project, {
        agent: "chief",
        chiefAgentID: "chief",
      }),
    ).rejects.toThrow();

    expect(calls.create).toBe(0);
    expect(calls.get).toBe(0);
    expect(await readFile(file, "utf8")).toBe(corrupt);
    expect(corrupt).toContain("ses_old_binding");
  });

  it("still creates a fresh state when state.json is missing (ENOENT)", async () => {
    const project = await root();
    const state = await loadOrCreateState(project, "main");
    expect(state.base).toBe("main");
    expect(state.sessions).toEqual([]);
    expect(state.projectRoot).not.toBe("");

    // After the workspace bootstrap writes the initial state file, role
    // bootstrap persists its bindings normally too.
    await ensureProjectWorkspace(project, "main");
    await upsertProjectRole(project, "backend", "Backend");
    await ensureProjectInfo(project);
    const calls = { create: 0, get: 0 };
    await ensureRoleSessions(fakeCtx(project, calls), project, "chief");
    expect(calls.create).toBe(1);
    const saved = await readTeamState(project);
    expect(saved.sessions).toHaveLength(1);
  });
});
