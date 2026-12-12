import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";

export const VAULT_ENCRYPTED_VERSION = 2;
export const VAULT_PASSPHRASE_ENV = "OH_MY_TEAM_SECRETS_PASSPHRASE";
export const VAULT_PASSPHRASE_FILE_ENV = "OH_MY_TEAM_SECRETS_PASSPHRASE_FILE";
export const VAULT_MIN_PASSPHRASE = 8;
export const VAULT_MAX_PASSPHRASE = 1_024;

const KDF = { name: "scrypt", N: 1 << 15, r: 8, p: 1 } as const;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AAD = Buffer.from("oh-my-team vault v1", "utf8");

export class VaultPassphraseError extends Error {
  readonly code = "vault/passphrase";
  constructor(message = "The vault passphrase did not unlock the file.") {
    super(message);
  }
}

export class VaultFormatError extends Error {
  readonly code = "vault/format";
  constructor(message = "The vault file is not in a readable form.") {
    super(message);
  }
}

export interface VaultEnvelope {
  version: number;
  encrypted: true;
  kdf: { name: string; N: number; r: number; p: number };
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export function vaultPassphraseFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { passphrase: string; source: "env" | "file" } | { error: string } | undefined {
  const direct = env[VAULT_PASSPHRASE_ENV];
  if (typeof direct === "string" && direct !== "") {
    return validPassphrase(direct)
      ? { passphrase: direct, source: "env" }
      : { error: `${VAULT_PASSPHRASE_ENV} must be ${VAULT_MIN_PASSPHRASE}-${VAULT_MAX_PASSPHRASE} characters.` };
  }
  const file = env[VAULT_PASSPHRASE_FILE_ENV];
  if (typeof file === "string" && file.trim() !== "") {
    try {
      const passphrase = readFileSync(file, "utf8").replace(/\r?\n$/, "");
      return validPassphrase(passphrase)
        ? { passphrase, source: "file" }
        : { error: `${VAULT_PASSPHRASE_FILE_ENV} must contain a ${VAULT_MIN_PASSPHRASE}-${VAULT_MAX_PASSPHRASE} character passphrase.` };
    } catch (error) {
      return {
        error: `${VAULT_PASSPHRASE_FILE_ENV} could not be read (${(error as NodeJS.ErrnoException)?.code ?? "error"}).`,
      };
    }
  }
  return undefined;
}

function validPassphrase(value: string): boolean {
  return (
    value.length >= VAULT_MIN_PASSPHRASE &&
    value.length <= VAULT_MAX_PASSPHRASE
  );
}

function derive(passphrase: string, salt: Buffer, kdf: VaultEnvelope["kdf"]): Buffer {
  return scryptSync(Buffer.from(passphrase, "utf8"), salt, KEY_BYTES, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 256 * 1024 * 1024,
  });
}

function safeKdf(value: VaultEnvelope["kdf"]): VaultEnvelope["kdf"] {
  if (!value || value.name !== "scrypt" || value.N !== KDF.N || value.r !== KDF.r || value.p !== KDF.p) {
    throw new VaultFormatError("The vault uses unsupported key derivation settings.");
  }
  return value;
}

function b64(value: Buffer): string {
  return value.toString("base64");
}

function unb64(value: unknown, name: string): Buffer {
  if (typeof value !== "string" || value === "") {
    throw new VaultFormatError(`The vault has no ${name}.`);
  }
  const buffer = Buffer.from(value, "base64");
  if (buffer.length === 0) throw new VaultFormatError(`The vault ${name} is empty.`);
  return buffer;
}

export function encryptVault(payload: unknown, passphrase: string): VaultEnvelope {
  if (!validPassphrase(passphrase)) throw new VaultPassphraseError();
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = derive(passphrase, salt, KDF);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    version: VAULT_ENCRYPTED_VERSION,
    encrypted: true,
    kdf: { ...KDF },
    salt: b64(salt),
    iv: b64(iv),
    tag: b64(cipher.getAuthTag()),
    ciphertext: b64(ciphertext),
  };
}

export function decryptVault(envelope: unknown, passphrase: string): unknown {
  if (!envelope || typeof envelope !== "object") throw new VaultFormatError();
  const value = envelope as Partial<VaultEnvelope>;
  if (value.version !== VAULT_ENCRYPTED_VERSION || value.encrypted !== true) {
    throw new VaultFormatError("The vault file is not encrypted with a supported version.");
  }
  if (!validPassphrase(passphrase)) throw new VaultPassphraseError();
  const kdf = safeKdf(value.kdf as VaultEnvelope["kdf"]);
  const salt = unb64(value.salt, "salt");
  const iv = unb64(value.iv, "IV");
  const tag = unb64(value.tag, "authentication tag");
  const ciphertext = unb64(value.ciphertext, "ciphertext");
  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || tag.length < 16) {
    throw new VaultFormatError();
  }
  const key = derive(passphrase, salt, kdf);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new VaultPassphraseError(
      "The passphrase did not unlock the vault, or the vault file is damaged.",
    );
  }
  try {
    return JSON.parse(plaintext.toString("utf8")) as unknown;
  } catch {
    throw new VaultFormatError("The vault decrypted to invalid JSON.");
  }
}
