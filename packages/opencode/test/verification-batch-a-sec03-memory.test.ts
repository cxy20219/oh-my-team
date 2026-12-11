import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { registerMemoryTools } from "../src/memory-tools.js";
import { ensureProjectWorkspace, readEntries } from "../src/memory-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-sec03-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

interface Harness {
  ctx: Ctx;
  tools: Map<string, any>;
  injected: Array<{ sessionID: string; key: string; value: string }>;
}

function harness(projectRoot: string): Harness {
  const tools = new Map<string, any>();
  const injected: Array<{ sessionID: string; key: string; value: string }> = [];
  const ctx = {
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
      instructions: {
        entry: {
          put: async (input: { sessionID: string; key: string; value: string }) => {
            injected.push(input);
          },
        },
      },
    },
  } as unknown as Ctx;
  return { ctx, tools, injected };
}

async function stateWithBackend(projectRoot: string): Promise<void> {
  const state = createTeamState(projectRoot, "main");
  state.sessions.push({
    role: "backend",
    title: "Backend",
    agent: "team-fake-backend",
    branch: "team/backend",
    directory: projectRoot,
    sessionID: "ses_backend",
    status: "running",
    current: "work",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await writeTeamState(projectRoot, state);
}

const WORKER = { sessionID: "ses_backend", agent: "team-fake-backend" };
const CHIEF = { sessionID: "ses_chief", agent: "chief" };

describe("batch A verification: SEC-03 team memory ownership", () => {
  it("allows worker team remember/own forget, keeps team maintenance Chief-only", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await stateWithBackend(project);
    const run = harness(project);
    await registerMemoryTools(run.ctx, "chief");

    const workerTeam = await run.tools.get("remember").execute(
      { text: "worker team fact", scope: "team" },
      WORKER,
    );
    expect(workerTeam.content).toContain("team");
    await run.tools.get("remember").execute(
      { text: "chief team fact", scope: "team" },
      CHIEF,
    );
    const team = await readEntries(project, { kind: "team" });
    const workerEntry = team.find((entry) => entry.text === "worker team fact")!;
    const chiefEntry = team.find((entry) => entry.text === "chief team fact")!;

    await expect(
      run.tools.get("forget").execute({ id: chiefEntry.id, scope: "team" }, WORKER),
    ).rejects.toThrow(/only forget team entries they added/);
    await run.tools.get("forget").execute({ id: workerEntry.id, scope: "team" }, WORKER);
    expect((await readEntries(project, { kind: "team" })).map((entry) => entry.text)).toEqual([
      "chief team fact",
    ]);

    for (const [name, input] of [
      ["apply", { scope: "team", ops: [{ op: "add", text: "poisoned" }] }],
      ["undo", { scope: "team" }],
      ["tidy", { scope: "team" }],
    ] as const) {
      await expect(run.tools.get(name).execute(input, WORKER)).rejects.toThrow(
        /team memory maintenance is Chief-only/,
      );
    }

    // A worker may still write its own memory, and it is injected.
    const own = await run.tools.get("remember").execute(
      { text: "worker own fact", scope: "own" },
      WORKER,
    );
    expect(own.content).toContain("agent:backend");
    expect(
      (await readEntries(project, { kind: "agent", role: "backend" }))[0]?.text,
    ).toBe("worker own fact");
    expect(
      run.injected.some(
        (entry) =>
          entry.sessionID === "ses_backend" &&
          entry.value.includes('scope="agent:backend"') &&
          entry.value.includes("worker own fact"),
      ),
    ).toBe(true);
  });

  it("allows the Chief to write team memory and keeps worker reads/injection working", async () => {
    const project = await root();
    await ensureProjectWorkspace(project, "main");
    await stateWithBackend(project);

    const run = harness(project);
    await registerMemoryTools(run.ctx, "chief");

    const saved = await run.tools.get("remember").execute(
      { text: "chief team fact", scope: "team", pinned: true },
      CHIEF,
    );
    expect(saved.content).toContain("team");
    expect((await readEntries(project, { kind: "team" }))[0]?.text).toBe("chief team fact");

    // Team writes are injected into every team session, including workers.
    expect(
      run.injected.some(
        (entry) =>
          entry.sessionID === "ses_backend" &&
          entry.value.includes('scope="team"') &&
          entry.value.includes("chief team fact"),
      ),
    ).toBe(true);

    // Worker reads remain available.
    const recalled = await run.tools.get("recall").execute({ scope: "team" }, WORKER);
    expect(recalled.content).toContain("chief team fact");

    const usage = await run.tools.get("usage").execute({}, WORKER);
    expect(usage.content).toContain("team:");
    expect(usage.content).toContain("agent:backend");
  });
});
