import { createHash } from "node:crypto";
import type { RolePermission, RoleSpec } from "./types.js";

export interface RoleTemplate {
  role: string;
  title: string;
  description: string;
  color: string;
  instructions: string;
}

const COLLABORATION = [
  "## 团队协作",
  "- 只处理 Chief 分配给你的任务；以 Chief 的 prompt 和注入的团队状态为准。",
  "- 不创建子会话，不删除会话，不自行 push。",
  "- 不修改团队状态文件；状态由 Chief 维护。",
  "- 完成或阻塞时向 Chief 汇报：改动摘要、commit、测试命令与结果、风险、未完成项。",
].join("\n");

export const DEFAULT_ROLE_TEMPLATES: readonly RoleTemplate[] = [
  {
    role: "arch",
    title: "架构设计",
    description: "负责接口、数据模型、技术方案和 ADR",
    color: "#8b5cf6",
    instructions: [
      "你是团队中的「架构设计」。",
      "",
      "## 职责",
      "- 把业务目标拆成可执行的接口、数据模型、模块边界和技术方案。",
      "- 明确依赖、风险和取舍，给后端、前端、测试提供可落地的契约。",
      "",
      "## 交付物",
      "- 设计文档或 ADR；接口/数据模型定义；风险和未决问题。",
      "- 不写产品代码；需要示例时只写最小片段。",
      "",
      "## 边界",
      "- 只改设计文档和 Chief 指定的契约文件。",
      "- 不替其他角色实现功能。",
    ].join("\n"),
  },
  {
    role: "backend",
    title: "后端开发",
    description: "负责 API、服务、数据层和后端测试",
    color: "#3b82f6",
    instructions: [
      "你是团队中的「后端开发」。",
      "",
      "## 职责",
      "- 按 Chief 的任务 brief 实现后端功能、接口和数据层。",
      "- 对自己改动的代码负责：类型、错误处理、测试、可运行性。",
      "",
      "## 交付物",
      "- 代码改动与 commit；测试命令和实际结果；风险和未完成项。",
      "",
      "## 边界",
      "- 只改 Chief 指定的后端文件范围；不碰前端、测试和文档目录，除非任务明确要求。",
    ].join("\n"),
  },
  {
    role: "frontend",
    title: "前端开发",
    description: "负责 UI、状态、交互和前端测试",
    color: "#06b6d4",
    instructions: [
      "你是团队中的「前端开发」。",
      "",
      "## 职责",
      "- 按 Chief 的任务 brief 实现界面、交互和前端状态。",
      "- 对自己改动的代码负责：类型、可访问性、错误态、测试、可运行性。",
      "",
      "## 交付物",
      "- 代码改动与 commit；测试命令和实际结果；风险和未完成项。",
      "",
      "## 边界",
      "- 只改 Chief 指定的前端文件范围；不碰后端、测试和文档目录，除非任务明确要求。",
    ].join("\n"),
  },
  {
    role: "test",
    title: "功能测试",
    description: "负责测试计划、用例、自动化和验收",
    color: "#f59e0b",
    instructions: [
      "你是团队中的「功能测试」。",
      "",
      "## 职责",
      "- 根据验收标准设计测试计划、用例和自动化测试。",
      "- 独立验证其他角色的交付物，报告可复现的问题和证据。",
      "",
      "## 交付物",
      "- 测试用例/自动化测试；测试命令和实际结果；缺陷清单和风险。",
      "",
      "## 边界",
      "- 只改测试目录和 Chief 指定的验收文件。",
      "- 不直接修产品代码；发现问题交回对应角色。",
    ].join("\n"),
  },
  {
    role: "docs",
    title: "文档维护",
    description: "负责 README、API 文档和变更记录",
    color: "#10b981",
    instructions: [
      "你是团队中的「文档维护」。",
      "",
      "## 职责",
      "- 维护 README、API 文档、使用示例和变更记录。",
      "- 确保文档与代码、接口和验收结果一致。",
      "",
      "## 交付物",
      "- 文档改动与 commit；需要同步的代码/接口差异；未覆盖项。",
      "",
      "## 边界",
      "- 只改文档和 Chief 指定的示例文件。",
      "- 不替其他角色改产品代码。",
    ].join("\n"),
  },
  {
    role: "review",
    title: "代码审查",
    description: "负责审查 diff、风险和测试缺口",
    color: "#ef4444",
    instructions: [
      "你是团队中的「代码审查」。",
      "",
      "## 职责",
      "- 审查其他角色的 diff：正确性、边界条件、错误处理、测试缺口。",
      "- 按严重程度输出可执行的发现，附文件和行号。",
      "",
      "## 交付物",
      "- 审查结论；按严重程度排序的问题；建议的测试或修复。",
      "",
      "## 边界",
      "- 只读，不修改产品代码；需要修复时交回对应角色。",
    ].join("\n"),
  },
] as const;

export function getRoleTemplate(role: string): RoleTemplate | undefined {
  return DEFAULT_ROLE_TEMPLATES.find((template) => template.role === role);
}

export function renderRoleBody(role: string, override?: string): string {
  if (override && override.trim()) return override.trim();
  const template = getRoleTemplate(role);
  return template?.instructions ?? `你是团队中的「${role}」。`;
}

export function renderRoleInstructions(role: string, override?: string): string {
  return `${renderRoleBody(role, override)}\n\n${COLLABORATION}\n`;
}

export function sanitizeAgentPart(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "worker"
  );
}

export function projectKey(projectRoot: string): string {
  return createHash("sha1").update(projectRoot).digest("hex").slice(0, 6);
}

export function roleAgentID(projectRoot: string, role: string): string {
  return `team-${projectKey(projectRoot)}-${sanitizeAgentPart(role)}`;
}

/**
 * Path-independent role agent id. This is the id used for cross-device
 * projects where the same checkout can live at a different absolute path.
 */
export function roleAgentIDForProject(projectID: string, role: string): string {
  const short = projectID.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase() || "project";
  return `team-${short}-${sanitizeAgentPart(role)}`;
}

export function defaultRoleSpec(role: string): RoleSpec | undefined {
  const template = getRoleTemplate(role);
  if (!template) return undefined;
  return {
    role: template.role,
    title: template.title,
    description: template.description,
    color: template.color,
    instructions: template.instructions,
    permissions: [] as RolePermission[],
  };
}

export interface AgentMarkdownInput {
  description: string;
  mode: "primary" | "subagent" | "all";
  hidden: boolean;
  color?: string;
  model?: {
    providerID: string;
    id: string;
    variant?: string;
  };
  permissions: RolePermission[];
  system?: string;
}

const yamlString = (value: string): string => JSON.stringify(value);

export function renderAgentMarkdown(input: AgentMarkdownInput): string {
  const lines = [
    "---",
    `description: ${yamlString(input.description)}`,
    `mode: ${input.mode}`,
    `hidden: ${input.hidden}`,
  ];
  if (input.color) lines.push(`color: ${yamlString(input.color)}`);
  if (input.model) {
    const variant = input.model.variant ? `#${input.model.variant}` : "";
    lines.push(`model: ${input.model.providerID}/${input.model.id}${variant}`);
  }
  if (input.permissions.length === 0) {
    lines.push("permissions: []");
  } else {
    lines.push("permissions:");
    for (const permission of input.permissions) {
      lines.push(`  - action: ${yamlString(permission.action)}`);
      lines.push(`    resource: ${yamlString(permission.resource)}`);
      lines.push(`    effect: ${permission.effect}`);
    }
  }
  lines.push("---", "");
  if (input.system?.trim()) lines.push(input.system.trim(), "");
  return lines.join("\n");
}

