import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { attachmentsByName, callerAttachments, forwardPrompt } from "../src/attachments.js";
import type { Ctx } from "../src/state-sync.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-attachments-"));
  roots.push(value);
  return value;
}

function ctxWith(messages: unknown[]): Ctx {
  return {
    session: {
      context: async () => messages,
    },
  } as unknown as Ctx;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

describe("caller attachments", () => {
  it("forwards URI and inline files from the latest user message with files", async () => {
    const project = await root();
    const inside = join(project, "spec.pdf");
    const messages = [
      {
        type: "user",
        text: "first",
        files: [
          {
            data: "",
            mime: "application/pdf",
            source: { type: "uri", uri: pathToFileURL(inside).toString() },
            name: "spec.pdf",
          },
        ],
      },
      { type: "user", text: "no files" },
      {
        type: "user",
        text: "inline",
        files: [
          {
            data: "aGVsbG8=",
            mime: "text/plain",
            source: { type: "inline" },
            name: "hello.txt",
          },
        ],
      },
    ];
    const files = await callerAttachments(ctxWith(messages), "ses_test", project);
    expect(files).toEqual([{ uri: "data:text/plain;base64,aGVsbG8=", name: "hello.txt" }]);
  });

  it("builds a compact attachment header without the user request", async () => {
    const project = await root();
    const messages = [
      {
        type: "user",
        text: "授权为什么弹两次，把第二次弹窗去掉可以吗",
        files: [
          {
            data: "aGVsbG8=",
            mime: "image/png",
            source: { type: "inline" },
            name: "image.png",
          },
        ],
      },
      { type: "assistant", text: "两个弹窗职责不同，不建议直接删除原生弹窗。" },
    ];
    const files = await callerAttachments(ctxWith(messages), "ses_test", project);
    expect(files).toHaveLength(1);
    const text = forwardPrompt("背景：授权弹窗有两个职责。结论：保留原生弹窗。任务：给方案。", files);
    expect(text).toContain("附件转发（来自 Chief）");
    expect(text).toContain("附件：image.png");
    expect(text).not.toContain("授权为什么弹两次");
    expect(text).not.toContain("两个弹窗职责不同");
    expect(text).toContain("背景、结论和任务见下方说明。");
    expect(forwardPrompt("只发文字", [])).toBe("只发文字");
  });

  it("auto-forward uses only the latest user message", async () => {
    const project = await root();
    const oldFile = {
      data: "b2xk",
      mime: "image/png",
      source: { type: "inline" },
      name: "old.png",
    };
    const newFile = {
      data: "bmV3",
      mime: "image/png",
      source: { type: "inline" },
      name: "new.png",
    };
    const messages = [
      { type: "user", text: "old task", files: [oldFile] },
      { type: "assistant", text: "done" },
      { type: "user", text: "new task without files" },
    ];
    const latest = await callerAttachments(ctxWith(messages), "ses_test", project, 5, {
      latestOnly: true,
    });
    expect(latest).toEqual([]);
    const recent = await callerAttachments(ctxWith(messages), "ses_test", project);
    expect(recent[0]?.name).toBe("old.png");

    const named = await attachmentsByName(
      ctxWith([...messages, { type: "user", text: "new task", files: [newFile] }]),
      "ses_test",
      project,
      ["old.png"],
    );
    expect(named[0]?.name).toBe("old.png");
    await expect(
      attachmentsByName(ctxWith(messages), "ses_test", project, ["missing.png"]),
    ).rejects.toThrow(/not found/);
  });

  it("accepts /var and /private/var aliases", async () => {
    const project = await root();
    const realProject = realpathSync(project);
    const inside = join(project, "alias.txt");
    await writeFile(inside, "alias\n");
    const messages = [
      {
        type: "user",
        text: "alias",
        files: [
          {
            data: "",
            mime: "text/plain",
            source: { type: "uri", uri: pathToFileURL(inside).toString() },
          },
        ],
      },
    ];
    const files = await callerAttachments(ctxWith(messages), "ses_test", realProject);
    expect(files).toEqual([{ uri: pathToFileURL(inside).toString() }]);
  });

  it("drops file URIs outside the project", async () => {
    const project = await root();
    await writeFile(join(project, "ok.txt"), "ok\n");
    const messages = [
      {
        type: "user",
        text: "outside",
        files: [
          {
            data: "",
            mime: "text/plain",
            source: { type: "uri", uri: "file:///tmp/outside.txt" },
          },
        ],
      },
      {
        type: "user",
        text: "inside",
        files: [
          {
            data: "",
            mime: "text/plain",
            source: { type: "uri", uri: pathToFileURL(join(project, "ok.txt")).toString() },
          },
        ],
      },
    ];
    const files = await callerAttachments(ctxWith(messages), "ses_test", project);
    expect(files).toEqual([{ uri: pathToFileURL(join(project, "ok.txt")).toString() }]);
  });
});
