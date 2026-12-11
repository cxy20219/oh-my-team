import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTeamState,
  markSession,
  readTeamState,
  updateTeamState,
  writeTeamState,
  type TeamSession,
} from "@oh-my-team/core";
import { loadOrCreateState, saveAndPublish } from "../src/state-sync.js";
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

function fakeCtx(
  injected: string[],
  values: Array<{ sessionID: string; key: string; value: string }> = [],
): Ctx {
  return {
    session: {
      instructions: {
        entry: {
          put: async (input: { sessionID: string; key: string; value: string }) => {
            if (input.sessionID === "ses_gone") throw new Error("session not found");
            injected.push(input.sessionID);
            values.push(input);
          },
        },
      },
    },
  } as unknown as Ctx;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("state sync", () => {
  it("creates state only when it is missing and rejects corrupt JSON (P2-1)", async () => {
    const project = await root();
    const created = await loadOrCreateState(project, "main");
    expect(created.base).toBe("main");
    expect(created.sessions).toEqual([]);

    const file = join(project, ".oh-my-team", "state.json");
    await mkdir(join(project, ".oh-my-team"), { recursive: true });
    await writeFile(file, '{"version":1,"sessions":[', "utf8");
    await expect(loadOrCreateState(project, "main")).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe('{"version":1,"sessions":[');
  });

  it("does not fail when one session no longer exists", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    state.sessions.push(session("backend", "ses_ok"), session("frontend", "ses_gone"));
    await writeTeamState(project, state);
    const injected: string[] = [];
    const ctx = fakeCtx(injected);

    await expect(
      saveAndPublish(ctx, project, () => true, ["ses_ok", "ses_gone"]),
    ).resolves.toBeTruthy();
    expect(injected).toEqual(["ses_ok"]);
  });

  it("injects the full table for the Chief and a local view for workers", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    state.sessions.push(
      session("backend", "ses_backend"),
      { ...session("frontend", "ses_frontend"), status: "review", current: "UI ready" },
      { ...session("test", "ses_test"), status: "done", current: "old task" },
    );
    await writeTeamState(project, state);
    const values: Array<{ sessionID: string; key: string; value: string }> = [];

    await saveAndPublish(fakeCtx([], values), project, () => true, [
      "ses_chief",
      "ses_backend",
      "ses_frontend",
      "ses_test",
    ]);
    const bySession = new Map(values.map((entry) => [entry.sessionID, entry.value]));

    const chief = bySession.get("ses_chief");
    expect(chief).toContain("| role | title | sessionID |");
    expect(chief).toContain("| test | test |");
    expect(chief).toContain("ses_backend");
    expect(chief).not.toContain("Updated:");
    expect(chief).not.toContain("updatedAt");

    const worker = bySession.get("ses_backend");
    expect(worker).toContain("| backend | running |");
    expect(worker).toContain("| frontend | review | UI ready |");
    expect(worker).not.toContain("| test | done |");
    expect(worker).not.toContain("sessionID");
    expect(worker).not.toContain("worktree");
    expect(worker).not.toContain("team-test-backend");

    // The file on disk stays complete for humans and cross-device audit.
    const published = await readFile(
      join(project, ".oh-my-team", "SESSION_STATE.md"),
      "utf8",
    );
    expect(published).toContain("| role | title | sessionID |");
    expect(published).toContain("| test | test |");
    expect(published).toContain("Updated:");
    expect(published).toContain("updatedAt");
  });

  it("injects the caller plus only sessions whose status/current/blocker changed", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    for (const role of ["backend", "frontend", "test", "docs", "review", "arch"]) {
      state.sessions.push(session(role, `ses_${role}`));
    }
    await writeTeamState(project, state);
    const values: Array<{ sessionID: string; key: string; value: string }> = [];
    const ctx = fakeCtx([], values);

    await saveAndPublish(
      ctx,
      project,
      (latest) => {
        const backend = latest.sessions.find((entry) => entry.role === "backend")!;
        backend.status = "review";
        backend.current = "done";
        return true;
      },
      ["ses_chief"],
    );
    // Before this change all 6 workers plus the caller were rewritten: 7 puts.
    expect(values.map((entry) => entry.sessionID).sort()).toEqual([
      "ses_backend",
      "ses_chief",
    ]);
    const first = new Map(values.map((entry) => [entry.sessionID, entry.value]));
    expect(first.get("ses_chief")).toContain("| role | title | sessionID |");
    expect(first.get("ses_backend")).not.toContain("sessionID");

    // updatedAt/notifiedAt alone must not invalidate any instruction, including
    // the caller: the stable value is unchanged, so skip the duplicate put.
    values.length = 0;
    await saveAndPublish(
      ctx,
      project,
      (latest) => {
        for (const entry of latest.sessions) {
          entry.updatedAt = new Date().toISOString();
          entry.notifiedAt = new Date().toISOString();
        }
        return true;
      },
      ["ses_chief"],
    );
    expect(values).toEqual([]);
  });

  it("injects only the caller or explicit IDs when update is false", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    for (const role of ["backend", "frontend", "test"]) {
      state.sessions.push(session(role, `ses_${role}`));
    }
    await writeTeamState(project, state);
    const values: Array<{ sessionID: string; key: string; value: string }> = [];
    const ctx = fakeCtx([], values);

    await saveAndPublish(ctx, project, false, ["ses_chief"]);
    // Before this change all 3 workers plus the caller were rewritten: 4 puts.
    expect(values.map((entry) => entry.sessionID)).toEqual(["ses_chief"]);

    values.length = 0;
    await saveAndPublish(ctx, project, false, ["ses_chief", "ses_frontend"]);
    expect(values.map((entry) => entry.sessionID)).toEqual(["ses_frontend"]);
  });

  it("does not re-put the caller on spawn's final unchanged sync", async () => {
    const project = await root();
    const state = createTeamState(project, "main");
    state.sessions.push(session("backend", "ses_backend"));
    await writeTeamState(project, state);
    const values: Array<{ sessionID: string; key: string; value: string }> = [];
    const ctx = fakeCtx([], values);

    await saveAndPublish(
      ctx,
      project,
      (latest) => {
        latest.sessions[0]!.current = "started";
        return true;
      },
      ["ses_chief"],
    );
    expect(values.filter((entry) => entry.sessionID === "ses_chief")).toHaveLength(1);

    values.length = 0;
    await saveAndPublish(ctx, project, false, ["ses_chief"]);
    expect(values).toEqual([]);
  });

  it("applies tool writes to the latest state instead of a stale snapshot (P1-2)", async () => {
    const project = await root();
    const ctx = fakeCtx([]);
    const initial = createTeamState(project, "main");
    initial.sessions.push(session("backend", "ses_backend"));
    await writeTeamState(project, initial);

    // The tool holds a snapshot where backend is still running.
    const stale = await readTeamState(project);
    expect(stale.sessions[0]?.status).toBe("running");

    // The event path updates the same role to review in the meantime.
    await updateTeamState(project, (state) => {
      state.sessions[0]!.status = "review";
      state.sessions[0]!.blocker = "review event";
      return true;
    });

    // Tool write patches the latest state; it must not restore "running".
    await saveAndPublish(ctx, project, (state) => {
      state.sessions[0]!.current = "tool update";
      return true;
    });
    let saved = await readTeamState(project);
    expect(saved.sessions[0]?.status).toBe("review");
    expect(saved.sessions[0]?.blocker).toBe("review event");
    expect(saved.sessions[0]?.current).toBe("tool update");

    // markSession keeps the same guarantee for the snapshot-taking callers.
    await markSession(project, stale, "backend", { current: "marked from stale" });
    saved = await readTeamState(project);
    expect(saved.sessions[0]?.status).toBe("review");
    expect(saved.sessions[0]?.current).toBe("marked from stale");
  });
});
