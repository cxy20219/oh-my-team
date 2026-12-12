import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamState, writeTeamState } from "@oh-my-team/core";
import { clearUiLanguageCache, registerVaultTools } from "../src/vault-tools.js";
import {
  clearVaultSessionPassphrase,
  loadVault,
  listSecrets,
  upsertSecret,
  vaultFile,
} from "../src/vault-store.js";
import type { Ctx } from "../src/state-sync.js";

const PASS = "correct horse battery staple";
const chief = "team-test-chief";
const backend = "team-test-backend";
const roots: string[] = [];
const originalPass = process.env.OH_MY_TEAM_SECRETS_PASSPHRASE;

interface FormCall {
  id: string;
  sessionID: string;
  input: Record<string, unknown>;
  state: "pending" | "answered" | "cancelled";
  answer?: string;
}

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-vault-tools-"));
  roots.push(value);
  return value;
}

async function project(): Promise<string> {
  const project = await root();
  const state = createTeamState(project, "master");
  state.managerSessionID = "ses_chief";
  state.sessions.push(
    {
      role: "backend",
      title: "后端开发",
      agent: backend,
      branch: "master",
      directory: project,
      sessionID: "ses_backend",
      status: "done",
      current: "",
      blocker: "",
      updatedAt: new Date().toISOString(),
    },
  );
  await writeTeamState(project, state);
  return project;
}

function harness(
  projectRoot: string,
  options: {
    form?: boolean;
    cancelled?: boolean;
    missingForm?: boolean;
    formAnswer?: string;
  } = {},
) {
  const tools = new Map<string, any>();
  const forms: FormCall[] = [];
  const ctx = {
    location: { project: { canonical: projectRoot, id: "proj_vault" } },
    options: {
      vaultFormTimeoutMs: 500,
      vaultNativePrompt: false,
    } as Record<string, unknown>,
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => undefined,
          add: (tool: any) => tools.set(tool.name, tool),
        });
      },
    },
    session: {
      ...(options.missingForm
        ? {}
        : {
            form: {
              create: async (input: Record<string, unknown>) => {
                const id = `form_${forms.length + 1}`;
                forms.push({
                  id,
                  sessionID: input.sessionID as string,
                  input,
                  state: options.cancelled ? "cancelled" : "answered",
                  ...(options.cancelled
                    ? {}
                    : { answer: options.formAnswer ?? "form-secret-value" }),
                });
                return { id, sessionID: input.sessionID, title: input.title, fields: input.fields };
              },
              get: async ({ formID }: { sessionID: string; formID: string }) => {
                const form = forms.find((item) => item.id === formID);
                if (!form) throw new Error("form not found");
                return form.state === "answered"
                  ? { state: { status: "answered", answer: { value: form.answer } } }
                  : { state: { status: "cancelled" } };
              },
            },
          }),
    },
  } as unknown as Ctx;
  return { ctx, tools, forms };
}

const CHIEF = { sessionID: "ses_chief", agent: chief };
const WORKER = { sessionID: "ses_backend", agent: backend };

afterEach(async () => {
  clearVaultSessionPassphrase();
  clearUiLanguageCache();
  delete process.env.OH_MY_TEAM_LANGUAGE;
  if (originalPass === undefined) delete process.env.OH_MY_TEAM_SECRETS_PASSPHRASE;
  else process.env.OH_MY_TEAM_SECRETS_PASSPHRASE = originalPass;
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("vault tools", () => {
  it("requests a secret through a form and never returns the value", async () => {
    process.env.OH_MY_TEAM_SECRETS_PASSPHRASE = PASS;
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerVaultTools(run.ctx, chief);
    const result = await run.tools.get("vault_request").execute(
      { name: "API_TOKEN", purpose: "call the API" },
      CHIEF,
    );
    expect(run.forms).toHaveLength(1);
    expect(result.content).toContain("vault_request: saved API_TOKEN");
    expect(result.content).not.toContain("form-secret-value");
    expect(JSON.stringify(result)).not.toContain("form-secret-value");
    expect(result.metadata).toMatchObject({ name: "API_TOKEN", purpose: "call the API" });
    expect(result.metadata).not.toHaveProperty("value");
    expect((await loadVault(projectRoot)).secrets[0]?.value).toBe("form-secret-value");
  });

  it("uses the user's language in the request form", async () => {
    process.env.OH_MY_TEAM_LANGUAGE = "zh";
    process.env.OH_MY_TEAM_SECRETS_PASSPHRASE = PASS;
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerVaultTools(run.ctx, chief);
    await run.tools.get("vault_request").execute(
      { name: "API_TOKEN", purpose: "调用接口" },
      CHIEF,
    );
    expect(run.forms[0]?.input.title).toContain("保存密钥");
    const fields = run.forms[0]?.input.fields as Array<Record<string, unknown>>;
    expect(fields[0]?.title).toBe("密钥值");
    expect(String(fields[0]?.description)).toContain("用途：调用接口");
  });

  it("handles cancelled forms and missing form APIs without writing", async () => {
    process.env.OH_MY_TEAM_SECRETS_PASSPHRASE = PASS;
    const cancelledProject = await project();
    const cancelled = harness(cancelledProject, { cancelled: true });
    await registerVaultTools(cancelled.ctx, chief);
    const result = await cancelled.tools.get("vault_request").execute(
      { name: "API_TOKEN", purpose: "call the API" },
      CHIEF,
    );
    expect(result.content).toContain("vault_request: cancelled API_TOKEN");
    expect(await listSecrets(cancelledProject)).toEqual([]);

    const missingProject = await project();
    const missing = harness(missingProject, { missingForm: true });
    await registerVaultTools(missing.ctx, chief);
    const unavailable = await missing.tools.get("vault_request").execute(
      { name: "API_TOKEN", purpose: "call the API" },
      CHIEF,
    );
    expect(unavailable.content).toContain("no secure input form is available");
  });

  it("lists metadata without values and injects/redacts secrets in shell", async () => {
    process.env.OH_MY_TEAM_SECRETS_PASSPHRASE = PASS;
    const projectRoot = await project();
    await upsertSecret(projectRoot, {
      name: "TEST_TOKEN",
      value: "super-secret-value",
      purpose: "shell test",
    });
    const run = harness(projectRoot);
    await registerVaultTools(run.ctx, chief);
    const listed = await run.tools.get("vault_list").execute({}, WORKER);
    expect(listed.content).toContain("TEST_TOKEN");
    expect(listed.content).not.toContain("super-secret-value");

    const shell = await run.tools.get("vault_shell").execute(
      {
        command:
          'printf "%s" "$OH_MY_TEAM_SECRET_TEST_TOKEN"; printf "%s" "$OH_MY_TEAM_SECRET_TEST_TOKEN" >&2',
      },
      WORKER,
    );
    expect(shell.content).toContain("[secret:TEST_TOKEN]");
    expect(shell.content).not.toContain("super-secret-value");
    expect(shell.metadata.exitCode).toBe(0);

    const passphraseLeak = await run.tools.get("vault_shell").execute(
      { command: 'printf "%s" "$OH_MY_TEAM_SECRETS_PASSPHRASE"' },
      WORKER,
    );
    expect(passphraseLeak.content).not.toContain(PASS);

    const status = await run.tools.get("vault_status").execute({}, WORKER);
    expect(status.content).toContain("available");
    expect(status.metadata).toMatchObject({ available: true, count: 1 });
  });

  it("restricts request/remove to the Chief and keeps list/shell available to workers", async () => {
    process.env.OH_MY_TEAM_SECRETS_PASSPHRASE = PASS;
    const projectRoot = await project();
    await upsertSecret(projectRoot, {
      name: "TEST_TOKEN",
      value: "super-secret-value",
      purpose: "permissions",
    });
    const run = harness(projectRoot);
    await registerVaultTools(run.ctx, chief);
    await expect(
      run.tools.get("vault_request").execute({ name: "OTHER", purpose: "no" }, WORKER),
    ).rejects.toThrow(/Chief/);
    await expect(run.tools.get("vault_remove").execute({ name: "TEST_TOKEN" }, WORKER)).rejects.toThrow(
      /Chief/,
    );
    const removed = await run.tools.get("vault_remove").execute({ name: "TEST_TOKEN" }, CHIEF);
    expect(removed.content).toContain("removed TEST_TOKEN");
    expect(await listSecrets(projectRoot)).toEqual([]);
  });

  it("unlocks through a form and keeps the passphrase only in memory", async () => {
    delete process.env.OH_MY_TEAM_SECRETS_PASSPHRASE;
    const projectRoot = await project();
    const run = harness(projectRoot, { formAnswer: PASS });
    await registerVaultTools(run.ctx, chief);
    const unlocked = await run.tools.get("vault_unlock").execute({}, CHIEF);
    expect(unlocked.content).toContain("vault_unlock: available");
    expect(JSON.stringify(unlocked)).not.toContain(PASS);
    const status = await run.tools.get("vault_status").execute({}, WORKER);
    expect(status.metadata).toMatchObject({ available: true, source: "session" });
    expect(run.forms).toHaveLength(1);
    const request = await run.tools.get("vault_request").execute(
      { name: "API_TOKEN", purpose: "after unlock" },
      CHIEF,
    );
    expect(request.content).toContain("saved API_TOKEN");
    clearVaultSessionPassphrase();
  });

  it("reports locked without opening a form when no passphrase is configured", async () => {
    delete process.env.OH_MY_TEAM_SECRETS_PASSPHRASE;
    const projectRoot = await project();
    const run = harness(projectRoot);
    await registerVaultTools(run.ctx, chief);
    const result = await run.tools.get("vault_request").execute(
      { name: "API_TOKEN", purpose: "call the API" },
      CHIEF,
    );
    expect(result.content).toContain("vault is locked");
    expect(run.forms).toHaveLength(0);
    expect(result.content).not.toContain("form-secret-value");
    expect(await vaultFile(projectRoot)).toMatch(/vault\.json$/);
  });
});
