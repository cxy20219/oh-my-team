import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { roleAgentIDForProject } from "@oh-my-team/core";
import plugin from "../src/index.js";
import {
  LEGACY_CHIEF_AGENT_ID,
  chooseChiefAgentID,
  derivedChiefAgentID,
  resolveChiefAgentID,
} from "../src/chief-id.js";
import { ensureProjectInfo, projectFile } from "../src/project-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-verify-p24-"));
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

async function writeChiefPrompt(project: string, text: string): Promise<void> {
  await writeFile(
    join(project, ".oh-my-team", "agents", "chief", "prompt.md"),
    `${text}\n`,
    "utf8",
  );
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
            if (queue.length > 0) return { value: queue.shift(), done: false };
            if (closed) return { value: undefined, done: true };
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

/**
 * One fake location sharing the server-wide agent registry. The location can be
 * repointed between plugin.setup calls to model a multi-project server.
 */
function sharedHarness(registry: Map<string, any>) {
  const bus = eventBus();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const hooks: Record<string, Function> = {};
  const ctx = {
    location: { project: { canonical: "", id: "proj_shared" } },
    options: {} as Record<string, unknown>,
    command: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: (command: any) => commands.set(command.name, command) });
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    event: { subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input) },
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      context: async () => [],
      get: async () => ({
        projectID: "proj_shared",
        location: { directory: ctx.location.project.canonical },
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
  return { ctx, commands, tools, hooks };
}

async function start(
  run: ReturnType<typeof sharedHarness>,
  project: string,
  options: Record<string, unknown> = {},
): Promise<void> {
  run.ctx.location.project.canonical = project;
  run.ctx.options = options;
  cleanups.push(await plugin.setup(run.ctx));
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("batch C verification: P2-4 project-scoped Chief id", () => {
  it("keeps two projects' Chief agents distinct while legacy alias follows the latest", async () => {
    const registry = new Map<string, any>();
    const projectA = await root();
    const projectB = await root();
    await writeProject(projectA, "project-a");
    await writeProject(projectB, "project-b");
    await writeChiefPrompt(projectA, "# Chief A");
    await writeChiefPrompt(projectB, "# Chief B");
    const run = sharedHarness(registry);

    await start(run, projectA);
    const chiefA = derivedChiefAgentID("project-a");
    expect(registry.has(chiefA)).toBe(true);
    expect(registry.get(chiefA)?.system).toContain("# Chief A");
    expect(registry.has(LEGACY_CHIEF_AGENT_ID)).toBe(true);

    await start(run, projectB);
    const chiefB = derivedChiefAgentID("project-b");
    expect(chiefB).not.toBe(chiefA);
    expect(registry.has(chiefA)).toBe(true);
    expect(registry.get(chiefA)?.system).toContain("# Chief A");
    expect(registry.has(chiefB)).toBe(true);
    expect(registry.get(chiefB)?.system).toContain("# Chief B");

    // Legacy alias remains registered but is explicitly the latest project's.
    expect(registry.get(LEGACY_CHIEF_AGENT_ID)?.system).toContain("# Chief B");
    expect((await readProject(projectA)).chiefAgent).toBe(chiefA);
    expect((await readProject(projectB)).chiefAgent).toBe(chiefB);
  });

  it("does not delete another project's Chief from an uninitialized location", async () => {
    const registry = new Map<string, any>();
    const projectA = await root();
    await writeProject(projectA, "project-a");
    await writeChiefPrompt(projectA, "# Chief A");
    const run = sharedHarness(registry);
    await start(run, projectA);
    const chiefA = derivedChiefAgentID("project-a");
    const systemA = registry.get(chiefA)?.system;

    const projectC = await root();
    await start(run, projectC);

    expect(registry.has(chiefA)).toBe(true);
    expect(registry.get(chiefA)?.system).toBe(systemA);
    expect(registry.get(LEGACY_CHIEF_AGENT_ID)?.system).toBe(systemA);
    expect(await readProject(projectC).catch(() => undefined)).toBeUndefined();
  });

  it("migrates a legacy project.json once and stays idempotent", async () => {
    const project = await root();
    await writeProject(project, "legacy-project-id");
    const derived = roleAgentIDForProject("legacy-project-id", "chief");

    const resolved = await resolveChiefAgentID(project);
    expect(resolved.agentID).toBe(derived);
    expect(resolved.migrated).toBe(true);
    expect((await readProject(project)).chiefAgent).toBe(derived);

    const before = await stat(projectFile(project), { bigint: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const again = await resolveChiefAgentID(project);
    expect(again.agentID).toBe(derived);
    expect(again.migrated).toBe(false);
    const after = await stat(projectFile(project), { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
  });

  it("prefers explicit option over project.json and project.json over derived", async () => {
    const info = await ensureProjectInfo(await root(), "main");
    expect(chooseChiefAgentID(info)).toBe(derivedChiefAgentID(info.projectID));
    expect(
      chooseChiefAgentID({ projectID: info.projectID, chiefAgent: "stored-chief" }),
    ).toBe("stored-chief");
    expect(
      chooseChiefAgentID(
        { projectID: info.projectID, chiefAgent: "stored-chief" },
        "explicit-chief",
      ),
    ).toBe("explicit-chief");

    const project = await root();
    await writeProject(project, "priority-project", { chiefAgent: "stored-chief" });
    expect((await resolveChiefAgentID(project)).agentID).toBe("stored-chief");
    expect((await resolveChiefAgentID(project, "explicit-chief")).agentID).toBe(
      "explicit-chief",
    );
    expect((await readProject(project)).chiefAgent).toBe("explicit-chief");
    // stored value now wins over the derived id for later callers
    expect((await resolveChiefAgentID(project)).agentID).toBe("explicit-chief");
  });

  it("registers the explicit option during setup instead of the stored id", async () => {
    const project = await root();
    await writeProject(project, "explicit-project", { chiefAgent: "pinned-chief" });
    const registry = new Map<string, any>();
    const run = sharedHarness(registry);
    await start(run, project, { agentID: "explicit-chief" });

    expect(registry.has("explicit-chief")).toBe(true);
    expect(registry.has("pinned-chief")).toBe(false);
    expect(registry.has(LEGACY_CHIEF_AGENT_ID)).toBe(true);
    expect((await readProject(project)).chiefAgent).toBe("explicit-chief");
  });
});
