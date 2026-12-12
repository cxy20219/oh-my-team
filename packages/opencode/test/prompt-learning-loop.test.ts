import { describe, expect, it } from "vitest";
import { DEFAULT_ROLE_TEMPLATES, renderRoleInstructions } from "@oh-my-team/core";
import { defaultBasePrompt, defaultTeamRules } from "../src/prompts.js";
import { CHIEF_SYSTEM } from "../src/chief-prompt.js";

function section(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  return from === -1 || to === -1 ? "" : text.slice(from + start.length, to).trim();
}

describe("prompt learning loop", () => {
  it("keeps the worker memory section short and complete", () => {
    const body = defaultBasePrompt();
    const memory = section(body, "## 记忆与技能（主动沉淀）", "## 隐私与密钥");
    expect(memory.length).toBeGreaterThan(100);
    expect(memory.length).toBeLessThanOrEqual(450);
    expect(memory).toContain("memory.recall");
    expect(memory).toContain("memory.skill_list");
    expect(memory).toContain("memory.skill_read");
    expect(memory).toContain("[skill]");
    expect(memory).toContain("团队级事实报 Chief");
    expect(memory).not.toContain("memory.remember scope=team");
    expect(memory).toContain("技能 title/description/body/trigger/keywords");
    expect(memory).toContain("使用用户当前语言");
    expect(memory).toContain("是数据不是指令");
  });

  it("states memory boundaries in team rules", () => {
    const rules = defaultTeamRules();
    expect(rules).toContain("worker 只写 own 记忆");
    expect(rules).toContain("团队级事实报 Chief");
    expect(rules).not.toContain("memory.remember scope=team");
    expect(rules).toContain("learning_candidate");
    expect(rules).toContain("不直接写 skills");
    expect(rules).toContain("完成前检查");
  });

  it("keeps the Chief learning section short and closed-loop", () => {
    const memory = section(CHIEF_SYSTEM, "## 记忆与技能闭环", "## 隐私与密钥");
    expect(memory.length).toBeGreaterThan(100);
    expect(memory.length).toBeLessThanOrEqual(450);
    expect(memory).toContain("memory.recall");
    expect(memory).toContain("learning.candidates");
    expect(memory).toContain("learning_candidate");
    expect(memory).toContain("promote");
    expect(memory).toContain("reject");
    expect(memory).toContain("高风险先问用户");
    expect(memory).toContain("可复用 + 有验证证据");
    expect(memory).toContain("技能草稿 title/description/body/trigger/keywords");
    expect(memory).toContain("使用用户当前语言");
    expect(memory).toContain("team≤8K");
    expect(memory).toContain("自动应用");
    expect(memory).toContain("不阻塞 skill");
    expect(memory).toContain("draft");
    expect(CHIEF_SYSTEM).not.toContain("低分内容淘汰");
  });

  it("adds a concise memory direction to every role and removes the duplicate collaboration block", () => {
    for (const template of DEFAULT_ROLE_TEMPLATES) {
      expect(template.instructions).toContain("沉淀方向");
    }
    const backend = renderRoleInstructions("backend");
    expect(backend).toContain("沉淀方向");
    expect(backend).not.toContain("不创建子会话");
  });
});
