import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  markSession,
  readTeamState,
  renderSessionState,
  writeTeamState,
} from "@oh-my-team/core";
import { registerMemoryTools } from "../src/memory-tools.js";
import { ensureProjectWorkspace, memoryPaths, readEntries } from "../src/memory-store.js";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

// Acceptance values come from the audit/brief, not from product constants, so
// this test stays independent of the implementation under review.
const CURRENT_LIMIT = 500;
const BLOCKER_LIMIT = 2_000;
const ENTRY_LIMIT = 2_000;
const TEAM_TOTAL_LIMIT = 8_000;

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-sec07-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(projectRoot: string, tools: Map<string, any>): Ctx {
  return {
    location: { project: { canonical: projectRoot, id: "proj_verify" } },
    options: {},
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    session: {
      instructions: { entry: { put: async () => undefined } },
    },
    permission: { assert: async () => undefined },
  } as unknown as Ctx;
}

async function projectWithBackend(): Promise<string> {
  const project = await root();
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "Backend",
    agent: "team-test-backend",
    branch: "team/backend",
    directory: join(project, ".oh-my-team", "worktrees", "backend"),
    sessionID: "ses_backend",
    status: "running",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(project, state);
  return project;
}

const CHIEF = { sessionID: "ses_chief", agent: "chief" };

describe("batch B verification: SEC-07 model-controlled limits", () => {
  it("rejects overlong mark fields at tool and markSession layers, allowing the boundary", async () => {
    const project = await projectWithBackend();
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");
    const mark = tools.get("mark");

    await expect(
      mark.execute(
        { role: "backend", status: "running", current: "x".repeat(CURRENT_LIMIT + 1) },
        CHIEF,
      ),
    ).rejects.toThrow(new RegExp(`current exceeds ${CURRENT_LIMIT}`));
    await expect(
      mark.execute(
        { role: "backend", status: "running", blocker: "x".repeat(BLOCKER_LIMIT + 1) },
        CHIEF,
      ),
    ).rejects.toThrow(new RegExp(`blocker exceeds ${BLOCKER_LIMIT}`));

    await expect(
      mark.execute(
        {
          role: "backend",
          status: "running",
          current: "c".repeat(CURRENT_LIMIT),
          blocker: "b".repeat(BLOCKER_LIMIT),
        },
        CHIEF,
      ),
    ).resolves.toBeTruthy();
    let saved = await readTeamState(project);
    expect(saved.sessions[0]?.current).toHaveLength(CURRENT_LIMIT);
    expect(saved.sessions[0]?.blocker).toHaveLength(BLOCKER_LIMIT);

    // The write layer must reject too, even when called with a stale snapshot.
    const stale = await readTeamState(project);
    await expect(
      markSession(project, stale, "backend", {
        current: "x".repeat(CURRENT_LIMIT + 1),
      }),
    ).rejects.toThrow(new RegExp(`current exceeds ${CURRENT_LIMIT}`));
    await expect(
      markSession(project, stale, "backend", {
        blocker: "x".repeat(BLOCKER_LIMIT + 1),
      }),
    ).rejects.toThrow(new RegExp(`blocker exceeds ${BLOCKER_LIMIT}`));
    saved = await readTeamState(project);
    expect(saved.sessions[0]?.current).toHaveLength(CURRENT_LIMIT);
    expect(saved.sessions[0]?.blocker).toHaveLength(BLOCKER_LIMIT);

    // Rendering truncates hostile state written outside the tools.
    const hostile = createTeamState(project, "main");
    hostile.sessions.push({
      role: "backend",
      title: "t".repeat(300),
      branch: "team/backend",
      directory: "/tmp/backend",
      status: "running",
      current: "x".repeat(CURRENT_LIMIT + 10),
      blocker: "y".repeat(BLOCKER_LIMIT + 10),
      updatedAt: new Date().toISOString(),
    });
    const markdown = renderSessionState(hostile);
    expect(markdown).toContain("truncated");
    expect(markdown).not.toContain("x".repeat(CURRENT_LIMIT + 10));
    expect(markdown).not.toContain("y".repeat(BLOCKER_LIMIT + 10));
  });

  it("rejects overlong memory entries and pinned total overflow without touching the file", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    const tools = new Map<string, any>();
    await registerMemoryTools(fakeCtx(project, tools), "chief");
    const remember = tools.get("remember");
    const apply = tools.get("apply");
    const teamFile = memoryPaths(project).team;
    const initial = await readFile(teamFile, "utf8");

    await expect(
      remember.execute(
        { scope: "team", text: "x".repeat(ENTRY_LIMIT + 1) },
        CHIEF,
      ),
    ).rejects.toThrow(new RegExp(`memory entry exceeds ${ENTRY_LIMIT}`));
    expect(await readFile(teamFile, "utf8")).toBe(initial);

    // Boundary: an entry of exactly the per-entry cap is accepted.
    await remember.execute(
      { scope: "team", text: "a".repeat(ENTRY_LIMIT), pinned: true },
      CHIEF,
    );
    expect((await readEntries(project, { kind: "team" }))[0]?.text).toHaveLength(
      ENTRY_LIMIT,
    );

    // Three more pinned entries fill the 8000-character team limit exactly.
    for (const letter of ["b", "c", "d"]) {
      await remember.execute(
        { scope: "team", text: letter.repeat(ENTRY_LIMIT), pinned: true },
        CHIEF,
      );
    }
    const full = await readFile(teamFile, "utf8");
    expect(await readEntries(project, { kind: "team" })).toHaveLength(4);
    await expect(
      remember.execute({ scope: "team", text: "y", pinned: true }, CHIEF),
    ).rejects.toThrow(new RegExp(`memory exceeds ${TEAM_TOTAL_LIMIT}`));
    expect(await readFile(teamFile, "utf8")).toBe(full);

    // Updates also enforce the per-entry cap.
    const ids = (await readEntries(project, { kind: "team" })).map((entry) => entry.id);
    await expect(
      apply.execute(
        {
          scope: "team",
          ops: [{ op: "update", id: ids[0], text: "x".repeat(ENTRY_LIMIT + 1) }],
        },
        CHIEF,
      ),
    ).rejects.toThrow(new RegExp(`memory entry exceeds ${ENTRY_LIMIT}`));
    expect(await readFile(teamFile, "utf8")).toBe(full);
  });

  it("rejects oversized plan/spawn/verify arrays", async () => {
    const project = await projectWithBackend();
    const tools = new Map<string, any>();
    await registerTools(fakeCtx(project, tools), "chief");

    await expect(
      tools.get("plan").execute(
        {
          goal: "g",
          acceptance: Array.from({ length: 21 }, () => "a"),
          workstreams: [],
        },
        CHIEF,
      ),
    ).rejects.toThrow(/at most 20/);

    await expect(
      tools.get("plan").execute(
        {
          goal: "g",
          acceptance: [],
          workstreams: Array.from({ length: 51 }, () => ({})),
        },
        CHIEF,
      ),
    ).rejects.toThrow(/at most 50/);

    await expect(
      tools.get("spawn").execute(
        {
          base: "main",
          sessions: Array.from({ length: 21 }, (_, index) => ({
            role: `r${index}`,
            title: `R${index}`,
            branch: `team/r${index}`,
            prompt: "x",
          })),
        },
        CHIEF,
      ),
    ).rejects.toThrow(/at most 20/);

    await expect(
      tools.get("verify").execute(
        { roles: [], commands: Array.from({ length: 51 }, () => "true") },
        CHIEF,
      ),
    ).rejects.toThrow(/at most 50/);
  });
});
