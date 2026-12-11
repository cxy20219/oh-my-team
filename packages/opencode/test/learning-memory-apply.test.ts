import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerLearningTools } from "../src/learning-tools.js";
import {
  ensureLearningWorkspace,
  readCandidate,
  writeCandidate,
  type LearningCandidate,
} from "../src/learning-store.js";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  readEntries,
} from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const chief = "team-abcdef12-chief";
const backendAgent = "team-abcdef12-backend";

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-memory-apply-"));
  roots.push(value);
  return value;
}

async function project(): Promise<string> {
  const value = await root();
  await ensureProjectWorkspace(value, "main");
  await ensureAgentWorkspace(value, "backend");
  await ensureLearningWorkspace(value, "backend");
  const state = createTeamState(value, "main");
  state.sessions.push({
    role: "backend",
    title: "Backend",
    agent: backendAgent,
    branch: "team/backend",
    directory: value,
    sessionID: "ses_backend",
    status: "review",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(value, state);
  return value;
}

function memoryCandidate(
  id: string,
  ops: LearningCandidate["ops"],
  overrides: Partial<LearningCandidate> = {},
): LearningCandidate {
  const now = new Date().toISOString();
  return {
    version: 1,
    id,
    kind: "memory",
    scope: "agent:backend",
    role: "backend",
    status: "draft",
    op: "candidate",
    ops,
    evidence: ["msg:ses_backend#msg_1"],
    confidence: 0.8,
    createdBy: "dev-test",
    createdAt: now,
    updatedAt: now,
    sourceSessions: ["ses_backend"],
    contentHash: "sha256:test",
    auditBatch: null,
    promotedSkillID: null,
    ...overrides,
  };
}

function harness(projectRoot: string) {
  const tools = new Map<string, any>();
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_apply" } },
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
      get: async ({ sessionID }: { sessionID: string }) => {
        if (!["ses_chief", "ses_backend"].includes(sessionID)) throw new Error("missing");
        return {
          projectID: "proj_apply",
          agent: sessionID === "ses_chief" ? chief : backendAgent,
          location: { directory: projectRoot },
          time: {},
        };
      },
      prompt: async () => undefined,
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
  return { ctx, tools };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("learning.memory apply", () => {
  it("applies a backend memory candidate as Chief and marks it promoted", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerLearningTools(run.ctx, chief);
    const candidate = memoryCandidate("cand-aaaaaaaaaaaa", [
      {
        op: "add",
        text: "Apply this durable backend memory.",
        source: "learning",
        evidence: ["msg:ses_backend#msg_1"],
        confidence: 0.8,
      },
    ]);
    await writeCandidate(projectRoot, "backend", candidate);

    const result = await run.tools.get("apply").execute(
      { id: candidate.id, role: "backend" },
      { sessionID: "ses_chief", agent: chief },
    );
    expect(result.content).toContain("learning_apply: committed");
    expect(result.content).toContain("scope=agent:backend");
    expect(result.content).toMatch(/revision=\d+/);
    expect(
      (await readEntries(projectRoot, { kind: "agent", role: "backend" })).some(
        (entry) => entry.text === "Apply this durable backend memory.",
      ),
    ).toBe(true);
    const updated = await readCandidate(projectRoot, "backend", candidate.id);
    expect(updated?.status).toBe("promoted");
    expect(updated?.appliedAt).toBeTruthy();
    expect(updated?.ops).toHaveLength(1);
  });

  it("rejects worker callers", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerLearningTools(run.ctx, chief);
    const candidate = memoryCandidate("cand-bbbbbbbbbbbb", [
      { op: "add", text: "Durable fact.", source: "learning", evidence: [], confidence: 0.8 },
    ]);
    await writeCandidate(projectRoot, "backend", candidate);
    await expect(
      run.tools.get("apply").execute(
        { id: candidate.id, role: "backend" },
        { sessionID: "ses_backend", agent: backendAgent },
      ),
    ).rejects.toThrow(/Chief/);
  });

  it("rejects unknown agent targets without changing memory", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerLearningTools(run.ctx, chief);
    const candidate = memoryCandidate(
      "cand-cccccccccccc",
      [{ op: "add", text: "Must not apply.", source: "learning", evidence: [], confidence: 0.8 }],
      { scope: "agent:ghost", role: "backend" },
    );
    await writeCandidate(projectRoot, "backend", candidate);
    const before = await readEntries(projectRoot, { kind: "agent", role: "backend" });
    await expect(
      run.tools.get("apply").execute(
        { id: candidate.id, role: "backend" },
        { sessionID: "ses_chief", agent: chief },
      ),
    ).rejects.toThrow(/unknown target role/);
    expect(await readEntries(projectRoot, { kind: "agent", role: "backend" })).toEqual(before);
    expect((await readCandidate(projectRoot, "backend", candidate.id))?.status).toBe("draft");
  });

  it("rejects unknown memory op targets without changing memory", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerLearningTools(run.ctx, chief);
    const candidate = memoryCandidate("cand-ffffffffffff", [
      {
        op: "remove",
        id: "missing-memory",
        source: "learning",
        evidence: [],
        confidence: 0.8,
      },
    ]);
    await writeCandidate(projectRoot, "backend", candidate);
    const before = await readEntries(projectRoot, { kind: "agent", role: "backend" });
    await expect(
      run.tools.get("apply").execute(
        { id: candidate.id, role: "backend" },
        { sessionID: "ses_chief", agent: chief },
      ),
    ).rejects.toThrow(/target not found/);
    expect(await readEntries(projectRoot, { kind: "agent", role: "backend" })).toEqual(before);
    expect((await readCandidate(projectRoot, "backend", candidate.id))?.status).toBe("draft");
  });

  it("rolls back overflow and keeps the candidate draft", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerLearningTools(run.ctx, chief);
    const candidate = memoryCandidate("cand-dddddddddddd", [
      {
        op: "add",
        text: "x".repeat(1_500),
        source: "learning",
        evidence: [],
        confidence: 0.8,
      },
    ]);
    await writeCandidate(projectRoot, "backend", candidate);
    const before = await readEntries(projectRoot, { kind: "agent", role: "backend" });
    await expect(
      run.tools.get("apply").execute(
        { id: candidate.id, role: "backend" },
        { sessionID: "ses_chief", agent: chief },
      ),
    ).rejects.toThrow(/overflow/);
    expect(await readEntries(projectRoot, { kind: "agent", role: "backend" })).toEqual(before);
    expect((await readCandidate(projectRoot, "backend", candidate.id))?.status).toBe("draft");
  });

  it("applies team-scope candidates to team memory", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerLearningTools(run.ctx, chief);
    const candidate = memoryCandidate(
      "cand-eeeeeeeeeeee",
      [{ op: "add", text: "Team-wide durable fact.", source: "learning", evidence: [], confidence: 0.8 }],
      { scope: "team" },
    );
    await writeCandidate(projectRoot, "backend", candidate);
    const result = await run.tools.get("apply").execute(
      { id: candidate.id, role: "backend" },
      { sessionID: "ses_chief", agent: chief },
    );
    expect(result.content).toContain("scope=team");
    expect(
      (await readEntries(projectRoot, { kind: "team" })).some(
        (entry) => entry.text === "Team-wide durable fact.",
      ),
    ).toBe(true);
    expect((await readCandidate(projectRoot, "backend", candidate.id))?.status).toBe("promoted");
  });
});
