import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRoleTemplate, renderRoleInstructions } from "@oh-my-team/core";
import { CHIEF_SYSTEM } from "./chief-prompt.js";

export function rolePromptDir(root: string, role: string): string {
  return join(root, ".oh-my-team", "agents", role);
}

export function rolePromptFile(root: string, role: string): string {
  return join(rolePromptDir(root, role), "prompt.md");
}

/** Default prompt stored for a role when no user-edited prompt.md exists. */
export function defaultRolePrompt(role: string): string {
  if (role === "chief") return `${CHIEF_SYSTEM.trim()}\n`;
  const title = getRoleTemplate(role)?.title ?? role;
  const body = renderRoleInstructions(role).trim();
  return [
    `# 角色提示词：${title}`,
    "",
    "你运行在 OpenCode 的 build harness 上，默认系统提示词继续生效。",
    "以下内容只补充角色职责和团队协作规则，不替代默认工具规则和权限。",
    "",
    body,
    "",
  ].join("\n");
}

export function readRolePrompt(root: string, role: string): string | undefined {
  try {
    const text = readFileSync(rolePromptFile(root, role), "utf8").trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}
