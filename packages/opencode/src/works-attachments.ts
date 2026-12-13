import { createHash } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertProjectLocal, ensurePrivateDir } from "@oh-my-team/core";
import { assertNoSymlinkPath } from "./skill-files.js";
import { worksDir, WORK_LIMITS, type WorkAttachment } from "./works-store.js";

export const WORK_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const WORK_ATTACHMENTS_TOTAL_MAX_BYTES = 50 * 1024 * 1024;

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
  return /^\.env(\..*)?$/i.test(basename(name.replace(/\\/g, "/")));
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
    return {
      bytes: decoded.bytes,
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
  const bytes = await readFile(path);
  if (bytes.length > maxFile) {
    throw new Error(
      `attachment ${sourceLabel(source)} exceeds ${maxFile} bytes (actual ${bytes.length})`,
    );
  }
  return { bytes, defaultName: basename(path) };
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
    await rm(dirname(dir), { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return result;
}
