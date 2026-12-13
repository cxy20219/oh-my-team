import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  mode: "ok" as "ok" | "throw",
  small: Buffer.from("tiny-image"),
  resizeCalls: 0,
}));

vi.mock("sharp", () => {
  const encode = () => ({
    toBuffer: async () => {
      if (state.mode === "throw") throw new Error("sharp boom");
      return state.small;
    },
  });
  return {
    default: () => ({
      resize: () => {
        state.resizeCalls += 1;
        return { jpeg: encode, png: encode, webp: encode };
      },
    }),
  };
});

import {
  materializeWorkAttachments,
  maybeDownscaleImage,
} from "../src/works-attachments.js";

const roots: string[] = [];
const originalEdge = process.env.OH_MY_TEAM_IMAGE_MAX_EDGE;

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "oh-my-team-attach-image-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  if (originalEdge === undefined) delete process.env.OH_MY_TEAM_IMAGE_MAX_EDGE;
  else process.env.OH_MY_TEAM_IMAGE_MAX_EDGE = originalEdge;
  state.mode = "ok";
  state.small = Buffer.from("tiny-image");
  state.resizeCalls = 0;
  await Promise.all(
    roots.splice(0).map((value) =>
      rm(value, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }),
    ),
  );
});

describe("work attachment image downscale", () => {
  it("adopts a smaller sharp result for data URI images", async () => {
    const project = await root();
    const original = Buffer.from("x".repeat(200));
    const [attachment] = await materializeWorkAttachments(project, "w-img-1", [
      {
        name: "photo.png",
        uri: `data:image/png;base64,${original.toString("base64")}`,
      },
    ]);
    expect(state.resizeCalls).toBe(1);
    expect(await readFile(join(project, attachment!.path))).toEqual(state.small);
    expect(attachment!.sha256).toBe(
      (await import("node:crypto")).createHash("sha256").update(state.small).digest("hex"),
    );
  });

  it("adopts a smaller sharp result for file images and infers mime", async () => {
    const project = await root();
    const original = Buffer.from("y".repeat(200));
    await writeFile(join(project, "photo.webp"), original);
    const [attachment] = await materializeWorkAttachments(project, "w-img-2", [
      { path: "photo.webp" },
    ]);
    expect(state.resizeCalls).toBe(1);
    expect(await readFile(join(project, attachment!.path))).toEqual(state.small);
  });

  it("keeps the original when the env disables downscale", async () => {
    process.env.OH_MY_TEAM_IMAGE_MAX_EDGE = "0";
    const project = await root();
    const original = Buffer.from("z".repeat(200));
    const [attachment] = await materializeWorkAttachments(project, "w-img-3", [
      {
        name: "photo.jpg",
        uri: `data:image/jpeg;base64,${original.toString("base64")}`,
      },
    ]);
    expect(state.resizeCalls).toBe(0);
    expect(await readFile(join(project, attachment!.path))).toEqual(original);
  });

  it("returns the original bytes when sharp throws", async () => {
    state.mode = "throw";
    const project = await root();
    const original = Buffer.from("q".repeat(200));
    const result = await maybeDownscaleImage(original, "image/png", 1024, project);
    expect(result).toEqual(original);
    const [attachment] = await materializeWorkAttachments(project, "w-img-4", [
      {
        name: "photo.png",
        uri: `data:image/png;base64,${original.toString("base64")}`,
      },
    ]);
    expect(await readFile(join(project, attachment!.path))).toEqual(original);
  });

  it("keeps the original when the downscaled result is not smaller", async () => {
    state.small = Buffer.from("L".repeat(400));
    const project = await root();
    const original = Buffer.from("s".repeat(200));
    const result = await maybeDownscaleImage(original, "image/webp", 1024, project);
    expect(result).toEqual(original);
  });
});
