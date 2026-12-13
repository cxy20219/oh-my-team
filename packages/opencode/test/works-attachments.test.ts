import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORK_ATTACHMENT_MAX_BYTES,
  WORK_ATTACHMENTS_TOTAL_MAX_BYTES,
  materializeWorkAttachments,
  maybeDownscaleImage,
} from "../src/works-attachments.js";
import { worksDir } from "../src/works-store.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-attach-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("work attachments", () => {
  it("decodes inline data and records hash and project-relative path", async () => {
    const project = await root();
    const bytes = Buffer.from("hello attachment", "utf8");
    const attachments = await materializeWorkAttachments(project, "w-1", [
      {
        name: "note.txt",
        uri: `data:text/plain;base64,${bytes.toString("base64")}`,
        purpose: "spec",
      },
    ]);
    expect(attachments).toHaveLength(1);
    const attachment = attachments[0]!;
    expect(attachment.name).toBe("note.txt");
    expect(attachment.path).toBe(".oh-my-team/works/w-1/attachments/note.txt");
    expect(attachment.uri).toBe(pathToFileURL(join(project, attachment.path)).href);
    expect(attachment.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(attachment.purpose).toBe("spec");
    expect(await readFile(join(project, attachment.path), "utf8")).toBe("hello attachment");
  });

  it("copies file:// sources and makes duplicate names unique", async () => {
    const project = await root();
    const source = join(project, "source.txt");
    await writeFile(source, "copy me", "utf8");
    const attachments = await materializeWorkAttachments(project, "w-2", [
      { name: "same.txt", uri: pathToFileURL(source).href },
      { name: "same.txt", path: "source.txt" },
    ]);
    expect(attachments.map((attachment) => attachment.name)).toEqual([
      "same.txt",
      "same-2.txt",
    ]);
    for (const attachment of attachments) {
      expect(await readFile(join(project, attachment.path), "utf8")).toBe("copy me");
    }
  });

  it("sanitizes names so they cannot traverse directories", async () => {
    const project = await root();
    await writeFile(join(project, "source.txt"), "copy me", "utf8");
    const [attachment] = await materializeWorkAttachments(project, "w-3", [
      { name: "../../evil.txt", path: "source.txt" },
    ], { maxFileBytes: 32 });
    expect(attachment?.name).toBe("evil.txt");
    expect(attachment?.path).toBe(".oh-my-team/works/w-3/attachments/evil.txt");
  });

  it("rejects project escapes and symlinked sources", async () => {
    const project = await root();
    const outside = await root();
    await writeFile(join(outside, "outside.txt"), "outside", "utf8");
    await expect(
      materializeWorkAttachments(project, "w-4", [{ path: "../outside.txt" }]),
    ).rejects.toThrow(/escapes project root/);
    await expect(
      materializeWorkAttachments(project, "w-4", [
        { uri: pathToFileURL(join(outside, "outside.txt")).href },
      ]),
    ).rejects.toThrow(/escapes project root/);

    await symlink(join(outside, "outside.txt"), join(project, "link.txt"));
    await expect(
      materializeWorkAttachments(project, "w-5", [{ path: "link.txt" }]),
    ).rejects.toThrow(/symbolic link/);
  });

  it("enforces per-file and total limits and cleans partial output", async () => {
    const project = await root();
    expect(WORK_ATTACHMENT_MAX_BYTES).toBe(20 * 1024 * 1024);
    expect(WORK_ATTACHMENTS_TOTAL_MAX_BYTES).toBe(50 * 1024 * 1024);
    await expect(
      materializeWorkAttachments(
        project,
        "w-6",
        [{ name: "big.txt", uri: "data:text/plain;base64,aGVsbG8=" }],
        { maxFileBytes: 4 },
      ),
    ).rejects.toThrow(/exceeds 4 bytes/);
    await expect(
      materializeWorkAttachments(
        project,
        "w-7",
        [
          { name: "a.txt", uri: "data:text/plain;base64,YWFh" },
          { name: "b.txt", uri: "data:text/plain;base64,YmJi" },
        ],
        { maxTotalBytes: 5 },
      ),
    ).rejects.toThrow(/exceed 5 bytes in total/);
    await expect(readFile(join(worksDir(project, "w-7"), "attachments", "a.txt"))).rejects.toThrow();
  });

  it("rejects an oversized file from stat before reading it and writes nothing", async () => {
    const project = await root();
    await writeFile(join(project, "big.bin"), "x".repeat(11), "utf8");
    await expect(
      materializeWorkAttachments(
        project,
        "w-8",
        [{ name: "big.bin", path: "big.bin" }],
        { maxFileBytes: 10 },
      ),
    ).rejects.toThrow(/exceeds 10 bytes \(actual 11\)/);
    expect(existsSync(join(worksDir(project, "w-8"), "attachments"))).toBe(false);
  });

  it("estimates data URI payload size before decoding and enforces exact bytes after", async () => {
    const project = await root();
    await expect(
      materializeWorkAttachments(
        project,
        "w-9",
        [{ name: "big.txt", uri: "data:text/plain;base64,aGVsbG8=" }],
        { maxFileBytes: 4 },
      ),
    ).rejects.toThrow(/exceeds 4 bytes \(estimated 6\)/);
    await expect(
      materializeWorkAttachments(
        project,
        "w-10",
        [{ name: "big.txt", uri: "data:text/plain,abcdef" }],
        { maxFileBytes: 4 },
      ),
    ).rejects.toThrow(/exceeds 4 bytes \(estimated 6\)/);
    expect(existsSync(join(worksDir(project, "w-9"), "attachments"))).toBe(false);
    expect(existsSync(join(worksDir(project, "w-10"), "attachments"))).toBe(false);
  });

  it("rejects more than eight sources before creating any directory", async () => {
    const project = await root();
    const sources = Array.from({ length: 9 }, (_, index) => ({
      name: `note-${index}.txt`,
      uri: "data:text/plain;base64,aGk=",
    }));
    await expect(
      materializeWorkAttachments(project, "w-11", sources),
    ).rejects.toThrow(/attachments exceed 8 files/);
    expect(existsSync(worksDir(project, "w-11"))).toBe(false);
  });

  it("allows .env.example and refuses .env, key and credential files", async () => {
    const project = await root();
    await writeFile(join(project, ".env"), "TOKEN=secret\n", "utf8");
    await writeFile(join(project, ".env.local"), "TOKEN=secret\n", "utf8");
    await writeFile(join(project, ".env.example"), "TOKEN=\n", "utf8");
    await writeFile(join(project, "key.pem"), "pem\n", "utf8");
    await writeFile(join(project, "id_rsa"), "key\n", "utf8");
    await writeFile(join(project, "secrets.json"), "{}\n", "utf8");
    await expect(
      materializeWorkAttachments(project, "w-12", [{ path: ".env" }]),
    ).rejects.toThrow("refusing to attach secret file");
    await expect(
      materializeWorkAttachments(project, "w-13", [
        { uri: pathToFileURL(join(project, ".env")).href },
      ]),
    ).rejects.toThrow("refusing to attach secret file");
    await expect(
      materializeWorkAttachments(project, "w-14", [{ path: ".env.local" }]),
    ).rejects.toThrow("refusing to attach secret file");
    for (const [index, name] of ["key.pem", "id_rsa", "secrets.json"].entries()) {
      await expect(
        materializeWorkAttachments(project, `w-secret-${index}`, [{ path: name }]),
      ).rejects.toThrow("refusing to attach secret file");
    }
    const [example] = await materializeWorkAttachments(project, "w-example", [
      { path: ".env.example" },
    ]);
    expect(await readFile(join(project, example!.path), "utf8")).toBe("TOKEN=\n");
  });

  it("keeps original bytes when optional sharp is unavailable", async () => {
    const bytes = Buffer.from("not-an-image");
    expect(await maybeDownscaleImage(bytes, "image/png")).toEqual(bytes);
  });
});
