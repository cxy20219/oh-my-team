import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { roleAgentIDForProject } from "@oh-my-team/core";
import plugin from "../src/index.js";
import {
  chooseChiefAgentID,
  derivedChiefAgentID,
  isValidChiefAgentID,
} from "../src/chief-id.js";
import { logFile } from "../src/logger.js";
import { projectFile } from "../src/project-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const cleanups: Array<() => void> = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-inc02-"));
  roots.push(value);
  return value;
}

async function writeProject(
  project: string,
  projectID: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await mkdir(join(project, ".oh-my-team", "agents", "chief"), { recursive: true });
  await writeFile(
    projectFile(project),
    `${JSON.stringify(
      { version: 1, projectID, base: "main", roles: {}, ...extra },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function readProject(project: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(projectFile(project), "utf8")) as Record<string, any>;
}

function eventBus() {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    subscribe(input: { signal?: AbortSignal }) {
      input.signal?.addEventListener(
        "abort",
        () => {
          closed = true;
          wake?.();
        },
        { once: true },
      );
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          while (true) {
            if (closed) return { value: undefined, done: true };
            if (queue.length > 0) return { value: queue.shift(), done: false };
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = undefined;
          }
        },
      };
    },
  };
}

function builtIns(): Map<string, any> {
  const registry = new Map<string, any>();
  for (const id of ["build", "plan", "general"]) {
    registry.set(id, {
      name: id,
      description: `built-in ${id}`,
      mode: "primary",
      hidden: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      system: `built-in ${id} prompt`,
    });
  }
  return registry;
}

function harness(projectRoot: string, registry: Map<string, any>) {
  const bus = eventBus();
  const updates: string[] = [];
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_verify" } },
    options: {} as Record<string, unknown>,
    command: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: () => undefined });
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({ namespace: () => undefined, add: () => undefined });
      },
    },
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      hook: async () => undefined,
      context: async () => [],
      get: async () => ({
        projectID: "proj_verify",
        location: { directory: projectRoot },
        agent: "build",
        time: {},
        model: undefined,
      }),
      switchAgent: async () => undefined,
      prompt: async () => undefined,
      create: async () => ({ id: "ses_created" }),
      instructions: { entry: { put: async () => undefined } },
    },
    agent: {
      get: async ({ agentID }: { agentID: string }) => {
        const agent = registry.get(agentID);
        if (!agent) throw new Error("agent not found");
        return { data: agent };
      },
      transform: async (callback: (editor: any) => void) => {
        callback({
          get: (agentID: string) => registry.get(agentID),
          remove: (agentID: string) => registry.delete(agentID),
          update: (agentID: string, update: (agent: any) => void) => {
            updates.push(agentID);
            const current = registry.get(agentID) ?? {
              name: agentID,
              description: "",
              mode: "primary",
              hidden: false,
              permissions: [],
            };
            const next = { ...current };
            update(next);
            registry.set(agentID, next);
          },
        });
      },
    },
  } as unknown as Ctx;
  return { ctx, updates, bus };
}

async function start(
  projectRoot: string,
  registry: Map<string, any>,
  options: Record<string, unknown> = {},
) {
  const run = harness(projectRoot, registry);
  run.ctx.options = options;
  cleanups.push(await plugin.setup(run.ctx));
  return run;
}

async function waitForLog(project: string, text: string): Promise<void> {
  const file = logFile(project);
  const start = Date.now();
  while (Date.now() - start < 2_000) {
    try {
      if ((await readFile(file, "utf8")).includes(text)) return;
    } catch {
      // log not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`log did not contain ${text}`);
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("INC-02 verification: reserved Chief ids", () => {
  it("falls back to the derived id for explicit reserved ids in any case and logs WARN", async () => {
    const project = await root();
    await writeProject(project, "inc02-explicit");
    const derived = roleAgentIDForProject("inc02-explicit", "chief");
    const registry = builtIns();

    for (const value of ["build", "plan", "general", "BUILD", "Plan", "General"]) {
      const run = await start(project, registry, { agentID: value });
      expect(registry.has(derived)).toBe(true);
      expect(registry.get(value.toLowerCase())?.system).toBe(
        `built-in ${value.toLowerCase()} prompt`,
      );
      expect(run.updates).not.toContain(value.toLowerCase());
      expect((await readProject(project)).chiefAgent).toBe(derived);
      await waitForLog(project, "ignored invalid chief agent option");
      await waitForLog(project, `"agentID":"${value}"`);
    }
    expect(registry.has("build")).toBe(true);
    expect(registry.has("plan")).toBe(true);
    expect(registry.has("general")).toBe(true);
  });

  it("repairs a reserved chiefAgent from project.json and never updates the built-in", async () => {
    const project = await root();
    await writeProject(project, "inc02-stored", { chiefAgent: "Build" });
    const derived = roleAgentIDForProject("inc02-stored", "chief");
    const registry = builtIns();

    const run = await start(project, registry);

    expect(registry.has(derived)).toBe(true);
    expect(registry.get("build")?.system).toBe("built-in build prompt");
    expect(registry.get("Build")).toBeUndefined();
    expect(run.updates).not.toContain("build");
    expect(run.updates).not.toContain("Build");
    expect((await readProject(project)).chiefAgent).toBe(derived);
    await waitForLog(project, "repaired invalid chiefAgent in project.json");
    await waitForLog(project, '"agentID":"Build"');
  });

  it("keeps a legal custom id and lets an explicit valid id beat project.json", async () => {
    const stored = await root();
    await writeProject(stored, "inc02-custom", { chiefAgent: "custom-chief" });
    const storedRegistry = builtIns();
    const storedRun = await start(stored, storedRegistry);
    expect(storedRegistry.has("custom-chief")).toBe(true);
    expect(storedRun.updates).toContain("custom-chief");
    expect(storedRegistry.get("build")?.system).toBe("built-in build prompt");

    const explicit = await root();
    await writeProject(explicit, "inc02-explicit-valid", { chiefAgent: "stored-chief" });
    const explicitRegistry = builtIns();
    const explicitRun = await start(explicit, explicitRegistry, {
      agentID: "explicit-chief",
    });
    expect(explicitRegistry.has("explicit-chief")).toBe(true);
    expect(explicitRegistry.has("stored-chief")).toBe(false);
    expect(explicitRun.updates).toContain("explicit-chief");
    expect((await readProject(explicit)).chiefAgent).toBe("explicit-chief");
  });

  it("falls back to the derived id when an invalid explicit id overrides a valid stored one", async () => {
    const project = await root();
    await writeProject(project, "inc02-override", { chiefAgent: "stored-chief" });
    const derived = roleAgentIDForProject("inc02-override", "chief");
    const registry = builtIns();
    const run = await start(project, registry, { agentID: "PLAN" });

    expect(registry.has(derived)).toBe(true);
    expect(registry.has("stored-chief")).toBe(false);
    expect(registry.has("plan")).toBe(true);
    expect(run.updates).not.toContain("plan");
    expect((await readProject(project)).chiefAgent).toBe(derived);
  });

  it("migrates a legacy project.json once and keeps the derived field stable", async () => {
    const project = await root();
    await writeProject(project, "inc02-legacy");
    const derived = derivedChiefAgentID("inc02-legacy");
    const registry = builtIns();

    await start(project, registry);
    expect((await readProject(project)).chiefAgent).toBe(derived);
    const first = await readFile(projectFile(project), "utf8");
    const firstStat = await stat(projectFile(project), { bigint: true });

    await new Promise((resolve) => setTimeout(resolve, 30));
    await start(project, registry);
    expect(await readFile(projectFile(project), "utf8")).toBe(first);
    const secondStat = await stat(projectFile(project), { bigint: true });
    expect(secondStat.ino).toBe(firstStat.ino);
    expect(secondStat.mtimeNs).toBe(firstStat.mtimeNs);
    expect((await readProject(project)).chiefAgent).toBe(derived);
  });

  it("validates ids purely and rejects reserved/malformed values", () => {
    const project = { projectID: "pure-inc02" };
    const derived = derivedChiefAgentID(project.projectID);
    for (const value of ["build", "PLAN", "general", "bad id", "..", ""]) {
      expect(isValidChiefAgentID(value)).toBe(false);
      expect(chooseChiefAgentID(project, value)).toBe(derived);
    }
    expect(isValidChiefAgentID("custom-chief")).toBe(true);
    expect(chooseChiefAgentID(project, "custom-chief")).toBe("custom-chief");
    expect(
      chooseChiefAgentID({ projectID: project.projectID, chiefAgent: "build" }),
    ).toBe(derived);
  });
});
