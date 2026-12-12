import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  assertProjectLocal,
  ensurePrivateDir,
  nowIso,
  writePrivateFile,
} from "@oh-my-team/core";
import {
  decryptVault,
  encryptVault,
  vaultPassphraseFromEnv,
  VAULT_MAX_PASSPHRASE,
  VAULT_MIN_PASSPHRASE,
  type VaultEnvelope,
} from "./vault-crypto.js";
import { assertNoSymlinkPath } from "./skill-files.js";

export const VAULT_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const VAULT_MIN_VALUE = 4;
export const VAULT_MAX_VALUE = 16_384;
export const VAULT_FILE_MAX_BYTES = 8 * 1024 * 1024;
export const VAULT_ENV_PREFIX = "OH_MY_TEAM_SECRET_";

export interface VaultSecret {
  name: string;
  value: string;
  purpose: string;
  createdAt: string;
  updatedAt: string;
}

export type VaultSecretMeta = Omit<VaultSecret, "value">;

export interface VaultPayload {
  version: 1;
  secrets: VaultSecret[];
}

export interface VaultStatus {
  available: boolean;
  count?: number;
  source?: "env" | "file" | "session";
  reason?: string;
}

/** Process-lifetime passphrase from vault_unlock; never written to disk. */
let sessionPassphrase: string | undefined;

export function setVaultSessionPassphrase(value: unknown): void {
  if (typeof value !== "string") throw new Error("passphrase must be a string");
  if (value.length < VAULT_MIN_PASSPHRASE || value.length > VAULT_MAX_PASSPHRASE) {
    throw new Error(
      `passphrase must be ${VAULT_MIN_PASSPHRASE}-${VAULT_MAX_PASSPHRASE} characters`,
    );
  }
  sessionPassphrase = value;
}

export function clearVaultSessionPassphrase(): void {
  sessionPassphrase = undefined;
}

export function vaultDir(root: string): string {
  return join(root, ".oh-my-team", "secrets");
}

export function vaultFile(root: string): string {
  return join(vaultDir(root), "vault.json");
}

const vaultLocks = new Map<string, Promise<void>>();

function withVaultLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const previous = vaultLocks.get(root) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  vaultLocks.set(root, tail);
  return run.finally(() => {
    if (vaultLocks.get(root) === tail) vaultLocks.delete(root);
  });
}

export function vaultPassphrase(): string {
  if (sessionPassphrase !== undefined) return sessionPassphrase;
  const value = vaultPassphraseFromEnv();
  if (!value) {
    throw new Error(
      "vault is locked: set OH_MY_TEAM_SECRETS_PASSPHRASE/_FILE or run vault_unlock",
    );
  }
  if ("error" in value) throw new Error(`vault is locked: ${value.error}`);
  return value.passphrase;
}

export function validateSecretName(name: unknown): string {
  const value = typeof name === "string" ? name.trim() : "";
  if (!VAULT_NAME_PATTERN.test(value)) {
    throw new Error(
      "secret name must match ^[A-Z][A-Z0-9_]{0,63}$ (for example GITHUB_TOKEN)",
    );
  }
  return value;
}

export function validateSecretValue(value: unknown): string {
  if (typeof value !== "string") throw new Error("secret value must be a string");
  const size = Array.from(value).length;
  if (size < VAULT_MIN_VALUE || size > VAULT_MAX_VALUE) {
    throw new Error(
      `secret value must be ${VAULT_MIN_VALUE}-${VAULT_MAX_VALUE} characters`,
    );
  }
  return value;
}

function validatePurpose(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (text.length > 300) throw new Error("secret purpose must be at most 300 characters");
  return text;
}

function validateSecret(value: unknown): VaultSecret {
  if (!value || typeof value !== "object") throw new Error("invalid vault secret");
  const item = value as Partial<VaultSecret>;
  return {
    name: validateSecretName(item.name),
    value: validateSecretValue(item.value),
    purpose: validatePurpose(item.purpose),
    createdAt: typeof item.createdAt === "string" ? item.createdAt : nowIso(),
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : nowIso(),
  };
}

function validatePayload(value: unknown): VaultPayload {
  if (!value || typeof value !== "object") throw new Error("invalid vault payload");
  const payload = value as Partial<VaultPayload>;
  if (payload.version !== 1 || !Array.isArray(payload.secrets)) {
    throw new Error("unsupported vault payload version");
  }
  const secrets: VaultSecret[] = [];
  const names = new Set<string>();
  for (const entry of payload.secrets) {
    const secret = validateSecret(entry);
    if (names.has(secret.name)) throw new Error(`duplicate vault secret ${secret.name}`);
    names.add(secret.name);
    secrets.push(secret);
  }
  return { version: 1, secrets };
}

async function readEnvelope(root: string): Promise<VaultEnvelope | undefined> {
  const path = vaultFile(root);
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isFile()) throw new Error("vault path is not a file");
  if (info.size > VAULT_FILE_MAX_BYTES) {
    throw new Error(`vault file exceeds ${VAULT_FILE_MAX_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("vault file is corrupted");
  }
  return parsed as VaultEnvelope;
}

async function writePayload(root: string, payload: VaultPayload): Promise<void> {
  const passphrase = vaultPassphrase();
  const path = vaultFile(root);
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
  await ensurePrivateDir(vaultDir(root));
  const envelope = encryptVault(validatePayload(payload), passphrase);
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writePrivateFile(tmp, `${JSON.stringify(envelope, null, 2)}\n`);
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

export async function loadVault(root: string): Promise<VaultPayload> {
  const passphrase = vaultPassphrase();
  const envelope = await readEnvelope(root);
  if (!envelope) return { version: 1, secrets: [] };
  let payload: unknown;
  try {
    payload = decryptVault(envelope, passphrase);
  } catch (error) {
    throw error;
  }
  return validatePayload(payload);
}

export async function listSecrets(root: string): Promise<VaultSecretMeta[]> {
  const payload = await loadVault(root);
  return payload.secrets
    .map(({ value: _value, ...meta }) => meta)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function upsertSecret(
  root: string,
  input: { name: unknown; value: unknown; purpose?: unknown },
): Promise<VaultSecretMeta> {
  const name = validateSecretName(input.name);
  const value = validateSecretValue(input.value);
  const purpose = validatePurpose(input.purpose);
  return withVaultLock(root, async () => {
    const payload = await loadVault(root);
    const now = nowIso();
    const index = payload.secrets.findIndex((secret) => secret.name === name);
    const createdAt = index >= 0 ? payload.secrets[index]!.createdAt : now;
    const secret: VaultSecret = {
      name,
      value,
      purpose,
      createdAt,
      updatedAt: now,
    };
    if (index >= 0) payload.secrets[index] = secret;
    else payload.secrets.push(secret);
    await writePayload(root, payload);
    const { value: _value, ...meta } = secret;
    return meta;
  });
}

export async function removeSecret(
  root: string,
  name: unknown,
): Promise<VaultSecretMeta | undefined> {
  const value = validateSecretName(name);
  return withVaultLock(root, async () => {
    const payload = await loadVault(root);
    const index = payload.secrets.findIndex((secret) => secret.name === value);
    if (index < 0) return undefined;
    const [removed] = payload.secrets.splice(index, 1);
    await writePayload(root, payload);
    const { value: _value, ...meta } = removed!;
    return meta;
  });
}

export async function vaultStatus(root: string): Promise<VaultStatus> {
  const env = vaultPassphraseFromEnv();
  const source = sessionPassphrase !== undefined ? "session" : env && "passphrase" in env ? env.source : undefined;
  if (!sessionPassphrase && !env) {
    return {
      available: false,
      reason: "set OH_MY_TEAM_SECRETS_PASSPHRASE/_FILE or run vault_unlock",
    };
  }
  if (!sessionPassphrase && env && "error" in env) {
    return { available: false, reason: env.error };
  }
  try {
    const payload = await loadVault(root);
    return {
      available: true,
      count: payload.secrets.length,
      ...(source ? { source } : {}),
    };
  } catch (error) {
    return {
      available: false,
      ...(source ? { source } : {}),
      reason: String(error),
    };
  }
}

export function secretEnvironment(payload: VaultPayload): Record<string, string> {
  const env: Record<string, string> = {};
  for (const secret of payload.secrets) {
    env[`${VAULT_ENV_PREFIX}${secret.name}`] = secret.value;
  }
  return env;
}

export function secretMetadata(payload: VaultPayload): VaultSecretMeta[] {
  return payload.secrets
    .map(({ value: _value, ...meta }) => meta)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Replace every known secret value with `[secret:<NAME>]`, longest value first. */
export function redactSecretValues(text: string, payload: VaultPayload): string {
  let output = text;
  const ordered = [...payload.secrets].sort((a, b) => b.value.length - a.value.length);
  for (const secret of ordered) {
    output = output.split(secret.value).join(`[secret:${secret.name}]`);
  }
  return output;
}

/** True when text contains a stored secret value; used to keep values out of memory/skills. */
export function containsSecretValue(text: string, payload: VaultPayload): boolean {
  if (!text) return false;
  return payload.secrets.some((secret) => text.includes(secret.value));
}
