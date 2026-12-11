import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerMemoryHooks } from "../src/memory-hooks.js";
import { ensureProjectInfo } from "../src/project-store.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-auto-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

function hookCtx(
  root: string,
  hooks: Record<string, Function>,
  entries: string[],
): Ctx {
  return {
    location: { project: { canonical: root } },
    session: {
      hook: async (name: string, callback: Function) => {
        hooks[name] = callback;
      },
      instructions: {
        entry: {
          put: async (input: { value: string }) => {
            entries.push(input.value);
          },
        },
      },
    },
  } as unknown as Ctx;
}

describe("chief memory bootstrap", () => {
  it("creates the chief workspace on a Chief context and not on build", async () => {
    const project = await root();
    const hooks: Record<string, Function> = {};
    const entries: string[] = [];
    await registerMemoryHooks(hookCtx(project, hooks, entries), "chief");
    await hooks.context({ agent: "chief", sessionID: "ses_chief", system: [] });
    expect(existsSync(join(project, ".oh-my-team"))).toBe(false);

    await ensureProjectInfo(project, "main");
    await hooks.context({ agent: "chief", sessionID: "ses_chief", system: [] });
    expect(existsSync(join(project, ".oh-my-team", "agents", "chief", "memory.md"))).toBe(true);
    expect(existsSync(join(project, ".oh-my-team", "memory", "team.md"))).toBe(true);
    expect(entries.join("\n")).toContain("mode=\"snapshot\"");

    const other = await root();
    const buildHooks: Record<string, Function> = {};
    await registerMemoryHooks(hookCtx(other, buildHooks, []), "chief");
    await buildHooks.context({ agent: "build", sessionID: "ses_build", system: [] });
    expect(existsSync(join(other, ".oh-my-team"))).toBe(false);
  });
});
