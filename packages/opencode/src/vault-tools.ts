import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { assertProjectLocal } from "@oh-my-team/core";
import { resolveTeamRole, type TeamRole } from "./team-role.js";
import {
  VAULT_MAX_VALUE,
  VAULT_MIN_VALUE,
  listSecrets,
  loadVault,
  redactSecretValues,
  removeSecret,
  secretEnvironment,
  setVaultSessionPassphrase,
  upsertSecret,
  validateSecretName,
  vaultPassphrase,
  vaultStatus,
} from "./vault-store.js";
import { log } from "./logger.js";
import type { Ctx } from "./state-sync.js";

const MAX_OUTPUT = 12_000;
const MAX_CAPTURE = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const FORM_POLL_MS = 200;
const DEFAULT_FORM_TIMEOUT_MS = 5 * 60_000;
const PURPOSE_MAX = 300;

type UiLanguage = "zh" | "en";
let cachedLanguage: UiLanguage | undefined;

/** Follow the user's UI language; allow an explicit override for headless hosts. */
export function uiLanguage(): UiLanguage {
  if (cachedLanguage) return cachedLanguage;
  const override = process.env.OH_MY_TEAM_LANGUAGE?.trim().toLowerCase();
  if (override === "zh" || override?.startsWith("zh-")) cachedLanguage = "zh";
  else if (override === "en" || override?.startsWith("en-")) cachedLanguage = "en";
  if (cachedLanguage) return cachedLanguage;
  if (process.platform === "darwin") {
    try {
      const languages = execFileSync("defaults", ["read", "-g", "AppleLanguages"], {
        encoding: "utf8",
        timeout: 2_000,
      });
      cachedLanguage = /zh/i.test(languages) ? "zh" : "en";
      return cachedLanguage;
    } catch {
      // fall through to locale/env
    }
  }
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "";
  if (/^zh/i.test(locale)) cachedLanguage = "zh";
  else {
    try {
      cachedLanguage = /^zh/i.test(Intl.DateTimeFormat().resolvedOptions().locale) ? "zh" : "en";
    } catch {
      cachedLanguage = "en";
    }
  }
  return cachedLanguage;
}

function ui(zh: string, en: string): string {
  return uiLanguage() === "zh" ? zh : en;
}

/** Test helper: forget the cached system language. */
export function clearUiLanguageCache(): void {
  cachedLanguage = undefined;
}

interface VaultToolContext {
  readonly sessionID: string;
  readonly agent?: string;
}

function requireChief(role: TeamRole): void {
  if (role.role !== "chief") {
    throw new Error("vault_request and vault_remove are only available to the Chief");
  }
}

async function callerRole(
  ctx: Ctx,
  root: string,
  chiefAgentID: string,
  context: VaultToolContext,
): Promise<TeamRole> {
  const role = await resolveTeamRole(root, context.sessionID, context.agent ?? "", chiefAgentID);
  if (!role) throw new Error("vault tools are only available to team agents");
  return role;
}

function allowedKeys(input: unknown, keys: string[]): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("invalid tool input");
  }
  for (const key of Object.keys(input)) {
    if (!keys.includes(key)) throw new Error(`unknown input field: ${key}`);
  }
}

function purposeText(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) throw new Error("purpose is required");
  if (text.length > PURPOSE_MAX) throw new Error(`purpose must be at most ${PURPOSE_MAX} characters`);
  return text;
}

function lockedMessage(error: unknown): string {
  const text = String(error);
  return text.includes("vault is locked") ? text : `vault is locked: ${text}`;
}

function clip(value: string, limit = MAX_OUTPUT): string {
  return value.length <= limit
    ? value
    : `${value.slice(0, limit)}\n...[truncated: ${value.length - limit} chars omitted]`;
}

function redact(text: string, payload: Awaited<ReturnType<typeof loadVault>>): string {
  return redactSecretValues(text, payload);
}

interface FormInfo {
  id: string;
}
interface FormStateDetail {
  state?: {
    status?: string;
    answer?: Record<string, unknown>;
    message?: string;
  };
}

type FormApi = {
  create?: (input: Record<string, unknown>) => Promise<FormInfo>;
  get?: (input: { sessionID: string; formID: string }) => Promise<FormStateDetail>;
};

function formApi(ctx: Ctx): FormApi | undefined {
  return (ctx.session as unknown as { form?: FormApi }).form;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForForm(
  form: FormApi,
  sessionID: string,
  formID: string,
  timeoutMs: number,
  field = "value",
): Promise<
  | { status: "answered"; value: string | undefined }
  | { status: "cancelled"; message?: string }
  | { status: "timeout" }
> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const detail = await form.get!({ sessionID, formID });
    const state = (detail as unknown as { data?: FormStateDetail }).data?.state ?? detail?.state;
    if (state?.status === "answered") {
      const raw = state.answer?.[field] ?? state.answer?.value;
      return {
        status: "answered",
        value: typeof raw === "string" ? raw : undefined,
      };
    }
    if (state?.status === "cancelled") {
      return {
        status: "cancelled",
        ...(typeof state.message === "string" ? { message: state.message } : {}),
      };
    }
    await sleep(FORM_POLL_MS);
  }
  return { status: "timeout" };
}

/**
 * Native macOS hidden-answer dialog. The value is returned on stdout to this
 * process only; it is never placed in a command argument, log, or session.
 */
function nativeHiddenPrompt(title: string, message: string): Promise<string | undefined> {
  if (process.platform !== "darwin") {
    throw new Error("native hidden input is only available on macOS");
  }
  const cancel = ui("取消", "Cancel");
  const ok = ui("确定", "OK");
  const script = [
    `display dialog ${JSON.stringify(message)} default answer ""`,
    `with hidden answer buttons {${JSON.stringify(cancel)}, ${JSON.stringify(ok)}} default button ${JSON.stringify(ok)}`,
    `with title ${JSON.stringify(title)}`,
  ].join(" ");
  return new Promise((resolvePrompt, rejectPrompt) => {
    const child = spawn("osascript", ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      rejectPrompt(new Error("native hidden input timed out"));
    }, 120_000);
    timer.unref?.();
    const finish = (work: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      work();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", () =>
      finish(() => rejectPrompt(new Error("native hidden input could not start"))),
    );
    child.on("close", (code) => {
      finish(() => {
        if (code !== 0) {
          if (stderr.includes("-128")) return resolvePrompt(undefined);
          return rejectPrompt(new Error("native hidden input failed"));
        }
        const match = /text returned:([^\n]*)/.exec(stdout);
        resolvePrompt(match?.[1]);
      });
    });
  });
}

async function nativeValue(
  ctx: Ctx,
  title: string,
  message: string,
): Promise<string | undefined> {
  if (ctx.options?.["vaultNativePrompt"] === false) {
    throw new Error("native hidden input is disabled");
  }
  return nativeHiddenPrompt(title, message);
}

function shellBinary(): { bin: string; args: string[] } {
  if (process.platform === "win32") {
    return { bin: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c"] };
  }
  return existsSync("/bin/bash")
    ? { bin: "/bin/bash", args: ["-lc"] }
    : { bin: "/bin/sh", args: ["-lc"] };
}

/**
 * Keep the host environment out of vault shells: passing process.env would
 * expose the vault passphrase and provider credentials to every command.
 */
const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
] as const;

function safeShellEnvironment(
  payload: Awaited<ReturnType<typeof loadVault>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  return { ...env, ...secretEnvironment(payload) };
}

async function runVaultShell(
  root: string,
  payload: Awaited<ReturnType<typeof loadVault>>,
  input: { command: string; cwd?: string; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
  const directory =
    input.cwd === undefined
      ? root
      : isAbsolute(input.cwd)
        ? resolve(input.cwd)
        : resolve(root, input.cwd);
  assertProjectLocal(root, directory);
  const info = await stat(directory).catch(() => undefined);
  if (!info?.isDirectory()) throw new Error("cwd is not a directory inside the project");
  const timeoutMs = Math.min(
    Math.max(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000),
    MAX_TIMEOUT_MS,
  );
  const shell = shellBinary();
  const env = safeShellEnvironment(payload);
  return new Promise((resolveRun, rejectRun) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(shell.bin, [...shell.args, input.command], {
      cwd: directory,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1_000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ stdout, stderr, exitCode: code, timedOut });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        rejectRun(new Error("vault shell could not start"));
      }
    });
    child.on("close", (code) => finish(code));
  });
}

export async function registerVaultTools(
  ctx: Ctx,
  chiefAgentID: string,
): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "vault",
      description:
        "Project secret vault. Never paste secret values into chat; use vault_request, reference OH_MY_TEAM_SECRET_<NAME> in vault_shell, and output is redacted.",
    });

    editor.add({
      name: "vault_unlock",
      description:
        "Unlock the vault for this process with a passphrase form. The passphrase is kept only in memory and is never returned.",
      input: { type: "object", properties: {}, additionalProperties: false } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        allowedKeys(input, []);
        const root = ctx.location.project.canonical;
        const role = await callerRole(ctx, root, chiefAgentID, context);
        requireChief(role);
        try {
          vaultPassphrase();
          return { content: "vault_unlock: already available" };
        } catch {
          // fall through to the form
        }
        const form = formApi(ctx);
        let passphrase: string | undefined;
        if (!form?.create || !form.get) {
          try {
            passphrase = await nativeValue(
              ctx,
              ui("解锁 oh-my-team 密钥库", "Unlock oh-my-team vault"),
              ui(
                "请输入密钥库口令；仅解锁，不保存新密钥；口令只保存在当前进程内存",
                "Enter the vault passphrase; unlock only, no new secret; kept in process memory",
              ),
            );
          } catch (error) {
            log(root, "ERROR", "vault native unlock failed", { form: true }, error);
            return {
              content:
                "vault_unlock: error: no secure input is available; set OH_MY_TEAM_SECRETS_PASSPHRASE/_FILE",
            };
          }
          if (passphrase === undefined) return { content: "vault_unlock: cancelled" };
        } else {
          let formID: string;
          try {
            const created = await form.create({
              sessionID: context.sessionID,
              title: ui("解锁 oh-my-team 密钥库", "Unlock oh-my-team vault"),
              metadata: {
              kind: "question",
              "oh-my-team": { vault: true, unlock: true },
            },
              fields: [
                {
                  key: "passphrase",
                  title: ui("密钥库口令", "Vault passphrase"),
                  description: ui(
                    "仅保存在当前进程内存",
                    "Kept in process memory only",
                  ),
                  type: "string",
                  required: true,
                  minLength: 8,
                  maxLength: 1_024,
                },
              ],
            });
            formID = (created as unknown as { data?: FormInfo }).data?.id ?? created.id;
          } catch (error) {
            log(root, "ERROR", "vault unlock form create failed", { form: true }, error);
            return { content: "vault_unlock: error: could not create the passphrase form" };
          }
          const configuredTimeout = ctx.options?.["vaultFormTimeoutMs"];
          const timeoutMs =
            typeof configuredTimeout === "number" && Number.isFinite(configuredTimeout)
              ? Math.max(50, configuredTimeout)
              : DEFAULT_FORM_TIMEOUT_MS;
          const result = await waitForForm(
            form,
            context.sessionID,
            formID,
            timeoutMs,
            "passphrase",
          );
          if (result.status === "cancelled") return { content: "vault_unlock: cancelled" };
          if (result.status === "answered") {
            passphrase = result.value;
          } else {
            try {
              passphrase = await nativeValue(
                ctx,
                "Unlock oh-my-team vault",
                "Vault passphrase (kept in memory for this process only):",
              );
            } catch (error) {
              log(root, "ERROR", "vault native unlock failed", { form: true }, error);
              return { content: "vault_unlock: timeout; vault remains locked" };
            }
            if (passphrase === undefined) return { content: "vault_unlock: cancelled" };
          }
        }
        try {
          setVaultSessionPassphrase(passphrase);
          const status = await vaultStatus(root);
          return {
            content: `vault_unlock: available${status.count !== undefined ? ` entries=${status.count}` : ""}`,
            metadata: { available: true },
          };
        } catch (error) {
          log(root, "ERROR", "vault unlock failed", undefined, error);
          return { content: "vault_unlock: could not unlock; check the passphrase" };
        }
      },
    });

    editor.add({
      name: "vault_request",
      description:
        "Ask the user for a secret in a form. The model never sees the value; it is encrypted and stored for vault_shell.",
      input: {
        type: "object",
        properties: {
          name: { type: "string", pattern: "^[A-Z][A-Z0-9_]{0,63}$" },
          purpose: { type: "string", maxLength: PURPOSE_MAX },
        },
        required: ["name", "purpose"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        allowedKeys(input, ["name", "purpose"]);
        const root = ctx.location.project.canonical;
        const role = await callerRole(ctx, root, chiefAgentID, context);
        requireChief(role);
        const value = input as { name: string; purpose: string };
        const name = validateSecretName(value.name);
        const purpose = purposeText(value.purpose);
        try {
          vaultPassphrase();
        } catch (error) {
          return { content: lockedMessage(error) };
        }
        const form = formApi(ctx);
        let secretValue: string | undefined;
        if (!form?.create || !form.get) {
          try {
            secretValue = await nativeValue(
              ctx,
              ui(`保存密钥：${name}`, `Save secret: ${name}`),
              ui(
                `即将保存到项目密钥库：${name}；用途：${purpose}；请输入值（不会显示在聊天中）`,
                `Store in project vault: ${name}; purpose: ${purpose}; enter value (never shown in chat)`,
              ),
            );
          } catch (error) {
            log(root, "ERROR", "vault native prompt failed", { form: true }, error);
            return {
              content:
                "vault_request: error: no secure input form is available; use vault_unlock or set a passphrase",
            };
          }
          if (secretValue === undefined) return { content: `vault_request: cancelled ${name}` };
        } else {
          let formID: string;
          try {
            const created = await form.create({
              sessionID: context.sessionID,
              title: ui(`保存密钥：${name}`, `Save secret: ${name}`),
              metadata: {
                kind: "question",
                "oh-my-team": { vault: true, name },
              },
              fields: [
                {
                  key: "value",
                  title: ui("密钥值", "Secret value"),
                  description: ui(
                    `用途：${purpose}；保存后模型不可见`,
                    `Purpose: ${purpose}; never shown to the model`,
                  ),
                  type: "string",
                  required: true,
                  minLength: VAULT_MIN_VALUE,
                  maxLength: VAULT_MAX_VALUE,
                },
              ],
            });
            formID = (created as unknown as { data?: FormInfo }).data?.id ?? created.id;
          } catch (error) {
            log(root, "ERROR", "vault form create failed", { form: true }, error);
            return { content: "vault_request: error: could not create the secret form" };
          }
          const configuredTimeout = ctx.options?.["vaultFormTimeoutMs"];
          const timeoutMs =
            typeof configuredTimeout === "number" && Number.isFinite(configuredTimeout)
              ? Math.max(50, configuredTimeout)
              : DEFAULT_FORM_TIMEOUT_MS;
          let result;
          try {
            result = await waitForForm(form, context.sessionID, formID, timeoutMs);
          } catch (error) {
            log(root, "ERROR", "vault form read failed", { formID }, error);
            return { content: "vault_request: error: could not read the secret form" };
          }
          if (result.status === "cancelled") {
            return { content: `vault_request: cancelled ${name}` };
          }
          if (result.status === "answered") {
            secretValue = result.value;
          } else {
            try {
              secretValue = await nativeValue(
                ctx,
                `Secret request: ${name}`,
                `${purpose}\n\nEnter ${name}:`,
              );
            } catch (error) {
              log(root, "ERROR", "vault native prompt failed", { form: true }, error);
              return { content: `vault_request: timeout waiting for ${name}; nothing was saved` };
            }
            if (secretValue === undefined) {
              return { content: `vault_request: cancelled ${name}` };
            }
          }
        }
        if (secretValue === undefined) {
          return { content: `vault_request: timeout waiting for ${name}; nothing was saved` };
        }
        let meta;
        try {
          meta = await upsertSecret(root, {
            name,
            value: secretValue,
            purpose,
          });
        } catch (error) {
          log(root, "ERROR", "vault save failed", { name }, error);
          return { content: `vault_request: error saving ${name}; nothing was returned` };
        }
        return {
          content: `vault_request: saved ${meta.name} purpose=${meta.purpose || "-"} createdAt=${meta.createdAt}`,
          metadata: {
            name: meta.name,
            purpose: meta.purpose,
            createdAt: meta.createdAt,
            updatedAt: meta.updatedAt,
          },
        };
      },
    });

    editor.add({
      name: "vault_list",
      description: "List secret names/purpose/timestamps. Values are never returned.",
      input: { type: "object", properties: {}, additionalProperties: false } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        allowedKeys(input, []);
        const root = ctx.location.project.canonical;
        await callerRole(ctx, root, chiefAgentID, context);
        const secrets = await listSecrets(root);
        return {
          content:
            secrets.length === 0
              ? "vault_list: empty"
              : secrets
                  .map(
                    (secret) =>
                      `${secret.name} purpose=${secret.purpose || "-"} createdAt=${secret.createdAt} updatedAt=${secret.updatedAt}`,
                  )
                  .join("\n"),
          metadata: { count: secrets.length },
        };
      },
    });

    editor.add({
      name: "vault_status",
      description: "Report whether the vault passphrase is available and how many entries exist.",
      input: { type: "object", properties: {}, additionalProperties: false } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        allowedKeys(input, []);
        const root = ctx.location.project.canonical;
        await callerRole(ctx, root, chiefAgentID, context);
        const status = await vaultStatus(root);
        return {
          content: [
            `vault_status: ${status.available ? "available" : "locked"}`,
            ...(status.source ? [`source=${status.source}`] : []),
            ...(status.count !== undefined ? [`entries=${status.count}`] : []),
            ...(status.reason ? [`reason=${status.reason}`] : []),
          ].join("\n"),
          metadata: status,
        };
      },
    });

    editor.add({
      name: "vault_remove",
      description: "Remove a stored secret. Chief only; values are never returned.",
      input: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        allowedKeys(input, ["name"]);
        const root = ctx.location.project.canonical;
        const role = await callerRole(ctx, root, chiefAgentID, context);
        requireChief(role);
        const name = validateSecretName((input as { name: string }).name);
        const removed = await removeSecret(root, name);
        if (!removed) return { content: `vault_remove: ${name} not found` };
        return {
          content: `vault_remove: removed ${removed.name}`,
          metadata: {
            name: removed.name,
            purpose: removed.purpose,
            createdAt: removed.createdAt,
            updatedAt: removed.updatedAt,
          },
        };
      },
    });

    editor.add({
      name: "vault_shell",
      description:
        "Run a command with OH_MY_TEAM_SECRET_<NAME> injected. Never print secrets; stdout/stderr values are redacted.",
      input: {
        type: "object",
        properties: {
          command: { type: "string", maxLength: 20_000 },
          cwd: { type: "string" },
          timeoutMs: { type: "number" },
        },
        required: ["command"],
        additionalProperties: false,
      } as const,
      options: { codemode: true },
      execute: async (input, context) => {
        allowedKeys(input, ["command", "cwd", "timeoutMs"]);
        const root = ctx.location.project.canonical;
        await callerRole(ctx, root, chiefAgentID, context);
        const value = input as { command: string; cwd?: string; timeoutMs?: number };
        if (!value.command?.trim()) throw new Error("command is required");
        const payload = await loadVault(root);
        const result = await runVaultShell(root, payload, value);
        const stdout = clip(redact(result.stdout, payload));
        const stderr = clip(redact(result.stderr, payload));
        return {
          content: clip(
            [
              stdout ? `stdout:\n${stdout}` : "stdout: (empty)",
              stderr ? `stderr:\n${stderr}` : "stderr: (empty)",
              `exit code: ${result.exitCode ?? "-"}${result.timedOut ? " (timed out)" : ""}`,
            ].join("\n"),
          ),
          metadata: {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
          },
        };
      },
    });
  });
}
