import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROLE_TEMPLATES,
  getRoleTemplate,
  renderAgentMarkdown,
  renderRoleBody,
  renderRoleInstructions,
  roleAgentID,
} from "../src/index.js";

describe("team roles", () => {
  it("has unique default roles and templates", () => {
    const roles = DEFAULT_ROLE_TEMPLATES.map((template) => template.role);
    expect(new Set(roles).size).toBe(roles.length);
    for (const role of ["arch", "backend", "frontend", "test", "docs"]) {
      expect(getRoleTemplate(role)?.title).toBeTruthy();
    }
  });

  it("renders role instructions without duplicate collaboration rules", () => {
    const text = renderRoleInstructions("backend");
    expect(text).toContain("后端开发");
    expect(text).toContain("沉淀方向");
    expect(text).not.toContain("不创建子会话");
  });

  it("uses an explicit instruction override", () => {
    expect(renderRoleBody("backend", "custom role brief")).toBe("custom role brief");
    expect(renderRoleInstructions("backend", "custom role brief")).toContain(
      "custom role brief",
    );
  });

  it("builds stable, project-scoped agent ids", () => {
    const first = roleAgentID("/repo/a", "backend");
    const second = roleAgentID("/repo/a", "backend");
    const other = roleAgentID("/repo/b", "backend");
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first).toMatch(/^team-[0-9a-f]{6}-backend$/);
  });

  it("renders a project agent file without a body system prompt", () => {
    const markdown = renderAgentMarkdown({
      description: "[oh-my-team] 后端开发",
      mode: "primary",
      hidden: true,
      color: "#3b82f6",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "subagent", resource: "*", effect: "deny" },
      ],
    });
    expect(markdown).toContain('description: "[oh-my-team] 后端开发"');
    expect(markdown).toContain("mode: primary");
    expect(markdown).toContain("hidden: true");
    expect(markdown).toContain('color: "#3b82f6"');
    expect(markdown).toContain('  - action: "subagent"');
    expect(markdown.endsWith("---\n")).toBe(true);
  });

  it("writes a custom build system into the agent body", () => {
    const markdown = renderAgentMarkdown({
      description: "[oh-my-team] 后端开发",
      mode: "primary",
      hidden: true,
      permissions: [],
      system: "Custom build system.",
    });
    expect(markdown).toContain("Custom build system.");
    expect(markdown.trimEnd().endsWith("Custom build system.")).toBe(true);
  });
});
