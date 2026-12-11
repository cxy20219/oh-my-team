import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerLearningTools } from "../src/learning-tools.js";
import {
  ensureLearningWorkspace,
  learningDeviceID,
  mergeSchedule,
  readSchedule,
} from "../src/learning-store.js";
import { ensureProjectWorkspace } from "../src/memory-store.js";
import { dateKey } from "../src/learning-cursor.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const chiefID = "team-abcdef12-chief";
const backendAgent = "team-abcdef12-backend";

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-review-"));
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
  });
}

function contextMessage(id: string, text: string): Record<string, unknown> {
  return { id, type: "user", time: { created: Date.now() }, text };
}

function harness(project: string) {
  const tools = new Map<string, any>();
  let generateCalls = 0;
  const ctx = {
    location: { project: { canonical: project, id: "proj_verify" } },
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
        const known = ["ses_chief", "ses_backend"];
        if (!known.includes(sessionID)) throw new Error("missing");
        return {
          id: sessionID,
          agent: sessionID === "ses_chief" ? chiefID : backendAgent,
          model: undefined,
          time: {},
        };
      },
      context: async ({ sessionID }: { sessionID: string }) => [
        contextMessage(
          "msg_1",
          sessionID === "ses_chief"
            ? "Chief decides list endpoints use cursor pagination."
            : "Backend list endpoint uses cursor pagination.",
        ),
      ],
      generate: async () => {
        generateCalls += 1;
        return { text: reply() };
      },
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;
  return { ctx, tools, generateCalls: () => generateCalls };
}

async function projectWithWorker(): Promise<string> {
  const project = await root();
  await ensureProjectWorkspace(project, "main");
  await ensureLearningWorkspace(project, "chief");
  const state = createTeamState(project, "main");
  state.sessions.push({
    role: "backend",
    title: "Backend",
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
  return project;
}

const chief = { sessionID: "ses_chief", agent: chiefID };
const worker = { sessionID: "ses_backend", agent: backendAgent };

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("self-improve P1 verification: learning_review authorization and limits", () => {
  it("allows the Chief, rejects workers by default, and never writes active memory", async () => {
    const project = await projectWithWorker();
    const run = harness(project);
    await registerLearningTools(run.ctx, chiefID);
    const review = run.tools.get("review");

    await expect(review.execute({ scope: "own" }, worker)).rejects.toThrow(
      "worker manual learning review is disabled",
    );
    expect(run.generateCalls()).toBe(0);

    const memoryFile = join(project, ".oh-my-team", "agents", "chief", "memory.md");
    const before = createHash("sha1").update(await readFile(memoryFile)).digest("hex");
    const result = await review.execute({ scope: "own" }, chief);
    expect(result.content).toContain("learning_review: committed");
    expect(run.generateCalls()).toBe(1);
    expect(createHash("sha1").update(await readFile(memoryFile)).digest("hex")).toBe(before);

    const skipped = await review.execute({ scope: "own" }, chief);
    expect(skipped.content).toContain("skipped-no-new");
    expect(run.generateCalls()).toBe(1);
  });

  it("limits manual workers to own scope with cooldown and a 3/day quota", async () => {
    const project = await projectWithWorker();
    const run = harness(project);
    run.ctx.options.learningManualWorkers = true;
    await registerLearningTools(run.ctx, chiefID);
    const review = run.tools.get("review");

    await expect(review.execute({ scope: "team" }, worker)).rejects.toThrow(
      "only the Chief can review team scope",
    );
    const own = await review.execute({ scope: "own" }, worker);
    expect(own.content).toContain("learning_review: committed");
    await expect(review.execute({ scope: "own" }, worker)).rejects.toThrow("cooling down");

    // Simulate exhausted daily quota with an old cooldown timestamp.
    await ensureLearningWorkspace(project, "backend");
    const schedule = await readSchedule(project, "backend");
    const today = dateKey(new Date(), schedule.timezone);
    await mergeSchedule(project, "backend", {
      deviceID: await learningDeviceID(project),
      manual: {
        date: today,
        count: 3,
        lastAt: new Date(Date.now() - 120_000).toISOString(),
      },
    });
    await expect(review.execute({ scope: "own" }, worker)).rejects.toThrow(
      /limit reached \(3\/day\)/,
    );
  });

  it("rejects unknown callers, unknown target roles and extra/invalid input", async () => {
    const project = await projectWithWorker();
    const run = harness(project);
    run.ctx.options.learningManualWorkers = true;
    await registerLearningTools(run.ctx, chiefID);
    const review = run.tools.get("review");
    const candidates = run.tools.get("candidates");

    await expect(
      review.execute({ scope: "own" }, { sessionID: "ses_unknown", agent: "unknown-agent" }),
    ).rejects.toThrow("only available to team agents");
    await expect(
      review.execute({ scope: "own", extra: true } as never, chief),
    ).rejects.toThrow("unknown input field");
    await expect(
      review.execute({ scope: "own", force: "yes" } as never, chief),
    ).rejects.toThrow("force must be a boolean");
    await expect(
      review.execute({ scope: "invalid" } as never, chief),
    ).rejects.toThrow("invalid scope");
    await expect(
      candidates.execute({ role: "../outside" }, chief),
    ).rejects.toThrow("invalid role");
  });
});
