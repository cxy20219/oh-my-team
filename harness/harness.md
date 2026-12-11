# oh-my-team 项目总览

OpenCode 团队编排插件：注册 `chief`、项目级角色 Agent、`team_*` 工具、项目内 worktree、事件驱动会话状态和团队记忆。

## 结构

- pnpm workspace：`packages/core`（状态、记忆、角色模板）、`packages/opencode`（插件运行时、工具、hooks）、`docs/`、`scripts/`。
- 常用命令：`pnpm typecheck`、`pnpm test`（vitest）、`pnpm build`、`pnpm install:opencode`。
- 安装产物是自包含副本；全局 `plugins` 指向副本目录，不指向仓库。

## 硬约束

- `.oh-my-team/` 是运行时目录，git-ignored；跨设备只手动同步 `project.json`、`plan.json`、团队/Agent 记忆和 skills。
- 角色 Agent 默认 `hidden: false`；跨设备 bootstrap 先 `ensureRoleAgent`，再创建/复用会话。
- Chief 只在已初始化项目（存在 `.oh-my-team/project.json`）注册；未初始化项目通过 `/team-init` 创建 `.oh-my-team` 和项目级 `chief` Agent，不再注册全局 Chief。
- 插件 `setup` 的每项注册使用 best-effort，单个注册失败只记日志，不能让整个 location 的请求返回 503。
- worktree cleanup 保留空占位目录；否则旧 session 的路径会让 `opencode reload` 失败。
- 新建角色会话继承触发 bootstrap 的 Chief 会话 model，避免会话无模型导致请求失败。
- 已存在的 managed Agent 文件在后续激活中保持不变；只有缺失时才创建。删除文件可让插件按当前 build 权限重建。这样避免 watcher 抖动和 404 弹窗。
- 每个角色的提示词在 `.oh-my-team/agents/<role>/prompt.md`，与 memory/skills 同目录；`.opencode/agents/*.md` 保持空 body，默认 build/general harness 提示词仍然生效。
- 诊断日志写入 `.oh-my-team/logs/oh-my-team.log`，1 MiB 轮转，保留 3 份备份；不要同步到其它设备。

## 入口

- 安装与验证：`harness/flow/install-plugin-and-verify.md`
- 请求失败弹窗排查：`harness/exp/plugin-activation-request-failures.md`
- OpenCode build/general 原始提示词：`harness/res/opencode-build-general-prompts.md`
- 安装脚本：`scripts/install-opencode.mjs`
