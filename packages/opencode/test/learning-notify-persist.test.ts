import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import {
  LEARNING_NOTIFY_MAX_ATTEMPTS,
  LearningNotifier,
  learningNotifyPath,
  readLearningNotifyState,
  resetLearningNotifiers,
} from "../src/learning-notify.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-notify-persist-"));
  roots.push(value);
  return value;
}

async function project(): Promise<string> {
  const value = await root();
  const state = createTeamState(value, "master");
  state.managerSessionID = "ses_chief";
  await writeTeamState(value, state);
  return value;
}

function harness(projectRoot: string, failures = 0) {
  const prompts: Array<Record<string, unknown>> = [];
  let attempts = 0;
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_notify" } },
    options: {},
    session: {
      prompt: async (input: Record<string, unknown>) => {
        attempts += 1;
        if (attempts <= failures) throw new Error("chief unavailable");
        prompts.push(input);
      },
    },
  } as unknown as Ctx;
  return { ctx, prompts, attempts: () => attempts };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

async function waitForAsync(
  check: () => Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for async condition");
}

const notice = { role: "backend", id: "cand-000000000001", title: "Pagination workflow" };

afterEach(async () => {
  resetLearningNotifiers();
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("persistent learning notifications", () => {
  it("does not resend to a new notifier instance for the same root", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot);
    const first = new LearningNotifier({ ctx: run.ctx, root: projectRoot, windowMs: 60_000 });
    expect(await first.record([notice])).toBe(true);
    await first.flush();
    expect(run.prompts).toHaveLength(1);

    const second = new LearningNotifier({ ctx: run.ctx, root: projectRoot, windowMs: 60_000 });
    expect(await second.record([notice])).toBe(false);
    await second.flush();
    expect(run.prompts).toHaveLength(1);
    expect((await readLearningNotifyState(projectRoot)).sent).toContain(notice.id);
  });

  it("automatically retries once after a failed send without a new candidate", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot, 1);
    const notifier = new LearningNotifier({
      ctx: run.ctx,
      root: projectRoot,
      windowMs: 60_000,
      retryBaseMs: 20,
    });
    await notifier.record([notice]);
    await notifier.flush();
    expect(run.attempts()).toBe(1);
    expect((await readLearningNotifyState(projectRoot)).pending[notice.id]?.attempts).toBe(1);

    await waitFor(() => run.prompts.length === 1);
    await waitForAsync(async () => {
      const state = await readLearningNotifyState(projectRoot);
      return state.sent.includes(notice.id) && !state.pending[notice.id];
    });
    expect(run.attempts()).toBe(2);
    expect(run.prompts).toHaveLength(1);
    expect((await readLearningNotifyState(projectRoot)).pending).toEqual({});
    expect((await readLearningNotifyState(projectRoot)).sent).toContain(notice.id);

    await notifier.flush();
    expect(run.attempts()).toBe(2);
  });

  it("stops scheduling retries after the retry limit", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot, Number.MAX_SAFE_INTEGER);
    const notifier = new LearningNotifier({
      ctx: run.ctx,
      root: projectRoot,
      windowMs: 60_000,
      retryBaseMs: 20,
    });
    await notifier.record([notice]);
    await notifier.flush();
    await waitFor(() => run.attempts() === LEARNING_NOTIFY_MAX_ATTEMPTS);
    await waitForAsync(async () => {
      const state = await readLearningNotifyState(projectRoot);
      return Object.keys(state.pending).length === 0;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(run.attempts()).toBe(LEARNING_NOTIFY_MAX_ATTEMPTS);
    expect((await readLearningNotifyState(projectRoot)).pending).toEqual({});
    await notifier.flush();
    expect(run.attempts()).toBe(LEARNING_NOTIFY_MAX_ATTEMPTS);
  });

  it("clears the retry timer on dispose", async () => {
    const projectRoot = await project();
    const run = harness(projectRoot, 1);
    const notifier = new LearningNotifier({
      ctx: run.ctx,
      root: projectRoot,
      windowMs: 60_000,
      retryBaseMs: 30,
    });
    await notifier.record([notice]);
    await notifier.flush();
    expect(run.attempts()).toBe(1);
    notifier.dispose();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(run.attempts()).toBe(1);
    expect(run.prompts).toHaveLength(0);
  });

  it("recovers from a corrupt notification state file", async () => {
    const projectRoot = await project();
    const path = learningNotifyPath(projectRoot);
    await mkdir(join(projectRoot, ".oh-my-team", "meta"), { recursive: true });
    await writeFile(path, "{broken", "utf8");
    const run = harness(projectRoot);
    const notifier = new LearningNotifier({ ctx: run.ctx, root: projectRoot, windowMs: 60_000 });
    expect(await notifier.record([notice])).toBe(true);
    await notifier.flush();
    expect(run.prompts).toHaveLength(1);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      version: 1,
      sent: [notice.id],
      pending: {},
    });
  });
});
