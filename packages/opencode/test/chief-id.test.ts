import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { roleAgentIDForProject } from "@oh-my-team/core";
import {
  chooseChiefAgentID,
  derivedChiefAgentID,
  isValidChiefAgentID,
} from "../src/chief-id.js";
import plugin from "../src/index.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];
const cleanups: Array<() => void> = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-chief-id-"));
  roots.push(value);
  return value;
}

async function writeProject(
  project: string,
  projectID: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await mkdir(join(project, ".oh-my-team"), { recursive: true });
  await writeFile(
    join(project, ".oh-my-team", "project.json"),
    `${JSON.stringify(
      { version: 1, projectID, base: "main", roles: {}, ...extra },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function readProjectFile(project: string): Promise<Record<string, any>> {
  return JSON.parse(
    await readFile(join(project, ".oh-my-team", "project.json"), "utf8"),
  ) as Record<string, any>;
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

/** One fake location sharing a server-wide agent registry with other harnesses. */
function harness(
  projectRoot: string,
  registry: Map<string, any>,
  options: Record<string, string> = {},
) {
  const commands = new Map<string, any>();
  const switched: string[] = [];
  const tools = new Map<string, any>();
  const hooks: Record<string, Function> = {};
  const bus = eventBus();

  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_test" } },
    options,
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
    event: {
      subscribe: (input: { signal?: AbortSignal }) => bus.subscribe(input),
    },
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      context: async () => [],
      get: async () => ({
        projectID: "proj_test",
        location: { directory: projectRoot },
        agent: "build",
        time: {},
        model: undefined,
      }),
      switchAgent: async ({ agent }: { sessionID: string; agent: string }) => {
        switched.push(agent);
      },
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

  return { ctx, commands, switched, tools, hooks, bus };
}

async function start(
  projectRoot: string,
  registry: Map<string, any>,
  options: Record<string, string> = {},
) {
  const value = harness(projectRoot, registry, options);
  cleanups.push(await plugin.setup(value.ctx));
  return value;
}

async function writeChiefPrompt(project: string, text: string): Promise<void> {
  await writeFile(
    join(project, ".oh-my-team", "agents", "chief", "prompt.md"),
    `${text}\n`,
    "utf8",
  );
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await Promise.all(
    roots.splice(0).map((value) => rm(value, { recursive: true, force: true })),
  );
});

describe("P2-4 project-scoped Chief id", () => {
  it("keeps each project's canonical Chief and uses the legacy alias for the latest project", async () => {
    const registry = new Map<string, any>();
    const projectA = await root();
    const projectB = await root();

    const a = await start(projectA, registry);
    await a.commands.get("team-init").execute({ sessionID: "ses_a" });
    const infoA = await readProjectFile(projectA);
    const chiefA = roleAgentIDForProject(infoA.projectID, "chief");
    expect(a.switched.at(-1)).toBe(chiefA);
    expect(registry.has(chiefA)).toBe(true);
    await writeChiefPrompt(projectA, "# Chief A");
    await start(projectA, registry);

    const b = await start(projectB, registry);
    await b.commands.get("team-init").execute({ sessionID: "ses_b" });
    const infoB = await readProjectFile(projectB);
    const chiefB = roleAgentIDForProject(infoB.projectID, "chief");
    expect(b.switched.at(-1)).toBe(chiefB);
    expect(chiefB).not.toBe(chiefA);
    await writeChiefPrompt(projectB, "# Chief B");
    await start(projectB, registry);

    // Project A's own agent keeps its prompt and permissions.
    expect(registry.get(chiefA)?.system).toContain("# Chief A");
    expect(registry.get(chiefA)?.permissions).toEqual(
      registry.get(chiefB)?.permissions,
    );
    expect(registry.get(chiefB)?.system).toContain("# Chief B");

    // Legacy "chief" remains registered as the most recently loaded project.
    // This is deprecated and may point at another project on a shared server;
    // canonical ids are the isolation boundary.
    expect(registry.get("chief")?.system).toContain("# Chief B");
  });

  it("does not delete another project's Chief from an uninitialized location", async () => {
    const registry = new Map<string, any>();
    const projectA = await root();
    const a = await start(projectA, registry);
    await a.commands.get("team-init").execute({ sessionID: "ses_a" });
    const infoA = await readProjectFile(projectA);
    const chiefA = roleAgentIDForProject(infoA.projectID, "chief");
    const systemA = registry.get(chiefA)?.system;

    const projectB = await root();
    await start(projectB, registry);

    expect(registry.has(chiefA)).toBe(true);
    expect(registry.get(chiefA)?.system).toBe(systemA);
    expect(registry.get("chief")?.system).toBe(systemA);
    expect(existsSync(join(projectB, ".oh-my-team", "project.json"))).toBe(false);
  });

  it("migrates a legacy project.json to the derived Chief id once", async () => {
    const project = await root();
    await writeProject(project, "stable-project-id");
    const registry = new Map<string, any>();

    await start(project, registry);
    const derived = roleAgentIDForProject("stable-project-id", "chief");
    expect(registry.has(derived)).toBe(true);
    const saved = await readProjectFile(project);
    expect(saved.chiefAgent).toBe(derived);

    const projectFile = join(project, ".oh-my-team", "project.json");
    const before = await readFile(projectFile, "utf8");
    const beforeStat = await stat(projectFile);
    await start(project, registry);
    expect(await readFile(projectFile, "utf8")).toBe(before);
    // A rewrite uses rename with a fresh temp file, so the inode changes.
    expect((await stat(projectFile)).ino).toBe(beforeStat.ino);
  });

  it("prefers the explicit option, then project.json, then the derived id", async () => {
    const pinned = await root();
    await writeProject(pinned, "pinned-project-id", { chiefAgent: "pinned-chief" });
    const pinnedRegistry = new Map<string, any>();
    await start(pinned, pinnedRegistry);
    expect(pinnedRegistry.has("pinned-chief")).toBe(true);
    expect(pinnedRegistry.has(roleAgentIDForProject("pinned-project-id", "chief"))).toBe(
      false,
    );
    expect((await readProjectFile(pinned)).chiefAgent).toBe("pinned-chief");

    const explicit = await root();
    await writeProject(explicit, "explicit-project-id", {
      chiefAgent: "pinned-chief",
    });
    const explicitRegistry = new Map<string, any>();
    await start(explicit, explicitRegistry, { agentID: "explicit-chief" });
    expect(explicitRegistry.has("explicit-chief")).toBe(true);
    expect(explicitRegistry.has("pinned-chief")).toBe(false);
    // The resolved id is portable, so the next device sees the same Chief.
    expect((await readProjectFile(explicit)).chiefAgent).toBe("explicit-chief");
  });

  it("rejects reserved and malformed ids in favor of the derived id", () => {
    const project = { projectID: "reserved-project-id" };
    const derived = derivedChiefAgentID(project.projectID);
    for (const explicit of ["build", "Build", "plan", "general", "bad id", ".."]) {
      expect(chooseChiefAgentID(project, explicit)).toBe(derived);
      expect(isValidChiefAgentID(explicit)).toBe(false);
    }
    expect(chooseChiefAgentID(project, "pinned-chief")).toBe("pinned-chief");
    expect(isValidChiefAgentID("pinned-chief")).toBe(true);
  });

  it("repairs a reserved chiefAgent from project.json without touching built-ins", async () => {
    const project = await root();
    await writeProject(project, "reserved-project-id", { chiefAgent: "Build" });
    const registry = new Map<string, any>([
      [
        "build",
        {
          name: "build",
          description: "built-in build agent",
          mode: "primary",
          hidden: false,
          permissions: [],
          system: "built-in build prompt",
        },
      ],
    ]);

    await start(project, registry);
    const derived = roleAgentIDForProject("reserved-project-id", "chief");
    expect(registry.has(derived)).toBe(true);
    expect((await readProjectFile(project)).chiefAgent).toBe(derived);
    expect(registry.get("build")?.system).toBe("built-in build prompt");
    expect(registry.get("Build")).toBeUndefined();
  });

  it("ignores an explicit reserved agentID and keeps the built-in untouched", async () => {
    const project = await root();
    await writeProject(project, "explicit-reserved-project-id");
    const registry = new Map<string, any>([
      [
        "plan",
        {
          name: "plan",
          description: "built-in plan agent",
          mode: "primary",
          hidden: false,
          permissions: [],
          system: "built-in plan prompt",
        },
      ],
    ]);

    await start(project, registry, { agentID: "plan" });
    const derived = roleAgentIDForProject("explicit-reserved-project-id", "chief");
    expect(registry.has(derived)).toBe(true);
    expect((await readProjectFile(project)).chiefAgent).toBe(derived);
    expect(registry.get("plan")?.system).toBe("built-in plan prompt");
  });

  it("resolves the same Chief id on another device from project.json", async () => {
    const source = await root();
    await writeProject(source, "shared-project-id");
    const sourceRegistry = new Map<string, any>();
    await start(source, sourceRegistry);
    const shared = await readProjectFile(source);
    expect(shared.chiefAgent).toBe(roleAgentIDForProject("shared-project-id", "chief"));

    const copied = await root();
    await mkdir(join(copied, ".oh-my-team"), { recursive: true });
    await copyFile(
      join(source, ".oh-my-team", "project.json"),
      join(copied, ".oh-my-team", "project.json"),
    );
    const copiedRegistry = new Map<string, any>();
    await start(copied, copiedRegistry);

    expect(copiedRegistry.has(shared.chiefAgent)).toBe(true);
    expect((await readProjectFile(copied)).chiefAgent).toBe(shared.chiefAgent);
  });
});
