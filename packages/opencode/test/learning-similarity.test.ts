import { describe, expect, it } from "vitest";
import {
  SIMILARITY_THRESHOLD,
  skillSimilarity,
  type SimilarSkill,
} from "../src/learning-merge.js";

const liveLeft: SimilarSkill = {
  id: "skill-955afd59",
  title: "安全附件物化与可选图片降采样",
  description:
    "Work 附件先检查文件大小、数量与密钥文件，再可选使用 sharp 对图片降采样；失败时保留原图。",
  keywords: ["attachment", "work", "sharp", "image", "downscale", "secret"],
};

const liveRight: SimilarSkill = {
  id: "skill-dae2383f",
  title: "附件物化安全与降采样",
  description:
    "Work 附件先检查文件大小、数量与密钥文件，并可选用 sharp 做图片降采样，失败时保留原图。",
  keywords: ["附件", "物化", "降采样", "图片", "安全"],
};

const differentPairs: Array<[SimilarSkill, SimilarSkill]> = [
  [
    {
      id: "json",
      title: "本地 JSON 存储加固",
      description: "使用临时文件、原子 rename 与恢复检查保护本地 JSON 状态。",
      keywords: ["json", "state", "atomic"],
    },
    {
      id: "chief-only",
      title: "Chief-only 团队记忆权限",
      description: "限制团队记忆写入只能由 Chief 执行，并检查角色边界。",
      keywords: ["memory", "chief", "permission"],
    },
  ],
  [
    {
      id: "role-parallel",
      title: "角色并行证据收集与 TTL 缓存",
      description: "并行执行每个角色的 git evidence，并使用短 TTL 缓存结果。",
      keywords: ["parallel", "git", "cache"],
    },
    {
      id: "plugin-performance",
      title: "插件性能审计与瓶颈定位",
      description: "分析插件热路径、工具输出与资源回收的瓶颈。",
      keywords: ["performance", "audit", "bottleneck"],
    },
  ],
  [
    {
      id: "project-scoped",
      title: "项目级 agent ID 与迁移兼容",
      description: "为每个项目派生稳定 agent ID，并保留旧会话别名。",
      keywords: ["agent", "id", "migration"],
    },
    {
      id: "cross-device",
      title: "跨设备角色会话初始化",
      description: "在新设备按 project.json 重建角色会话并注入记忆。",
      keywords: ["device", "session", "bootstrap"],
    },
  ],
];

describe("skill similarity scoring", () => {
  it("detects the live near-duplicate above the threshold despite keywords", () => {
    const result = skillSimilarity(liveLeft, liveRight);
    expect(SIMILARITY_THRESHOLD).toBe(0.55);
    expect(result.score).toBeGreaterThanOrEqual(0.7);
    expect(result.similar).toBe(true);
  });

  it("does not let extra keywords dilute the strongest field score", () => {
    const withoutKeywords = skillSimilarity(
      { ...liveLeft, keywords: undefined },
      { ...liveRight, keywords: undefined },
    );
    const withKeywords = skillSimilarity(liveLeft, liveRight);
    expect(withKeywords.score).toBeCloseTo(withoutKeywords.score, 10);
    expect(withKeywords.similar).toBe(true);
  });

  it("keeps real different skill pairs below 0.5", () => {
    for (const [left, right] of differentPairs) {
      const result = skillSimilarity(left, right);
      expect(result.score).toBeLessThan(0.5);
      expect(result.similar).toBe(false);
    }
  });

  it("treats identical descriptions as similar even when titles differ", () => {
    const description = "Deploy the service with health checks and rollback support.";
    const result = skillSimilarity(
      { id: "a", title: "Deploy service", description },
      { id: "b", title: "Service rollout", description },
    );
    expect(result.score).toBe(1);
    expect(result.similar).toBe(true);
  });

  it("scores normalized equal titles as 1", () => {
    const result = skillSimilarity(
      { id: "a", title: "JSON State Hardening!" },
      { id: "b", title: "json state hardening" },
    );
    expect(result.score).toBe(1);
    expect(result.similar).toBe(true);
  });
});
