import { appendFile, chmod, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensurePrivateDir } from "@oh-my-team/core";

/** Rotate the active plugin log once it reaches 1 MiB. */
export const LOG_MAX_BYTES = 1024 * 1024;
export const LOG_MAX_BACKUPS = 3;

export type LogLevel = "INFO" | "WARN" | "ERROR";

export interface LogOptions {
  maxBytes?: number;
  maxBackups?: number;
}

const queues = new Map<string, Promise<void>>();

export function logFile(root: string): string {
  return join(root, ".oh-my-team", "logs", "oh-my-team.log");
}

function serialize(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item instanceof Error) {
        return {
          name: item.name,
          message: item.message,
          stack: item.stack,
          ...(item.cause ? { cause: String(item.cause) } : {}),
        };
      }
      if (item && typeof item === "object") {
        if (seen.has(item)) return "[circular]";
        seen.add(item);
      }
      return item;
    });
  } catch {
    return JSON.stringify(String(value));
  }
}

function format(
  level: LogLevel,
  message: string,
  data: unknown,
  error: unknown,
): string {
  const parts = [new Date().toISOString(), level, message];
  if (data !== undefined) parts.push(serialize(data));
  if (error !== undefined) parts.push(serialize(error));
  return `${parts.join(" ")}\n`;
}

async function rotate(file: string, maxBackups: number): Promise<void> {
  for (let index = maxBackups; index >= 1; index -= 1) {
    const source = `${file}.${index}`;
    const target = `${file}.${index + 1}`;
    try {
      await rename(source, target);
    } catch {
      // Missing backups are fine.
    }
  }
  try {
    await rename(file, `${file}.1`);
  } catch {
    // A missing active log is fine.
  }
  await rm(`${file}.${maxBackups + 1}`, { force: true });
}

async function append(
  file: string,
  line: string,
  maxBytes: number,
  maxBackups: number,
): Promise<void> {
  await ensurePrivateDir(dirname(file));
  let size = 0;
  try {
    size = (await stat(file)).size;
  } catch {
    size = 0;
  }
  if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
    await rotate(file, maxBackups);
  }
  await appendFile(file, line, { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined);
}

/**
 * Append one diagnostic line to `.oh-my-team/logs/oh-my-team.log`.
 *
 * Writes are serialized per project. Rotation keeps the active file at or
 * below `maxBytes` and up to `maxBackups` older files. Logging never throws.
 */
export async function writeLog(
  root: string,
  level: LogLevel,
  message: string,
  data?: unknown,
  error?: unknown,
  options: LogOptions = {},
): Promise<void> {
  const file = logFile(root);
  const line = format(level, message, data, error);
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
  const maxBackups = options.maxBackups ?? LOG_MAX_BACKUPS;
  const previous = queues.get(file) ?? Promise.resolve();
  const run = previous
    .then(() => append(file, line, maxBytes, maxBackups))
    .catch(() => undefined);
  queues.set(file, run);
  try {
    await run;
  } finally {
    if (queues.get(file) === run) queues.delete(file);
  }
}

/** Test/diagnostic helper for the per-log-file write queue map. */
export function logQueueDepth(): number {
  return queues.size;
}

/** Wait for pending log writes; used by tests before removing a project. */
export async function flushLogs(root?: string): Promise<void> {
  if (root) {
    const pending = queues.get(logFile(root));
    if (pending) await pending;
    return;
  }
  await Promise.all([...queues.values()]);
}

/** Fire-and-forget logging for hot paths. */
export function log(
  root: string,
  level: LogLevel,
  message: string,
  data?: unknown,
  error?: unknown,
): void {
  void writeLog(root, level, message, data, error);
}
