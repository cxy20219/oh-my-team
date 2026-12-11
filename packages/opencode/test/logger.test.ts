import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { logFile, writeLog } from "../src/logger.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-log-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("plugin log rotation", () => {
  it("rotates at the configured size and keeps backups", async () => {
    const project = await root();
    const options = { maxBytes: 220, maxBackups: 2 };

    for (let index = 0; index < 12; index += 1) {
      await writeLog(project, "INFO", `entry-${index}`, { index }, undefined, options);
    }

    const file = logFile(project);
    const files = (await readdir(join(project, ".oh-my-team", "logs"))).sort();
    expect(files).toEqual(["oh-my-team.log", "oh-my-team.log.1", "oh-my-team.log.2"]);

    const active = await readFile(file, "utf8");
    expect((await stat(file)).size).toBeLessThanOrEqual(options.maxBytes);
    expect(active).toContain("entry-11");

    const previous = await readFile(`${file}.1`, "utf8");
    expect(previous).toContain("entry-");
    expect(previous).not.toContain("entry-11");
  });

  it("serializes concurrent writes without losing lines", async () => {
    const project = await root();
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        writeLog(project, "INFO", `concurrent-${index}`, undefined, undefined, {
          maxBytes: 260,
          maxBackups: 4,
        }),
      ),
    );

    const file = logFile(project);
    const names = (await readdir(join(project, ".oh-my-team", "logs"))).filter((name) =>
      name.startsWith("oh-my-team.log"),
    );
    const content = (
      await Promise.all(names.map((name) => readFile(join(project, ".oh-my-team", "logs", name), "utf8")))
    ).join("");
    for (let index = 0; index < 20; index += 1) {
      expect(content).toContain(`concurrent-${index}`);
    }
  });

  it("records error name and stack", async () => {
    const project = await root();
    const error = new Error("boom");
    error.stack = "Error: boom\n    at test";
    await writeLog(project, "ERROR", "failed", { role: "frontend" }, error);

    const content = await readFile(logFile(project), "utf8");
    expect(content).toContain("ERROR failed");
    expect(content).toContain('"message":"boom"');
    expect(content).toContain("at test");
  });
});
