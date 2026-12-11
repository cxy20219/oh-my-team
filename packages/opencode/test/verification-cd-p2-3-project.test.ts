import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, roleAgentIDForProject, writeTeamState } from "@oh-my-team/core";
import { ensureRoleAgent } from "../src/agents.js";
import { ensureRoleSessions } from "../src/cross-device.js";
import {
  ensureProjectInfo,
  projectFile,
  upsertProjectRole,
} from "../src/project-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-p23-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function agentCtx(): Ctx {
  return {
    agent: {
      get: async () => {
        throw new Error("agent not found");
      },
      transform: async () => undefined,
    },
  } as unknown as Ctx;
}

async function readProject(root: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(projectFile(root), "utf8")) as Record<string, any>;
}

async function fileSnapshot(root: string): Promise<{ ino: bigint; mtimeNs: bigint; size: bigint }> {
  const info = await stat(projectFile(root), { bigint: true });
  return { ino: info.ino, mtimeNs: info.mtimeNs, size: info.size };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("batch C verification: P2-3 project.json concurrency", () => {
  it("keeps all roles when 12 upsert/ensureRoleAgent calls run concurrently", async () => {
    const project = await root();
    await ensureProjectInfo(project, "main");
    const roles = Array.from({ length: 12 }, (_, index) => `role-${index}`);

    await Promise.all([
      ...roles.slice(0, 6).map((role) =>
        upsertProjectRole(project, role, `Upsert ${role}`),
      ),
      ...roles.slice(6).map((role) =>
        ensureRoleAgent(agentCtx(), project, { role, title: `Ensure ${role}` }),
      ),
    ]);

    const saved = await readProject(project);
    expect(Object.keys(saved.roles).sort()).toEqual([...roles].sort());
    for (const role of roles) {
      expect(saved.roles[role]?.agent).toBe(
        roleAgentIDForProject(saved.projectID, role),
      );
    }
    expect(saved.roles["role-0"]?.title).toBe("Upsert role-0");
    expect(saved.roles["role-6"]?.title).toBe("Ensure role-6");
  });

  it("does not rewrite project.json when metadata is unchanged", async () => {
    const project = await root();
    await ensureProjectInfo(project, "main");
    await ensureRoleAgent(agentCtx(), project, { role: "backend", title: "Backend" });
    const before = await fileSnapshot(project);

    await sleep(40);
    await ensureProjectInfo(project);
    await ensureRoleAgent(agentCtx(), project, { role: "backend", title: "Backend" });
    const after = await fileSnapshot(project);

    expect(after).toEqual(before);
  });

  it("bootstraps role sessions without dropping or rewriting project roles", async () => {
    const project = await root();
    await ensureProjectInfo(project, "main");
    const roles = Array.from({ length: 12 }, (_, index) => `role-${index}`);
    await Promise.all(
      roles.map((role) => upsertProjectRole(project, role, `${role} title`)),
    );
    const info = await ensureProjectInfo(project);
    const state = createTeamState(project, "main");
    await writeTeamState(project, state);
    const before = await fileSnapshot(project);

    const created: string[] = [];
    let next = 0;
    const ctx = {
      location: { project: { canonical: project, id: "proj_verify" } },
      agent: {
        get: async () => {
          throw new Error("agent not found");
        },
        transform: async (callback: (editor: any) => void) => {
          callback({ update: () => undefined });
        },
      },
      session: {
        create: async () => {
          const id = `ses_created_${++next}`;
          created.push(id);
          return { id, projectID: "proj_verify", location: { directory: project } };
        },
        get: async () => {
          throw new Error("session not found");
        },
        switchAgent: async () => undefined,
        prompt: async () => undefined,
      },
    } as unknown as Ctx;

    await ensureRoleSessions(ctx, project, {
      agent: "chief",
      chiefAgentID: "chief",
    });

    expect(created).toHaveLength(roles.length);
    // All roles survive the batched bootstrap and keep their configured agents.
    const saved = await readProject(project);
    for (const role of roles) {
      expect(saved.roles[role]?.agent).toBe(info.roles[role]?.agent);
    }
    const bound = JSON.parse(
      await readFile(join(project, ".oh-my-team", "state.json"), "utf8"),
    ) as { sessions: Array<{ role: string; sessionID?: string }> };
    expect(bound.sessions.map((entry) => entry.role).sort()).toEqual([...roles].sort());
    for (const entry of bound.sessions) expect(entry.sessionID).toBeTruthy();

    // The bootstrap's batched role upsert should be a no-op for this file.
    expect(await fileSnapshot(project)).toEqual(before);
  });
});
