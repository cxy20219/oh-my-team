import { describe, expect, it } from "vitest";
import { registerTools } from "../src/tools.js";
import { registerWorkTools } from "../src/works-tools.js";
import { registerMemoryTools } from "../src/memory-tools.js";
import { registerLearningTools } from "../src/learning-tools.js";
import { registerVaultTools } from "../src/vault-tools.js";
import { registerSecretTools } from "../src/secret-policy.js";
import type { Ctx } from "../src/state-sync.js";

const CHIEF = "team-test-chief";

function collector() {
  const tools: Array<{ name: string; description: string; namespace?: string }> = [];
  let namespace: string | undefined;
  const ctx = {
    location: { project: { canonical: process.cwd(), id: "proj_tools" } },
    options: {},
    tool: {
      transform: async (callback: (editor: any) => void) => {
        namespace = undefined;
        callback({
          namespace: (value: { name?: string }) => {
            namespace = value?.name;
          },
          add: (tool: { name: string; description: string }) => {
            tools.push({ ...tool, ...(namespace ? { namespace } : {}) });
          },
          get: () => undefined,
          list: () => [],
          update: () => undefined,
          remove: () => undefined,
        });
      },
    },
  } as unknown as Ctx;
  return { ctx, tools };
}

describe("tool id uniqueness", () => {
  it("keeps every registered tool id unique across namespaces", async () => {
    const { ctx, tools } = collector();
    await registerTools(ctx, CHIEF);
    await registerWorkTools(ctx, CHIEF);
    await registerMemoryTools(ctx, CHIEF);
    await registerLearningTools(ctx, CHIEF);
    await registerVaultTools(ctx, CHIEF);
    await registerSecretTools(ctx, async () => []);

    const names = tools.map((tool) => tool.name);
    const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
    expect(duplicates).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name.length).toBeGreaterThan(0);
  });

  it("keeps team merge and learning merge_skills side by side", async () => {
    const { ctx, tools } = collector();
    await registerTools(ctx, CHIEF);
    await registerLearningTools(ctx, CHIEF);

    const merge = tools.find((tool) => tool.name === "merge");
    const mergeSkills = tools.find((tool) => tool.name === "merge_skills");
    expect(merge?.namespace).toBe("team");
    expect(merge?.description).toContain("Merge role branches");
    expect(mergeSkills?.namespace).toBe("learning");
    expect(mergeSkills?.description).toContain("Merge one active skill");
    expect(tools.filter((tool) => tool.name === "merge")).toHaveLength(1);
    expect(tools.filter((tool) => tool.name === "merge_skills")).toHaveLength(1);
  });
});
