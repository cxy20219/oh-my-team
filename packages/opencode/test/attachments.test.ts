import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { callerAttachments, callerForward, forwardPrompt } from "../src/attachments.js";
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

  it("captures the original request and the Chief analysis with attachments", async () => {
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
      { type: "user", text: "继续" },
    ];
    const forward = await callerForward(ctxWith(messages), "ses_test", project);
    expect(forward.attachments).toHaveLength(1);
    expect(forward.userText).toBe("授权为什么弹两次，把第二次弹窗去掉可以吗");
    expect(forward.assistantText).toContain("两个弹窗职责不同");

    const text = forwardPrompt("请评估并给方案", forward, forward.attachments);
    expect(text).toContain("用户原始请求：授权为什么弹两次");
    expect(text).toContain("Chief 的分析/结论：两个弹窗职责不同");
    expect(text).toContain("转发附件：image.png");
    expect(text).toContain("请评估并给方案");
    expect(forwardPrompt("只发文字", forward, [])).toBe("只发文字");
  });

  it("drops context that looks like a secret while keeping attachments", async () => {
    const project = await root();
    const messages = [
      {
        type: "user",
        text: "token AKIAABCDEFGHIJKLMNOP",
        files: [
          {
            data: "aGVsbG8=",
            mime: "text/plain",
            source: { type: "inline" },
            name: "secret.txt",
          },
        ],
      },
    ];
    const forward = await callerForward(ctxWith(messages), "ses_test", project);
    expect(forward.attachments).toHaveLength(1);
    expect(forward.userText).toBeUndefined();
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
