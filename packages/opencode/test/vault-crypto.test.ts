import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  VaultPassphraseError,
  encryptVault,
  decryptVault,
  vaultPassphraseFromEnv,
} from "../src/vault-crypto.js";
import {
  containsSecretValue,
  listSecrets,
  loadVault,
  redactSecretValues,
  removeSecret,
  secretEnvironment,
  upsertSecret,
  vaultFile,
  vaultStatus,
} from "../src/vault-store.js";

const PASS = "correct horse battery staple";
const roots: string[] = [];
const originalPass = process.env.OH_MY_TEAM_SECRETS_PASSPHRASE;
const originalFile = process.env.OH_MY_TEAM_SECRETS_PASSPHRASE_FILE;

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-vault-"));
  roots.push(value);
  return value;
}

function setPass(value = PASS): void {
  process.env.OH_MY_TEAM_SECRETS_PASSPHRASE = value;
  delete process.env.OH_MY_TEAM_SECRETS_PASSPHRASE_FILE;
}

afterEach(async () => {
  if (originalPass === undefined) delete process.env.OH_MY_TEAM_SECRETS_PASSPHRASE;
  else process.env.OH_MY_TEAM_SECRETS_PASSPHRASE = originalPass;
  if (originalFile === undefined) delete process.env.OH_MY_TEAM_SECRETS_PASSPHRASE_FILE;
  else process.env.OH_MY_TEAM_SECRETS_PASSPHRASE_FILE = originalFile;
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("vault crypto and store", () => {
  it("round-trips AES-256-GCM payloads and rejects wrong passphrases or tampering", () => {
    setPass();
    const payload = { version: 1, secrets: [{ name: "TOKEN", value: "secret-value" }] };
    const envelope = encryptVault(payload, PASS);
    expect(decryptVault(envelope, PASS)).toEqual(payload);
    expect(() => decryptVault(envelope, "wrong passphrase")).toThrow(VaultPassphraseError);
    const tampered = {
      ...envelope,
      ciphertext: `${envelope.ciphertext.slice(0, -4)}AAAA`,
    };
    expect(() => decryptVault(tampered, PASS)).toThrow(VaultPassphraseError);
  });

  it("stores an encrypted 0600 vault with metadata-only list/status", async () => {
    setPass();
    const project = await root();
    const first = await upsertSecret(project, {
      name: "API_TOKEN",
      value: "super-secret-value",
      purpose: "call the API",
    });
    expect(first).toMatchObject({ name: "API_TOKEN", purpose: "call the API" });
    expect(first).not.toHaveProperty("value");

    const raw = await readFile(vaultFile(project), "utf8");
    expect(raw).not.toContain("super-secret-value");
    expect(raw).not.toContain("API_TOKEN");
    expect((await stat(vaultFile(project))).mode & 0o777).toBe(0o600);
    expect((await stat(join(project, ".oh-my-team", "secrets"))).mode & 0o777).toBe(0o700);

    const listed = await listSecrets(project);
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty("value");
    const status = await vaultStatus(project);
    expect(status).toMatchObject({ available: true, count: 1, source: "env" });

    const payload = await loadVault(project);
    expect(secretEnvironment(payload)).toEqual({
      OH_MY_TEAM_SECRET_API_TOKEN: "super-secret-value",
    });
    expect(redactSecretValues("x super-secret-value y", payload)).toBe(
      "x [secret:API_TOKEN] y",
    );
    expect(containsSecretValue("x super-secret-value y", payload)).toBe(true);

    const second = await upsertSecret(project, {
      name: "API_TOKEN",
      value: "replacement-secret",
      purpose: "rotated",
    });
    expect(second.createdAt).toBe(first.createdAt);
    expect((await loadVault(project)).secrets[0]?.value).toBe("replacement-secret");

    const removed = await removeSecret(project, "API_TOKEN");
    expect(removed?.name).toBe("API_TOKEN");
    expect(await listSecrets(project)).toEqual([]);
    expect(await removeSecret(project, "API_TOKEN")).toBeUndefined();
  });

  it("throws a clear locked error for reads/writes without a passphrase", async () => {
    const project = await root();
    delete process.env.OH_MY_TEAM_SECRETS_PASSPHRASE;
    delete process.env.OH_MY_TEAM_SECRETS_PASSPHRASE_FILE;
    await expect(
      upsertSecret(project, { name: "TOKEN", value: "secret-value" }),
    ).rejects.toThrow(/vault is locked/);
    await expect(listSecrets(project)).rejects.toThrow(/vault is locked/);
    expect(await vaultStatus(project)).toMatchObject({ available: false });

    process.env.OH_MY_TEAM_SECRETS_PASSPHRASE_FILE = join(project, "missing-pass");
    expect(vaultPassphraseFromEnv()).toMatchObject({ error: expect.stringContaining("could not be read") });
  });

  it("does not unlock with a different passphrase", async () => {
    setPass();
    const project = await root();
    await upsertSecret(project, { name: "TOKEN", value: "secret-value" });
    setPass("another correct horse battery staple");
    await expect(loadVault(project)).rejects.toThrow(VaultPassphraseError);
  });
});
