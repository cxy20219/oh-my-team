import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, type TeamSession } from "@oh-my-team/core";
import { saveAndPublish } from "../src/state-sync.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-sync-"));
  roots.push(value);
  return value;
}

function session(role: string, sessionID: string): TeamSession {
  return {
    role,
    title: role,
    agent: `team-test-${role}`,
    branch: `team/${role}`,
    directory: `/tmp/${role}`,
    sessionID,
    status: "running",
    current: "",
    blocker: "",
    promptedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("state sync", () => {
  it("does not fail when one session no longer exists", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    state.sessions.push(session("backend", "ses_ok"), session("frontend", "ses_gone"));
    const injected: string[] = [];
    const ctx = {
      session: {
        instructions: {
          entry: {
            put: async ({ sessionID }: { sessionID: string }) => {
              if (sessionID === "ses_gone") throw new Error("session not found");
              injected.push(sessionID);
            },
          },
        },
      },
    } as unknown as Ctx;

    await expect(saveAndPublish(ctx, project, state)).resolves.toBeTruthy();
    expect(injected).toEqual(["ses_ok"]);
  });
});
