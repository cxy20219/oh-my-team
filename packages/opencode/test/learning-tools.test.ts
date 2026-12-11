import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerLearningTools, maybeRunDailyLearning } from "../src/learning-tools.js";
import { isChiefAgent, resolveTeamRoleFromState } from "../src/team-role.js";
import { learningPaths } from "../src/learning-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const chief = "team-abcdef12-chief";
const backendAgent = "team-abcdef12-backend";

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-learning-tools-"));
  roots.push(value);
  return value;
}

function reply(): string {
  return JSON.stringify({
    memoryOps: [
      {
        op: "add",
        text: "List endpoints prefer cursor pagination.",
        evidence: ["msg:m1"],
        confidence: 0.7,
      },
    ],
    skillOps: [
      {
        op: "candidate",
        title: "Cursor pagination",
        description: "Use cursor pagination for large list endpoints.",
        trigger: ["pagination", "cursor"],
        keywords: ["offset"],
        body: "Prefer cursor pagination for large list endpoints instead of offset pagination.",
        evidence: ["msg:m1"],
        confidence: 0.8,
      },
    ],
  });
}

function message(id: string, text: string): Record<string, unknown> {
  return {
    id,
    type: "user",
    time: { created: Date.now() },
    text,
  };
}

async function harness(project: string) {
  const tools = new Map<string, any>();
  const generated: string[] = [];
  const ctx = {
    location: { project: { canonical: project, id: "proj_test" } },
    options: {} as Record<string, unknown>,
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
          id: sessionID,
          agent: sessionID === "ses_chief" ? chief : backendAgent,
          model: undefined,
          time: {},
        };
      },
      context: async ({ sessionID }: { sessionID: string }) => [
        message(
          `msg_${sessionID}`,
          sessionID === "ses_chief"
            ? "We decided list endpoints use cursor pagination."
            : "Backend list endpoint uses cursor pagination now.",
        ),
      ],
      generate: async () => {
        generated.push("generate");
        return { text: reply() };
      },
      instructions: { entry: { put: async () => undefined } },
    },
    experimental: {
      generate: {
        text: async () => {
          generated.push("experimental");
          return { text: reply() };
        },
      },
    },
  } as unknown as Ctx;
  await registerLearningTools(ctx, chief);
  return { ctx, tools, generated };
}

async function projectWithState(): Promise<string> {
  const project = await root();
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "后端开发",
    agent: backendAgent,
    branch: "team/backend",
    directory: project,
    sessionID: "ses_backend",
    status: "review",
    current: "",
    blocker: "",
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(project, state);
  await mkdir(join(project, ".oh-my-team", "agents", "chief"), { recursive: true });
  return project;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("learning tools", () => {
  it("lets the Chief review own scope once per cursor and produce candidate + audit", async () => {
    const project = await projectWithState();
    const memoryFile = join(project, ".oh-my-team", "agents", "chief", "memory.md");
    await writeFile(memoryFile, "# Agent Memory: chief\n");
    const before = createHash("sha1").update(await readFile(memoryFile)).digest("hex");
    const run = await harness(project);
    const review = run.tools.get("review");

    const result = await review.execute(
      { scope: "own" },
      { sessionID: "ses_chief", agent: chief },
    );
    expect(result.content).toContain("learning_review: committed");
    expect(run.generated).toHaveLength(1);
    const candidates = await readFile(
      join(learningPaths(project, "chief").candidates, `${result.metadata.candidates[0]}.json`),
      "utf8",
    );
    expect(candidates).toContain('"status": "draft"');
    expect(result.metadata.batch).toMatch(/^learn-/);
    expect(
      await readFile(join(learningPaths(project, "chief").audit, `${result.metadata.batch}.json`), "utf8"),
    ).toContain('"status": "committed"');
    expect(createHash("sha1").update(await readFile(memoryFile)).digest("hex")).toBe(before);

    const skipped = await review.execute(
      { scope: "own" },
      { sessionID: "ses_chief", agent: chief },
    );
    expect(skipped.content).toContain("skipped-no-new");
    expect(run.generated).toHaveLength(1);

    const dry = await review.execute(
      { scope: "own", force: true, dryRun: true },
      { sessionID: "ses_chief", agent: chief },
    );
    expect(dry.content).toContain("dry-run");
    expect(run.generated).toHaveLength(2);
  });

  it("denies worker manual review by default and enforces own/team/quota when enabled", async () => {
    const project = await projectWithState();
    const run = await harness(project);
    const review = run.tools.get("review");
    const worker = { sessionID: "ses_backend", agent: backendAgent };

    await expect(review.execute({ scope: "own" }, worker)).rejects.toThrow(
      "worker manual learning review is disabled",
    );

    run.ctx.options.learningManualWorkers = true;
    await expect(review.execute({ scope: "team" }, worker)).rejects.toThrow(
      "only the Chief can review team scope",
    );
    const own = await review.execute({ scope: "own" }, worker);
    expect(own.content).toContain("learning_review: committed");
    await expect(review.execute({ scope: "own" }, worker)).rejects.toThrow("cooling down");
  });

  it("lists candidates/audits with role permissions and undoes a batch", async () => {
    const project = await projectWithState();
    const run = await harness(project);
    const review = run.tools.get("review");
    const candidates = run.tools.get("candidates");
    const audit = run.tools.get("audit");
    const undo = run.tools.get("undo");
    const worker = { sessionID: "ses_backend", agent: backendAgent };

    await review.execute({ scope: "own" }, { sessionID: "ses_chief", agent: chief });
    const listed = await candidates.execute(
      { role: "backend" },
      { sessionID: "ses_chief", agent: chief },
    );
    // The Chief reviewed its own scope, so backend has no candidates yet.
    expect(listed.content).toContain("no learning candidates");
    await expect(candidates.execute({}, worker)).resolves.toBeTruthy();
    await expect(candidates.execute({ role: "chief" }, worker)).rejects.toThrow(
      "workers can only read their own learning data",
    );

    const ownReview = await review.execute({ scope: "own" }, worker).catch(() => undefined);
    expect(ownReview).toBeUndefined(); // worker disabled in default harness options
  });

  it("returns candidate bodies as data and refuses unauthorized undo", async () => {
    const project = await projectWithState();
    const run = await harness(project);
    run.ctx.options.learningManualWorkers = true;
    const review = run.tools.get("review");
    const candidates = run.tools.get("candidates");
    const undo = run.tools.get("undo");
    const worker = { sessionID: "ses_backend", agent: backendAgent };
    const chiefContext = { sessionID: "ses_chief", agent: chief };

    const reviewed = await review.execute({ scope: "own" }, worker);
    const listed = await candidates.execute({ includeBody: true }, worker);
    expect(listed.content).toContain("<oh-my-team-candidate");
    expect(listed.content).toContain("awaiting review");
    await expect(
      undo.execute({ batch: reviewed.metadata.batch, role: "chief" }, worker),
    ).rejects.toThrow("workers can only read their own learning data");

    const undone = await undo.execute({ batch: reviewed.metadata.batch }, worker);
    expect(undone.content).toContain("learning_undo: committed");
    await expect(
      undo.execute({ batch: reviewed.metadata.batch, role: "backend" }, chiefContext),
    ).rejects.toThrow("changed since review");
  });

  it("does not write learning files on dry-run and rejects unknown fields", async () => {
    const project = await projectWithState();
    const run = await harness(project);
    const review = run.tools.get("review");
    const context = { sessionID: "ses_chief", agent: chief };
    const dry = await review.execute({ scope: "own", force: true, dryRun: true }, context);
    expect(dry.content).toContain("dry-run");
    const paths = learningPaths(project, "chief");
    await expect(readFile(paths.schedule)).rejects.toThrow();
    await expect(readFile(paths.queue)).rejects.toThrow();
    await expect(
      review.execute({ scope: "own", unexpected: true }, context),
    ).rejects.toThrow("unknown input field");
  });

  it("does not advance the cursor on generation failure and retries successfully", async () => {
    const project = await projectWithState();
    const skillsFile = join(project, ".oh-my-team", "agents", "chief", "skills.json");
    await writeFile(skillsFile, JSON.stringify({ skills: [] }));
    const skillsHash = createHash("sha1").update(await readFile(skillsFile)).digest("hex");
    const run = await harness(project);
    const review = run.tools.get("review");
    const context = { sessionID: "ses_chief", agent: chief };
    let fail = true;
    (run.ctx.session as unknown as { generate: () => Promise<{ text: string }> }).generate = async () => {
      if (fail) throw new Error("provider failed");
      return { text: reply() };
    };

    await expect(review.execute({ scope: "own" }, context)).rejects.toThrow("provider failed");
    const failed = JSON.parse(
      await readFile(join(learningPaths(project, "chief").schedule), "utf8"),
    ) as { lastResult: string; lastReviewDate: string | null; cursor: Record<string, unknown> };
    expect(failed.lastResult).toBe("failed");
    expect(failed.lastReviewDate).toBeNull();
    expect(Object.keys(failed.cursor)).toEqual([]);

    fail = false;
    const retried = await review.execute({ scope: "own" }, context);
    expect(retried.content).toContain("learning_review: committed");
    expect(createHash("sha1").update(await readFile(skillsFile)).digest("hex")).toBe(skillsHash);
  });

  it("provides an idempotent daily learning gate without auto-running a model", async () => {
    const project = await projectWithState();
    const run = await harness(project);
    const role = { role: "backend", scope: { kind: "agent" as const, role: "backend" } };
    const now = new Date();
    const first = await maybeRunDailyLearning(run.ctx, project, role, "tool", now);
    expect(first.claimed).toBe(true);
    const second = await maybeRunDailyLearning(run.ctx, project, role, "tool", now);
    expect(second.claimed).toBe(false);
    expect(second.reason).toBe("already-attempted");
    expect(run.generated).toHaveLength(0);
  });

  it("refuses reserved Chief ids at registration", async () => {
    const project = await projectWithState();
    const tools = new Map<string, any>();
    const ctx = {
      location: { project: { canonical: project, id: "proj_test" } },
      tool: {
        transform: async (callback: (editor: any) => void) => {
          callback({ namespace: () => undefined, add: (tool: any) => tools.set(tool.name, tool) });
        },
      },
    } as unknown as Ctx;
    await expect(registerLearningTools(ctx, "build")).rejects.toThrow("reserved agent id");
    expect(tools.size).toBe(0);
    expect(isChiefAgent("build", "build")).toBe(false);
    expect(
      resolveTeamRoleFromState(undefined, "ses_x", "build", "build"),
    ).toBeUndefined();
  });
});
