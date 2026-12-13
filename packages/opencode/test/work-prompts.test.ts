import { describe, expect, it } from "vitest";
import { CHIEF_SYSTEM } from "../src/chief-prompt.js";
import { defaultBasePrompt, defaultTeamRules } from "../src/prompts.js";

const REMOVED_TOOLS = [
  "team_send",
  "team_collect",
  "team_mark",
  "team_publish",
  "team_report",
];

describe("work-driven prompts", () => {
  it("moves the Chief from dispatch tools to the Work flow", () => {
    expect(CHIEF_SYSTEM).toContain("work_delegate");
    expect(CHIEF_SYSTEM).toContain("work_status");
    expect(CHIEF_SYSTEM).toContain("team_spawn");
    expect(CHIEF_SYSTEM).toContain("结束当前回合");
    expect(CHIEF_SYSTEM).toContain("多任务/多附件");
    expect(CHIEF_SYSTEM).toContain("禁止把“感谢/收到/确认/继续/待命/稍等”");
    for (const tool of REMOVED_TOOLS) expect(CHIEF_SYSTEM).not.toContain(tool);
  });

  it("tells workers to execute only the current Work and ask for missing context", () => {
    const base = defaultBasePrompt();
    expect(base).toContain("只执行当前 Work");
    expect(base).toContain("旧附件、旧任务或历史对话");
    expect(base).toContain("work_ask");
    expect(base).toContain("work_note");
    expect(base).toContain("最终回答会关闭当前 Work");
    for (const tool of REMOVED_TOOLS) expect(base).not.toContain(tool);
  });

  it("keeps the shared team rules on the current Work", () => {
    const rules = defaultTeamRules();
    expect(rules).toContain("当前 Work 信封是唯一任务来源");
    expect(rules).toContain("work_ask");
    for (const tool of REMOVED_TOOLS) expect(rules).not.toContain(tool);
  });
});
