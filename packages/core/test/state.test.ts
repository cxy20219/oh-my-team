import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertProjectLocal,
  createTeamState,
  markSession,
  publishSessionState,
  readTeamState,
  renderSessionState,
  sessionStateFile,
  stateFile,
  updateTeamState,
  writeTeamState,
} from "../src/index.js";

const roots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oh-my-team-core-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("team state", () => {
  it("writes, reads, marks, and renders sessions", async () => {
    const root = await tempRoot();
    let state = createTeamState(root, "master");
    state.sessions.push({
      role: "backend",
      title: "后端开发",
      branch: "team/backend",
      directory: join(root, ".oh-my-team/worktrees/backend"),
      status: "planned",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    });
    state = await writeTeamState(root, state);
    state = await markSession(root, state, "backend", {
      status: "blocked",
      current: "等待 schema",
      blocker: "arch 未交付",
    });

    const loaded = await readTeamState(root);
    expect(loaded.sessions[0]?.status).toBe("blocked");
    expect(loaded.sessions[0]?.blocker).toBe("arch 未交付");

    const markdown = renderSessionState(loaded);
    expect(markdown).toContain("| backend | 后端开发 |");
    expect(markdown).toContain("等待 schema");

    const path = await publishSessionState(root, loaded);
    expect(path).toBe(sessionStateFile(root));
  });

  it("serializes concurrent read-modify-write updates", async () => {
    const root = await tempRoot();
    await writeTeamState(root, createTeamState(root, "master"));
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        updateTeamState(root, (state) => {
          state.sessions.push({
            role: `role-${index}`,
            title: `Role ${index}`,
            branch: `team/role-${index}`,
            directory: join(root, ".oh-my-team/worktrees", `role-${index}`),
            status: "planned",
            current: "",
            blocker: "",
            updatedAt: new Date().toISOString(),
          });
          return true;
        }),
      ),
    );
    const loaded = await readTeamState(root);
    expect(loaded.sessions).toHaveLength(20);
  });

  it("rejects paths outside the project root", () => {
    expect(() => assertProjectLocal("/repo", "/tmp/outside")).toThrow();
    expect(() => assertProjectLocal("/repo", "/repo/.oh-my-team/state.json")).not.toThrow();
  });

  it("rejects a symlinked .oh-my-team that points outside the project (SEC-05)", async () => {
    const root = await tempRoot();
    const outside = await tempRoot();
    await symlink(outside, join(root, ".oh-my-team"), "dir");

    await expect(
      writeTeamState(root, createTeamState(root, "master")),
    ).rejects.toThrow(/symbolic link|escapes project root/);
    expect(existsSync(join(outside, "state.json"))).toBe(false);
  });

  it("allows creating missing paths under a real project directory (SEC-05)", async () => {
    const root = await tempRoot();
    await mkdir(join(root, "nested"), { recursive: true });
    expect(() => assertProjectLocal(root, join(root, "nested/new/file.txt"))).not.toThrow();
  });

  it("survives concurrent state and markdown writes", async () => {
    const root = await tempRoot();
    const state = createTeamState(root, "master");
    await Promise.all([
      writeTeamState(root, state),
      publishSessionState(root, state),
      writeTeamState(root, state),
      publishSessionState(root, state),
    ]);
    await expect(readTeamState(root)).resolves.toBeTruthy();
  });

  it("does not keep a temp file after atomic writes", async () => {
    const root = await tempRoot();
    await writeTeamState(root, createTeamState(root, "master"));
    expect(stateFile(root)).toContain(".oh-my-team/state.json");
    await expect(readFile(join(root, ".oh-my-team/state.json.tmp"))).rejects.toThrow();
  });
});

