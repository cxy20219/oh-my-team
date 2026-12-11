import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Ctx } from "../src/state-sync.js";

const execFileAsync = promisify(execFile);

/** A throwaway git repository with one commit, for real worktree operations. */
export async function makeGitProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-verify-"));
  await execFileAsync("git", ["-C", root, "init", "-b", "master"]);
  await execFileAsync("git", ["-C", root, "config", "user.email", "verify@example.com"]);
  await execFileAsync("git", ["-C", root, "config", "user.name", "Verify"]);
  await writeFile(join(root, "README.md"), "verification\n", "utf8");
  await execFileAsync("git", ["-C", root, "add", "README.md"]);
  await execFileAsync("git", ["-C", root, "commit", "-m", "init"]);
  return root;
}

interface FakeSession {
  id: string;
  projectID: string;
  agent?: string;
  parentID?: string;
  location: { directory: string };
  model?: { providerID: string; id: string; variant?: string };
  time: { busy?: number; idle?: number };
  outcome?: string;
}

export interface SpawnHarnessOptions {
  /**
   * Runs after team_spawn recorded a session.create call and before the new
   * session becomes visible. Lets a test interleave an event write after the
   * tool loaded its state snapshot.
   */
  onCreate?: (input: Record<string, unknown>) => Promise<void> | void;
}

/**
 * Minimal fake Ctx for exercising the real `registerTools`/team_spawn path:
 * top-level sessions, worktree moves, prompts, state injection and agent
 * registration are all recorded.
 */
export function spawnHarness(projectRoot: string, options: SpawnHarnessOptions = {}) {
  const tools = new Map<string, any>();
  const sessions = new Map<string, FakeSession>();
  const calls = {
    create: [] as Array<Record<string, unknown>>,
    prompt: [] as Array<Record<string, unknown>>,
    move: [] as Array<{ sessionID: string; directory: string }>,
  };
  let next = 0;

  sessions.set("ses_chief", {
    id: "ses_chief",
    projectID: "proj_verify",
    agent: "chief",
    location: { directory: projectRoot },
    time: {},
  });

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
    agent: {
      get: async () => {
        throw new Error("agent not found");
      },
      transform: async (callback: (editor: any) => void) => {
        callback({ update: () => undefined });
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = sessions.get(sessionID);
        if (!info) throw new Error(`session not found: ${sessionID}`);
        return info;
      },
      create: async (input: Record<string, any>) => {
        calls.create.push(input);
        await options.onCreate?.(input);
        const info: FakeSession = {
          id: `ses_created_${++next}`,
          projectID: "proj_verify",
          agent: input.agent,
          location: input.location ?? { directory: projectRoot },
          model: input.model,
          time: {},
        };
        sessions.set(info.id, info);
        return info;
      },
      move: async ({ sessionID, directory }: { sessionID: string; directory: string }) => {
        calls.move.push({ sessionID, directory });
        const info = sessions.get(sessionID);
        if (info) info.location = { directory };
      },
      update: async () => undefined,
      switchAgent: async () => undefined,
      switchModel: async () => undefined,
      prompt: async (input: Record<string, unknown>) => {
        calls.prompt.push(input);
      },
      context: async () => [],
      instructions: { entry: { put: async () => undefined } },
    },
  } as unknown as Ctx;

  return { ctx, tools, calls, sessions };
}
