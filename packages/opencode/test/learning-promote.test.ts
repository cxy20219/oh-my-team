import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerLearningTools } from "../src/learning-tools.js";
import {
  candidateFilePath,
  candidateHash,
  ensureLearningWorkspace,
  learningDeviceID,
  readAudit,
  readCandidate,
  writeCandidate,
  type LearningCandidate,
} from "../src/learning-store.js";
import {
  promoteSkillCandidate,
  rejectLearningCandidate,
} from "../src/learning-promote.js";
import { undoBatch } from "../src/learning-audit.js";
import {
  ensureAgentWorkspace,
  ensureProjectWorkspace,
  listSkills,
  roleDir,
  SKILLS_FILE_MAX_BYTES,
} from "../src/memory-store.js";
import { appendUsage, readUsage } from "../src/learning-usage.js";
import { registerTools } from "../src/tools.js";
import { createWork } from "../src/works-store.js";
import { failActiveWork, registerWorkTools } from "../src/works-tools.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const SECTIONS =
  "\n\n## 何时使用\n\nWhen the test applies.\n\n## 边界\n\nTest scope.\n\n## 执行流程\n\nRun the test.\n\n## 验证\n\nCheck the result.";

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
      prompt: async () => undefined,
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
}

function candidateHashOf(value: LearningCandidate): string {
  return `sha256:${candidateHash({
    kind: value.kind,
    scope: value.scope,
    op: value.op,
    ...(value.proposedSkillID ? { proposedSkillID: value.proposedSkillID } : {}),
    ...(value.targetID ? { targetID: value.targetID } : {}),
    ...(value.targetIDs ? { targetIDs: value.targetIDs } : {}),
    ...(value.title !== undefined ? { title: value.title } : {}),
    ...(value.description !== undefined ? { description: value.description } : {}),
    ...(value.trigger ? { trigger: value.trigger } : {}),
    ...(value.keywords ? { keywords: value.keywords } : {}),
    ...(value.body !== undefined ? { body: value.body } : {}),
    ...(value.files ? { files: value.files } : {}),
    ...(value.ops ? { ops: value.ops } : {}),
  })}`;
}

function candidate(
  id: string,
  skillID: string,
  overrides: Partial<LearningCandidate> = {},
): LearningCandidate {
  const now = new Date().toISOString();
  const base: LearningCandidate = {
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
    body: `Do the test.${SECTIONS}`,
    evidence: ["msg:1"],
    confidence: 0.8,
    createdBy: "backend",
    createdAt: now,
    updatedAt: now,
    sourceSessions: ["ses_backend"],
    contentHash: "",
    auditBatch: null,
    promotedSkillID: null,
    ...overrides,
  };
  return {
    ...base,
    contentHash:
      overrides.contentHash !== undefined
        ? overrides.contentHash
        : candidateHashOf(base),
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

  it("updates an active skill through an update candidate", async () => {
    const { project } = await setup();
    const first = candidate("cand-666666666666", "update-target");
    await writeCandidate(project, "backend", first);
    await promoteSkillCandidate(project, "backend", first.id);
    const skillPath = join(
      roleDir(project, "backend"),
      "skills",
      "update-target",
      "SKILL.md",
    );
    const before = await readFile(skillPath, "utf8");

    const update = candidate("cand-777777777777", "", {
      op: "update",
      targetID: "update-target",
      proposedSkillID: undefined,
      title: "Updated title",
      description: "Updated description",
      body: `# Updated workflow\n\nUpdated body.${SECTIONS}`,
    });
    await writeCandidate(project, "backend", update);
    const result = await promoteSkillCandidate(project, "backend", update.id);
    expect(result.skillID).toBe("update-target");
    const skills = await listSkills(project, "backend");
    expect(skills.filter((skill) => skill.id === "update-target")).toHaveLength(1);
    expect(skills.find((skill) => skill.id === "update-target")?.title).toBe(
      "Updated title",
    );
    const updated = await readFile(skillPath, "utf8");
    expect(updated).toContain("Updated body.");
    expect(updated.match(/# Updated workflow/g)).toHaveLength(1);
    expect((await readCandidate(project, "backend", update.id))?.status).toBe(
      "promoted",
    );

    await undoBatch(project, "backend", result.audit, await learningDeviceID(project));
    expect(await readFile(skillPath, "utf8")).toBe(before);
  });

  it("records helpful automatically when the Chief accepts a work", async () => {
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
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "accepted work",
      background: "outcome",
      acceptance: "done",
      status: "review",
      sessionID: "ses_backend",
    });
    await registerWorkTools(fakeCtx(project, tools), "team-fake-chief");
    await tools.get("work_accept").execute(
      { workId: "#W1" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    const usage = await readUsage(project, "backend");
    expect(
      usage.some((event) => event.id === "auto-helpful" && event.event === "helpful"),
    ).toBe(true);
  });

  it("records harmful automatically when a running work fails", async () => {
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
    await createWork(project, {
      fromRole: "chief",
      toRole: "backend",
      goal: "failing work",
      background: "outcome",
      acceptance: "done",
      status: "running",
      sessionID: "ses_backend",
    });
    await failActiveWork(fakeCtx(project, tools), project, "ses_backend", "blocked");
    const usage = await readUsage(project, "backend");
    expect(
      usage.some((event) => event.id === "auto-harmful" && event.event === "harmful"),
    ).toBe(true);
  });

  it("writes skill resources, frontmatter and audit, and undo restores them", async () => {
    const { project, tools } = await setup();
    const draft = candidate("cand-eeeeeeeeeeee", "resource-skill", {
      description: 'Description "resource" skill',
      body: `Use references/notes.md for the contract and run scripts/check.sh before release.${SECTIONS}`,
      files: [
        { path: "references/notes.md", content: "# Notes\n\nUse stable cursors.\n" },
        { path: "scripts/check.sh", content: "#!/bin/sh\nset -eu\necho ok\n" },
      ],
    });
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

  it("serializes concurrent promotes without losing skills.json entries", async () => {
    const { project } = await setup();
    const first = candidate("cand-111111111111", "concurrent-one");
    const second = candidate("cand-222222222222", "concurrent-two", {
      title: "Batch request workflow",
      description: "Group large list requests with batch pagination and retry budgets.",
      trigger: ["batch", "request"],
      keywords: ["batch", "retry"],
      body: `Run batch requests with bounded retries.${SECTIONS}`,
    });
    await writeCandidate(project, "backend", first);
    await writeCandidate(project, "backend", second);

    await Promise.all([
      promoteSkillCandidate(project, "backend", first.id),
      promoteSkillCandidate(project, "backend", second.id),
    ]);
    const skills = await listSkills(project, "backend");
    expect(skills.map((skill) => skill.id).sort()).toEqual([
      "concurrent-one",
      "concurrent-two",
    ]);
    expect((await readCandidate(project, "backend", first.id))?.status).toBe("promoted");
    expect((await readCandidate(project, "backend", second.id))?.status).toBe("promoted");
  });

  it("rejects an update candidate when the target skill is not active", async () => {
    const { project } = await setup();
    const update = candidate("cand-888888888888", "", {
      op: "update",
      targetID: "missing-skill",
      proposedSkillID: undefined,
      title: "Missing target",
      description: "Missing target description",
      body: `Updated workflow.${SECTIONS}`,
    });
    await writeCandidate(project, "backend", update);
    await expect(
      promoteSkillCandidate(project, "backend", update.id),
    ).rejects.toThrow(/not active/);
    expect((await readCandidate(project, "backend", update.id))?.status).toBe("draft");
  });

  it("rejects a candidate whose content was modified after its hash", async () => {
    const { project } = await setup();
    const draft = candidate("cand-333333333333", "tampered-skill");
    await writeCandidate(project, "backend", draft);
    const file = candidateFilePath(project, "backend", draft.id);
    const stored = JSON.parse(await readFile(file, "utf8")) as LearningCandidate;
    stored.title = "Tampered title";
    await writeFile(file, `${JSON.stringify(stored, null, 2)}\n`, "utf8");

    await expect(promoteSkillCandidate(project, "backend", draft.id)).rejects.toThrow(
      /content hash mismatch/,
    );
    await expect(rejectLearningCandidate(project, "backend", draft.id)).rejects.toThrow(
      /content hash mismatch/,
    );
    expect((await readCandidate(project, "backend", draft.id))?.status).toBe("draft");
    expect(await listSkills(project, "backend")).toEqual([]);
  });

  it("rejects candidates with a missing content hash", async () => {
    const { project } = await setup();
    const draft = candidate("cand-444444444444", "missing-hash", { contentHash: "" });
    await writeCandidate(project, "backend", draft);
    await expect(promoteSkillCandidate(project, "backend", draft.id)).rejects.toThrow(
      /content hash mismatch/,
    );
  });

  it("suggests similar skills, rejects a wrong confirm, and allows a confirmed different skill", async () => {
    const { project, tools } = await setup();
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      JSON.stringify({
        skills: [
          {
            id: "json-state-hardening",
            title: "本地 JSON 存储加固",
            description: "本地 JSON 状态存储与恢复的加固流程",
            keywords: ["json", "存储", "加固"],
            path: "skills/json-state-hardening/SKILL.md",
          },
        ],
      }) + "\n",
      "utf8",
    );
    const draft = candidate("cand-666666666666", "json-state-hardening-v2", {
      title: "本地 JSON 状态存储加固",
      description: "本地 JSON 状态的存储与恢复流程",
      trigger: ["json", "存储"],
      keywords: ["json", "状态", "存储", "加固"],
      body: `Store local JSON state with atomic writes and recovery checks.${SECTIONS}`,
    });
    await writeCandidate(project, "backend", draft);

    await expect(
      tools.get("promote").execute(
        { id: draft.id, role: "backend" },
        { sessionID: "ses_chief", agent: "team-fake-chief" },
      ),
    ).rejects.toThrow(/similar skill suggestions:[\s\S]*json-state-hardening[\s\S]*score=/);
    await expect(
      tools.get("promote").execute(
        { id: draft.id, role: "backend", confirmSimilar: "wrong-id" },
        { sessionID: "ses_chief", agent: "team-fake-chief" },
      ),
    ).rejects.toThrow(/confirmSimilar:"json-state-hardening"/);

    const result = await tools.get("promote").execute(
      {
        id: draft.id,
        role: "backend",
        confirmSimilar: "json-state-hardening",
      },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(result.content).toContain("learning_promote: committed");
    const audit = await readAudit(project, "backend", result.metadata.audit as string);
    expect(audit?.stats).toMatchObject({ confirmedSimilar: "json-state-hardening" });
    const saved = JSON.parse(
      await readFile(
        join(project, ".oh-my-team", "agents", "backend", "skills.json"),
        "utf8",
      ),
    ) as { skills: Array<Record<string, unknown>> };
    expect(saved.skills.map((skill) => skill.id).sort()).toEqual([
      "json-state-hardening",
      "json-state-hardening-v2",
    ]);
    expect(
      saved.skills.find((skill) => skill.id === "json-state-hardening-v2"),
    ).not.toHaveProperty("confirmSimilar");
  });

  it("still allows an update candidate targeting an active skill", async () => {
    const { project, tools } = await setup();
    const active = {
      id: "json-state-hardening",
      title: "本地 JSON 存储加固",
      description: "本地 JSON 状态存储与恢复的加固流程",
      path: "skills/json-state-hardening/SKILL.md",
    };
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      JSON.stringify({ skills: [active] }) + "\n",
      "utf8",
    );
    const draft = candidate("cand-777777777777", "json-state-hardening", {
      op: "update",
      targetID: "json-state-hardening",
      title: "本地 JSON 存储加固（更新）",
      description: "本地 JSON 状态存储与恢复的更严格加固流程",
      body: `Store local JSON state with atomic writes, fsync and recovery checks.${SECTIONS}`,
    });
    await writeCandidate(project, "backend", draft);
    const result = await tools.get("promote").execute(
      { id: draft.id, role: "backend" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(result.content).toContain("learning_promote: committed");
    expect((await listSkills(project, "backend")).map((skill) => skill.id)).toEqual([
      "json-state-hardening",
    ]);
  });

  it("rejects a new candidate missing any required section before writing files", async () => {
    const { project, tools } = await setup();
    const draft = candidate("cand-888888888888", "missing-sections", {
      body:
        "Intro.\n\n## 何时使用\n\nUse it.\n\n## 边界\n\nProject only.\n\n## 执行流程\n\nRun it.",
    });
    await writeCandidate(project, "backend", draft);
    await expect(
      tools.get("promote").execute(
        { id: draft.id, role: "backend" },
        { sessionID: "ses_chief", agent: "team-fake-chief" },
      ),
    ).rejects.toThrow("skill body is missing required section: 验证");
    expect((await readCandidate(project, "backend", draft.id))?.status).toBe("draft");
    expect(await listSkills(project, "backend")).toEqual([]);
    expect(
      await readFile(
        join(project, ".oh-my-team", "agents", "backend", "skills", "missing-sections", "SKILL.md"),
        "utf8",
      ).catch(() => undefined),
    ).toBeUndefined();
  });

  it("lists every missing required section", async () => {
    const { project } = await setup();
    const draft = candidate("cand-999999999999", "missing-many", {
      body: "Only prose, no headings at all.",
    });
    await writeCandidate(project, "backend", draft);
    await expect(promoteSkillCandidate(project, "backend", draft.id)).rejects.toThrow(
      "skill body is missing required section: 何时使用, 边界, 执行流程, 验证",
    );
  });

  it("accepts English aliases at any heading level", async () => {
    const { project, tools } = await setup();
    const draft = candidate("cand-aaaaaaaaaaab", "english-sections", {
      body: [
        "Intro.",
        "### When to use",
        "Use it for tests.",
        "## Boundaries",
        "Project only.",
        "#### Workflow",
        "Run it.",
        "###### Verification",
        "Check it.",
      ].join("\n\n"),
    });
    await writeCandidate(project, "backend", draft);
    const result = await tools.get("promote").execute(
      { id: draft.id, role: "backend" },
      { sessionID: "ses_chief", agent: "team-fake-chief" },
    );
    expect(result.content).toContain("learning_promote: committed");
    expect((await listSkills(project, "backend")).map((skill) => skill.id)).toEqual([
      "english-sections",
    ]);
  });

  it("applies the section gate to update candidates and leaves the active file untouched", async () => {
    const { project } = await setup();
    const skillDir = join(project, ".oh-my-team", "agents", "backend", "skills", "section-update");
    await mkdir(skillDir, { recursive: true });
    const original = "# Original\n\nOriginal body.\n";
    await writeFile(join(skillDir, "SKILL.md"), original, "utf8");
    const index = {
      skills: [
        {
          id: "section-update",
          title: "Section update",
          description: "Existing skill",
          path: "skills/section-update/SKILL.md",
        },
      ],
    };
    await writeFile(
      join(project, ".oh-my-team", "agents", "backend", "skills.json"),
      `${JSON.stringify(index, null, 2)}\n`,
      "utf8",
    );
    const draft = candidate("cand-bbbbbbbbbbbb", "section-update", {
      op: "update",
      targetID: "section-update",
      body:
        "Updated body.\n\n## 何时使用\n\nUse it.\n\n## 执行流程\n\nRun it.\n\n## 验证\n\nCheck it.",
    });
    await writeCandidate(project, "backend", draft);
    await expect(promoteSkillCandidate(project, "backend", draft.id)).rejects.toThrow(
      "skill body is missing required section: 边界",
    );
    expect(await readFile(join(skillDir, "SKILL.md"), "utf8")).toBe(original);
    expect(
      JSON.parse(
        await readFile(
          join(project, ".oh-my-team", "agents", "backend", "skills.json"),
          "utf8",
        ),
      ),
    ).toEqual(index);
    expect((await readCandidate(project, "backend", draft.id))?.status).toBe("draft");
  });
});
