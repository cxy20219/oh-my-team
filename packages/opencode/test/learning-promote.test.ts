import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerLearningTools } from "../src/learning-tools.js";
import {
  ensureLearningWorkspace,
  learningDeviceID,
  readAudit,
  readCandidate,
  writeCandidate,
  type LearningCandidate,
} from "../src/learning-store.js";
import { undoBatch } from "../src/learning-audit.js";
import { ensureAgentWorkspace, ensureProjectWorkspace, listSkills } from "../src/memory-store.js";
import { appendUsage, readUsage } from "../src/learning-usage.js";
import { registerTools } from "../src/tools.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-promote-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function fakeCtx(projectRoot: string, tools: Map<string, any>): Ctx {
  return {
    location: { project: { canonical: projectRoot, id: "proj_test" } },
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
      get: async () => ({
        projectID: "proj_test",
        location: { directory: projectRoot },
        agent: "chief",
        time: {},
      }),
      context: async () => [],
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
}

function candidate(id: string, skillID: string): LearningCandidate {
  const now = new Date().toISOString();
  return {
    version: 1,
    id,
    kind: "skill",
    scope: "agent:backend",
    role: "backend",
    status: "draft",
    op: "candidate",
    proposedSkillID: skillID,
    title: `Skill ${skillID}`,
    description: `Description ${skillID}`,
    trigger: ["test"],
    keywords: ["test"],
    body: "Do the test.",
    evidence: ["msg:1"],
    confidence: 0.8,
    createdBy: "backend",
    createdAt: now,
    updatedAt: now,
    sourceSessions: ["ses_backend"],
    contentHash: "hash",
    auditBatch: null,
    promotedSkillID: null,
  };
}

async function setup(): Promise<{ project: string; tools: Map<string, any> }> {
  const project = await root();
  await ensureProjectWorkspace(project, "main");
  await ensureAgentWorkspace(project, "backend");
  await ensureLearningWorkspace(project, "backend");
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "后端开发",
    agent: "team-fake-backend",
    branch: "team/backend",
    directory: project,
    sessionID: "ses_backend",
    status: "done",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(project, state);
  const tools = new Map<string, any>();
  await registerLearningTools(fakeCtx(project, tools), "team-fake-chief");
  return { project, tools };
}

describe("learning promote/reject (P1)", () => {
  it("promotes a draft skill candidate into active skills", async () => {
    const { project, tools } = await setup();
    const draft = candidate("cand-aaaaaaaaaaaa", "promote-test");
    await writeCandidate(project, "backend", draft);

    const result = await tools.get("promote").execute(
      { id: draft.id, role: "backend" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(result.content).toContain("learning_promote: committed");
    expect(result.content).toContain("promote-test");
    const skills = await listSkills(project, "backend");
    expect(skills.some((skill) => skill.id === "promote-test")).toBe(true);
    const updated = await readCandidate(project, "backend", draft.id);
    expect(updated?.status).toBe("promoted");
    expect(updated?.promotedSkillID).toBe("promote-test");

    const feedback = await tools.get("feedback").execute(
      { id: "promote-test", role: "backend", helpful: true },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(feedback.content).toContain("helpful");
    const usage = await readUsage(project, "backend");
    expect(usage.some((event) => event.event === "helpful")).toBe(true);
  });

  it("records helpful automatically when the Chief marks a role done", async () => {
    const { project, tools } = await setup();
    const draft = candidate("cand-cccccccccccc", "auto-helpful");
    await writeCandidate(project, "backend", draft);
    await tools.get("promote").execute(
      { id: draft.id, role: "backend" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    await appendUsage(project, "backend", {
      kind: "skill",
      id: "auto-helpful",
      event: "read",
      sessionID: "ses_backend",
    });
    await registerTools(fakeCtx(project, tools), "team-fake-chief");
    await tools.get("mark").execute(
      { role: "backend", status: "done" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    const usage = await readUsage(project, "backend");
    expect(
      usage.some((event) => event.id === "auto-helpful" && event.event === "helpful"),
    ).toBe(true);
  });

  it("records harmful automatically when the Chief blocks a role", async () => {
    const { project, tools } = await setup();
    const draft = candidate("cand-dddddddddddd", "auto-harmful");
    await writeCandidate(project, "backend", draft);
    await tools.get("promote").execute(
      { id: draft.id, role: "backend" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    await appendUsage(project, "backend", {
      kind: "skill",
      id: "auto-harmful",
      event: "read",
      sessionID: "ses_backend",
    });
    await registerTools(fakeCtx(project, tools), "team-fake-chief");
    await tools.get("mark").execute(
      { role: "backend", status: "blocked" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    const usage = await readUsage(project, "backend");
    expect(
      usage.some((event) => event.id === "auto-harmful" && event.event === "harmful"),
    ).toBe(true);
  });

  it("writes skill resources, frontmatter and audit, and undo restores them", async () => {
    const { project, tools } = await setup();
    const draft: LearningCandidate = {
      ...candidate("cand-eeeeeeeeeeee", "resource-skill"),
      description: 'Description "resource" skill',
      body:
        "Use references/notes.md for the contract and run scripts/check.sh before release.",
      files: [
        { path: "references/notes.md", content: "# Notes\n\nUse stable cursors.\n" },
        { path: "scripts/check.sh", content: "#!/bin/sh\nset -eu\necho ok\n" },
      ],
    };
    await writeCandidate(project, "backend", draft);
    const result = await tools.get("promote").execute(
      { id: draft.id, role: "backend" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(result.content).toContain("learning_promote: committed");
    const skillDir = join(
      project,
      ".oh-my-team",
      "agents",
      "backend",
      "skills",
      "resource-skill",
    );
    const markdown = await readFile(join(skillDir, "SKILL.md"), "utf8");
    expect(
      markdown.startsWith(
        '---\nname: "resource-skill"\ndescription: "Description \\"resource\\" skill"\n---\n',
      ),
    ).toBe(true);
    expect(markdown).toContain("# Skill resource-skill");
    expect(await readFile(join(skillDir, "references", "notes.md"), "utf8")).toContain("stable cursors");
    expect(await readFile(join(skillDir, "scripts", "check.sh"), "utf8")).toContain("echo ok");

    const audit = await readAudit(project, "backend", result.metadata.audit as string);
    expect(audit?.changes.some((change) => change.path.endsWith("references/notes.md"))).toBe(true);
    expect(audit?.changes.some((change) => change.path.endsWith("scripts/check.sh"))).toBe(true);
    expect(audit?.changes.some((change) => change.path.endsWith(`${draft.id}.json`))).toBe(true);
    const deviceID = await learningDeviceID(project);
    await undoBatch(project, "backend", result.metadata.audit as string, deviceID);
    await expect(readFile(join(skillDir, "references", "notes.md"), "utf8")).rejects.toThrow();
    await expect(readFile(join(skillDir, "scripts", "check.sh"), "utf8")).rejects.toThrow();
    await expect(readFile(join(skillDir, "SKILL.md"), "utf8")).rejects.toThrow();
    expect(await listSkills(project, "backend")).toEqual([]);
    const restored = await readCandidate(project, "backend", draft.id);
    expect(restored?.status).toBe("draft");
    expect(restored?.promotedSkillID).toBeNull();
    expect(restored?.auditBatch).toBeNull();
  });

  it("rejects worker callers and records rejected candidates", async () => {
    const { project, tools } = await setup();
    const draft = candidate("cand-bbbbbbbbbbbb", "reject-test");
    await writeCandidate(project, "backend", draft);

    await expect(
      tools.get("promote").execute(
        { id: draft.id, role: "backend" },
        { sessionID: "ses_backend", agent: "team-fake-backend" },
      ),
    ).rejects.toThrow(/only available to the Chief/);

    const rejected = await tools.get("reject").execute(
      { id: draft.id, role: "backend" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(rejected.content).toContain("rejected");
    const updated = await readCandidate(project, "backend", draft.id);
    expect(updated?.status).toBe("rejected");
    const skills = await listSkills(project, "backend");
    expect(skills.some((skill) => skill.id === "reject-test")).toBe(false);
  });
});
