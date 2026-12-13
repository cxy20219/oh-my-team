import { createHash } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertProjectLocal, ensurePrivateDir } from "@oh-my-team/core";
import { assertNoSymlinkPath } from "./skill-files.js";
import { worksDir, WORK_LIMITS, type WorkAttachment } from "./works-store.js";
import { log } from "./logger.js";

export const WORK_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const WORK_ATTACHMENTS_TOTAL_MAX_BYTES = 50 * 1024 * 1024;
export const WORK_IMAGE_MAX_EDGE_DEFAULT = 1_568;
const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
let warnedImageDownscale = false;

export interface WorkAttachmentSource {
  name?: string;
  /** Project-relative or project-local file path. */
  path?: string;
  /** file:// or data: URI (host attachments). */
  uri?: string;
  purpose?: string;
}

export interface WorkAttachmentLimits {
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

type MaterializeOptions = WorkAttachmentLimits;

const MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
};

function imageMaxEdge(): number {
  const raw = process.env.OH_MY_TEAM_IMAGE_MAX_EDGE;
  if (raw === undefined || raw.trim() === "") return WORK_IMAGE_MAX_EDGE_DEFAULT;
  const value = Number(raw);
  if (!Number.isFinite(value)) return WORK_IMAGE_MAX_EDGE_DEFAULT;
  const edge = Math.floor(value);
  return edge <= 0 ? 0 : edge;
}

function imageMimeForName(name: string): string | undefined {
  const ext = extname(name).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return undefined;
}

/**
 * Best-effort image downscale. Sharp is optional and loaded dynamically; a
 * missing module, disabled env, unsupported mime or any error returns the
 * original bytes. Only a smaller result within maxFile is adopted.
 */
export async function maybeDownscaleImage(
  bytes: Buffer,
  mime: string | undefined,
  maxFile = WORK_ATTACHMENT_MAX_BYTES,
  root = process.cwd(),
): Promise<Buffer> {
  const edge = imageMaxEdge();
  if (edge === 0 || !mime || !IMAGE_MIME.has(mime)) return bytes;
  let loaded: unknown;
  try {
    const moduleName = "sharp";
    loaded = await import(moduleName);
  } catch {
    return bytes;
  }
  const factory =
    loaded && typeof loaded === "object" && "default" in loaded
      ? (loaded as { default: unknown }).default
      : loaded;
  if (typeof factory !== "function") return bytes;
  try {
    let pipeline = (factory as (input: Buffer) => {
      resize: (options: Record<string, unknown>) => any;
    })(bytes).resize({
      width: edge,
      height: edge,
      fit: "inside",
      withoutEnlargement: true,
    });
    if (mime === "image/jpeg") pipeline = pipeline.jpeg({ quality: 80 });
    else if (mime === "image/png") pipeline = pipeline.png({ compressionLevel: 9 });
    else pipeline = pipeline.webp({ quality: 80 });
    const output = (await pipeline.toBuffer()) as unknown;
    if (
      Buffer.isBuffer(output) &&
      output.length < bytes.length &&
      output.length <= maxFile
    ) {
      return output;
    }
    return bytes;
  } catch (error) {
    if (!warnedImageDownscale) {
      warnedImageDownscale = true;
      log(root, "WARN", "image downscale failed", { mime }, error);
    }
    return bytes;
  }
}

function safeName(raw: string | undefined, index: number, mime?: string): string {
  const fallbackExt = mime ? (MIME_EXT[mime] ?? "") : "";
  const base = basename((raw ?? "").replace(/\\/g, "/")).trim();
  let name = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .trim();
  if (!name) name = `attachment-${index + 1}${fallbackExt}`;
  if (name === "." || name === "..") name = `attachment-${index + 1}${fallbackExt}`;
  const ext = extname(name);
  if (name.length > 120) {
    name = `${name.slice(0, 120 - ext.length)}${ext}`;
  }
  return name;
}

function uniqueName(name: string, used: Set<string>): string {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = name;
  let at = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${stem}-${at}${ext}`;
    at += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function secretFile(name: string): boolean {
  const value = basename(name.replace(/\\/g, "/")).toLowerCase();
  if (/^\.env\.(example|sample|template)$/.test(value)) return false;
  if (/^\.env(\..*)?$/.test(value)) return true;
  if (/\.(pem|key)$/.test(value)) return true;
  if (/^(secrets\.(json|ya?ml)|\.secrets.*)$/.test(value)) return true;
  return value === "id_rsa" || value === "id_ed25519";
}

function sourceLabel(source: WorkAttachmentSource): string {
  return source.name ?? source.path ?? source.uri?.slice(0, 80) ?? "attachment";
}

function dataUri(
  uri: string,
  maxFile: number,
  label: string,
): { bytes: Buffer; mime?: string } {
  const match = /^data:([^,]*?),(.*)$/s.exec(uri);
  if (!match) throw new Error("invalid data URI attachment");
  const meta = match[1] ?? "";
  const payload = match[2] ?? "";
  const mime = meta.split(";")[0] || undefined;
  const base64 = /;base64(?:;|$)/i.test(meta);
  // Check the encoded payload before allocating the decoded buffer.
  const estimated = base64 ? Math.floor((payload.length * 3) / 4) : payload.length;
  if (estimated > maxFile) {
    throw new Error(
      `attachment ${label} exceeds ${maxFile} bytes (estimated ${estimated})`,
    );
  }
  const bytes = base64
    ? Buffer.from(payload, "base64")
    : Buffer.from(decodeURIComponent(payload), "utf8");
  if (bytes.length > maxFile) {
    throw new Error(`attachment ${label} exceeds ${maxFile} bytes (actual ${bytes.length})`);
  }
  return { bytes, ...(mime ? { mime } : {}) };
}

async function readSource(
  root: string,
  source: WorkAttachmentSource,
  maxFile: number,
): Promise<{ bytes: Buffer; defaultName?: string; mime?: string }> {
  const raw = source.uri ?? source.path;
  if (!raw) throw new Error("attachment needs path or uri");
  if (source.name && secretFile(source.name)) {
    throw new Error("refusing to attach secret file");
  }
  if (raw.startsWith("data:")) {
    const decoded = dataUri(raw, maxFile, sourceLabel(source));
    const bytes = await maybeDownscaleImage(
      decoded.bytes,
      decoded.mime,
      maxFile,
      root,
    );
    return {
      bytes,
      ...(source.name ? { defaultName: source.name } : {}),
      ...(decoded.mime ? { mime: decoded.mime } : {}),
    };
  }
  const path = raw.startsWith("file://")
    ? fileURLToPath(raw)
    : resolve(root, raw);
  if (secretFile(path)) throw new Error("refusing to attach secret file");
  assertProjectLocal(root, path);
  await assertNoSymlinkPath(root, path);
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`attachment is not a file: ${raw}`);
  if (info.size > maxFile) {
    throw new Error(
      `attachment ${sourceLabel(source)} exceeds ${maxFile} bytes (actual ${info.size})`,
    );
  }
  const original = await readFile(path);
  if (original.length > maxFile) {
    throw new Error(
      `attachment ${sourceLabel(source)} exceeds ${maxFile} bytes (actual ${original.length})`,
    );
  }
  const mime = imageMimeForName(path);
  const bytes = await maybeDownscaleImage(original, mime, maxFile, root);
  return {
    bytes,
    defaultName: basename(path),
    ...(mime ? { mime } : {}),
  };
}

/**
 * Copy host/user attachments into this Work's private directory.
 *
 * Only the current message should be passed in by the caller. Paths are
 * contained in the project root, symlinks are rejected, and every file is
 * content-addressed so a Work can be audited later.
 */
export async function materializeWorkAttachments(
  root: string,
  workId: string,
  inputs: ReadonlyArray<WorkAttachmentSource>,
  options: MaterializeOptions = {},
): Promise<WorkAttachment[]> {
  if (inputs.length === 0) return [];
  if (inputs.length > WORK_LIMITS.attachments) {
    throw new Error(`attachments exceed ${WORK_LIMITS.attachments} files`);
  }
  const projectRoot = resolve(root);
  const maxFile = options.maxFileBytes ?? WORK_ATTACHMENT_MAX_BYTES;
  const maxTotal = options.maxTotalBytes ?? WORK_ATTACHMENTS_TOTAL_MAX_BYTES;
  const dir = join(worksDir(projectRoot, workId), "attachments");
  assertProjectLocal(projectRoot, dir);
  await assertNoSymlinkPath(projectRoot, dir);
  await ensurePrivateDir(dir);

  const used = new Set<string>();
  const result: WorkAttachment[] = [];
  let total = 0;
  try {
    for (const [index, source] of inputs.entries()) {
      const sourceData = await readSource(projectRoot, source, maxFile);
      const bytes = sourceData.bytes;
      total += bytes.length;
      if (total > maxTotal) {
        throw new Error(`attachments exceed ${maxTotal} bytes in total`);
      }
      const name = uniqueName(
        safeName(source.name ?? sourceData.defaultName, index, sourceData.mime),
        used,
      );
      const target = join(dir, name);
      assertProjectLocal(projectRoot, target);
      await assertNoSymlinkPath(projectRoot, target);
      await writeFile(target, bytes, { mode: 0o600 });
      const rel = relative(projectRoot, target);
      if (!rel || rel.startsWith("..")) throw new Error(`attachment escapes project: ${name}`);
      result.push({
        name,
        path: rel,
        uri: pathToFileURL(target).href,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        ...(source.purpose ? { purpose: source.purpose.trim().slice(0, 300) } : {}),
      });
    }
  } catch (error) {
    await rm(dirname(dir), {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    }).catch(() => undefined);
    throw error;
  }
  return result;
}
