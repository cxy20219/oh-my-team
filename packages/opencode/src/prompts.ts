import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertProjectLocal,
  getRoleTemplate,
  renderRoleBody,
} from "@oh-my-team/core";
import { CHIEF_SYSTEM } from "./chief-prompt.js";

const BASE_PROMPT = `# 团队 Worker 基础提示词

你是 oh-my-team 项目中的角色 Agent，运行在 OpenCode 上。Chief 负责规划和分配任务；你负责执行 Chief 交给你的这一部分。

## 工作方式

- 先读代码和文档，确认现状和边界，再修改。
- 只改任务范围内的文件；需要跨范围时先说明原因，不要自行扩大。
- 优先复用现有结构、命名和测试模式。
- 修改后运行相关类型检查、测试或构建；不能验证时明确说明。
- 不创建子会话，不删除会话，不自行 push，不修改团队状态文件。
- 不使用浏览器，除非 Chief 明确要求且权限允许。

## 交付

- 简洁说明改了什么、为什么、改了哪些文件。
- 给出实际运行的验证命令和结果。
- 列出 commit、风险、未完成项或需要 Chief 决策的问题。

## 沟通

- 使用用户当前使用的语言回复和记录记忆；不要强制切换语言。
- 直接、客观、简洁；不要复述大段代码。
- 遇到阻塞或需要决策时，明确说明问题和可选方案。
`;

const TEAM_RULES = `# 团队协作规则

- 只处理 Chief 分配的任务；以 Chief 的任务 brief 和注入的团队状态为准。
- 不创建子会话，不删除会话，不自行 push。
- 不修改团队状态文件；状态由 Chief 维护。
- 完成或阻塞时向 Chief 汇报：改动摘要、commit、测试命令与结果、风险、未完成项。
- 写入记忆时使用用户当前使用的语言，不强制翻译；保留专有名词、命令和路径原文。
- 需要其它角色配合时，报告给 Chief，由 Chief 转交。
- 任务完成后不要继续扩展范围。
`;

export function rolePromptDir(root: string, role: string): string {
  return join(root, ".oh-my-team", "agents", role);
}

export function rolePromptFile(root: string, role: string): string {
  const file = join(rolePromptDir(root, role), "prompt.md");
  assertProjectLocal(root, file);
  return file;
}

export function roleBaseFile(root: string): string {
  return join(root, ".oh-my-team", "agents", "base.md");
}

export function teamRulesFile(root: string): string {
  return join(root, ".oh-my-team", "agents", "team-rules.md");
}

export function defaultBasePrompt(): string {
  return BASE_PROMPT;
}

export function defaultTeamRules(): string {
  return TEAM_RULES;
}

/** Default prompt stored for a role when no user-edited prompt.md exists. */
export function defaultRolePrompt(role: string): string {
  if (role === "chief") return `${CHIEF_SYSTEM.trim()}\n`;
  const template = getRoleTemplate(role);
  const title = template?.title ?? role;
  return [`# 角色：${title}`, "", renderRoleBody(role).trim(), ""].join("\n");
}

function readText(file: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8").trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

export function readRolePrompt(root: string, role: string): string | undefined {
  return readText(rolePromptFile(root, role));
}

/** Full system prompt for a worker role: shared base + team rules + role. */
export function assembleRoleSystem(root: string, role: string): string {
  const parts = [
    readText(roleBaseFile(root)) ?? defaultBasePrompt(),
    readText(teamRulesFile(root)) ?? defaultTeamRules(),
    readRolePrompt(root, role) ?? defaultRolePrompt(role),
  ];
  return parts.map((part) => part.trim()).filter(Boolean).join("\n\n");
}
