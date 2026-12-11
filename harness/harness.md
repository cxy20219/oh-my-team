# oh-my-team 项目总览

OpenCode 团队编排插件：注册 `chief`、项目级角色 Agent、`team_*` 工具、项目内 worktree、事件驱动会话状态和团队记忆。

## 结构

- pnpm workspace：`packages/core`（状态、记忆、角色模板）、`packages/opencode`（插件运行时、工具、hooks）、`docs/`、`scripts/`。
- 常用命令：`pnpm typecheck`、`pnpm test`（vitest）、`pnpm build`、`pnpm install:opencode`。
- 安装产物是自包含副本；全局 `plugins` 指向副本目录，不指向仓库。

## 硬约束

- `.oh-my-team/` 是运行时目录，git-ignored；跨设备只手动同步 `project.json`、`plan.json`、团队/Agent 记忆和 skills。
- 角色 Agent 默认 `hidden: false`；跨设备 bootstrap 先 `ensureRoleAgent`，再创建/复用会话。
- Chief 只在已初始化项目（存在 `.oh-my-team/project.json`）注册；未初始化项目通过 `/team-init` 创建 `.oh-my-team`、项目级 `chief` Agent，并把当前会话切到 Chief。命令不触发模型续跑，初始化应低于 1 秒。
- 插件 `setup` 的每项注册使用 best-effort，单个注册失败只记日志，不能让整个 location 的请求返回 503。
- worktree cleanup 保留空占位目录；否则旧 session 的路径会让 `opencode reload` 失败。
- 新建角色会话继承触发 bootstrap 的 Chief 会话 model，避免会话无模型导致请求失败。
- 不生成 `.opencode/agents/*.md`；Chief 和角色 Agent 全部由 `ctx.agent.transform` 运行时注册。插件未加载时这些 Agent 不存在。
- Worker 使用完整自定义 system prompt：`.oh-my-team/agents/base.md` + `team-rules.md` + `<role>/prompt.md`，不继承 build 提示词。
- Chief 使用 `.oh-my-team/agents/chief/prompt.md` 作为完整 system prompt；权限使用插件默认集合，不复制 build 权限。
- 诊断日志写入 `.oh-my-team/logs/oh-my-team.log`，1 MiB 轮转，保留 3 份备份；不要同步到其它设备。
- 记忆条目使用用户当前语言；维护/tidy 不翻译、不强制语言。Chief 的 idle review 同时维护 Chief 记忆和团队记忆。

## 入口

- 安装与验证：`harness/flow/install-plugin-and-verify.md`
- 请求失败弹窗排查：`harness/exp/plugin-activation-request-failures.md`
- team_* 信任边界与已知风险：`harness/exp/team-tool-trust-boundaries.md`
- 自改进 P1 已实现边界：`harness/exp/self-improve-p1.md`
- 自改进方案与设计：`docs/plans/self-improve-v1.md`、`docs/plans/self-improve-p1-design.md`
- 增量审查（2026-12）：`harness/res/audit-incremental-2026-12.md`
- 稳定性审查（2026-12）：`harness/res/audit-stability-2026-12.md`
- 安全与性能审查（2026-12）：`harness/res/audit-security-performance-2026-12.md`
- OpenCode build/general 原始提示词：`harness/res/opencode-build-general-prompts.md`
- 安装脚本：`scripts/install-opencode.mjs`
