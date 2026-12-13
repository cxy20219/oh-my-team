# oh-my-team

OpenCode 团队编排插件：项目级 Chief 负责规划、派生、验收、合并顶层角色会话。

状态：**1.0.1**。兼容 OpenCode Desktop / `@opencode/plugin` **2.5.1**。

[English](README.md) | 中文

## 特性

- **项目级 Chief** — `/team-init` 创建 `.oh-my-team/`、注册 Chief，并绑定角色会话；未初始化的项目不会出现 Chief。
- **角色 agent** — `arch`、`backend`、`frontend`、`test`、`docs`、`review` 及自定义角色；运行时生成 `team-<hash>-<role>`，不写 `.opencode/agents` 文件。
- **Work 驱动协作** — 一个具体任务一个 Work，绑定 goal、background、acceptance、boundaries 和附件；worker 忙时排队。
- **团队工具** — plan、spawn、work 派发/ask/answer/accept/cancel、status、verify、merge、cleanup、doctor，以及 permission/form 处理。
- **项目内 worktree** — `.oh-my-team/worktrees/<role>`；cleanup 后会话保留。
- **事件驱动状态** — 普通回合追加 state delta；会话压缩时重建一份完整 baseline。
- **自动返回** — Work 完成后结果自动返回 caller；阻塞时 ask back；重复 host 事件不会关闭新启动的 Work。
- **记忆与技能** — team/agent 记忆 snapshot + delta 注入，主题 recall，角色隔离的技能包，学习候选支持审计/撤销。
- **密钥安全** — 原生 OpenCode Secrets，值只写不读，删除仅用户手动；旧 vault 需显式启用。
- **缓存友好** — 普通回合只追加变化；完整 prompt 与快照在压缩时重建。
- **附件绑定** — Work 拥有自己的附件；只考虑当前用户消息，用 `attachments` / `attachmentNames` 逐任务绑定，worker 不会看到上一轮文件。

## 安装

从 release checkout：

```sh
git clone --branch v1.0.1 https://github.com/cxy20219/oh-my-team.git
cd oh-my-team
pnpm install
pnpm build
pnpm install:opencode
```

把打印出的条目加入 `~/.config/opencode/opencode.jsonc`：

```jsonc
{ "plugins": ["file:///Users/<you>/.config/opencode/oh-my-team-plugin"] }
```

然后重载：

```sh
opencode reload
```

npm 尚未纳入默认发布流程；请使用上面的 GitHub release checkout。

## 用法

1. 在项目根目录执行 `/team-init`，创建 `.oh-my-team/` 并把当前会话切到 Chief；不消耗模型回合。
2. 告诉 Chief 目标、验收标准、非目标；Chief 用 `team_plan` 校验并保存计划。
3. Chief 用 `team_spawn` 创建角色 agent、worktree、顶层会话；它不发送任务。
4. 每个具体任务用 `work_delegate`，写清 `goal`、`background`、`acceptance`、可选 `boundaries`，以及本任务自己的 `attachments` / `attachmentNames`；worker 忙时用 `when: "queue"`。
5. 用 `team_status` / `work_status` 跟踪；阻塞的 Work 用 `work_answer`，review 的 Work 用 `work_accept`；再按需 `team_verify`、`team_merge`、`team_cleanup`。

只管理当前项目；worker 都是顶层会话，不要创建嵌套团队会话。推送到远端永远不会隐式发生。

## 工具

### Work

| 工具 | 用途 |
|---|---|
| `work_delegate` | 为某个角色创建一个 Work，绑定 goal、background、acceptance、boundaries 和本任务附件 |
| `work_ask` | worker 向 caller 提出阻塞问题；Work 等待 |
| `work_answer` | caller 回答 waiting 的 Work 并恢复执行 |
| `work_accept` | caller/Chief 接受 review 的 Work 并关闭 |
| `work_cancel` | caller/Chief 取消 Work |
| `work_note` | Work 上的单向记录，不唤醒 |
| `work_status` | Work board，或单个 Work 的完整状态/结果 |

Work 生命周期说明：

- 终态 Work 归档到 `.oh-my-team/works-archive.jsonl`；`work_status` 会回退读取归档并标注 `archived (read-only)`。
- 完成/失败通知使用跨实例文件队列（`.oh-my-team/work-notices.json`）按 caller 缓冲 2.5s（`OH_MY_TEAM_WORK_NOTICE_MS`，0–30000；`0` 立即发送）；`work_ask` / `work_answer` 仍立即发送。
- 非 Chief 上下文不暴露管理工具（`work_delegate` / `work_accept` / `work_cancel` / `work_answer`，`team_plan` / `team_spawn` / `team_verify` / `team_merge` / `team_cleanup`）。
- 安装可选 `sharp` 依赖时，大图片附件会在物化前降采样。
- `team_verify` 只接受 `running` / `waiting_input` / `review` 状态的 Work；只写 note，不改 Work 状态。

### Team

| 工具 | 用途 |
|---|---|
| `team_plan` | 校验并保存目标、验收、工作流、agent 映射、边界 |
| `team_spawn` | 创建/复用 worktree、agent、会话；不发送任务文本 |
| `team_status` | session/live 行 + Work board |
| `team_verify` | 在角色 worktree 跑验收命令；可选 `workId` 绑定单个 Work（写 note，不改 Work 状态）。Work 内容按不可信数据处理 |
| `team_merge` | 合并角色分支，检查干净/提交/测试 |
| `team_cleanup` | 会话移回根目录并移除 worktree；会话保留 |
| `team_agents` | 列出角色模板与当前分配 |
| `team_doctor` | 检查 scope、状态、worktree、agent、会话 |
| `team_permission` / `team_form` | 处理 worker 的权限请求与表单 |

## 长任务与返回

- 预计超过约 2 分钟的命令放后台运行、写日志、用短调用轮询。
- 跑昂贵验证前先查 `team_status` / `work_status` 的已有结果；全套测试保持一个 owner。
- 前台 `sleep` 超过 10 秒会被拒绝；结束回合，让 Work 结果返回。
- Work 完成后结果自动返回 caller；阻塞的 worker 用 `work_ask`，等待 `work_answer`。

## 记忆与技能

每个角色有项目内目录：

```text
.oh-my-team/agents/<role>/
├── prompt.md
├── memory.md
├── skills.json
└── skills/<skill-id>/SKILL.md
```

容量：team memory 8000 字符，agent memory 1000，Chief memory 3000。
记忆在会话开始时注入 snapshot，之后只追加 delta；压缩时重建一份 snapshot。主题 recall 按用户消息注入，压缩时清理。

记忆工具：`memory.usage`、`memory.remember`、`memory.forget`、`memory.recall`、`memory.apply`、`memory.tidy`、`memory.undo`、`memory.skill_list`、`memory.skill_read`。

技能是角色隔离的，不注册为 OpenCode 原生技能；只注入当前角色的 catalog，正文和资源按需读取。一个技能由 `SKILL.md` frontmatter 加“何时使用 / 边界 / 执行流程 / 验证”组成。校验：

```sh
pnpm skills:validate --strict
```

## 密钥

默认使用 OpenCode 原生 Secrets。启用 `experimental.env_secrets` 后，通过 **Settings › Secrets**、`/secret NAME` 或 `request_secret` 写入；值只写不读，模型只看到名称和状态。团队 agent 先调 `secret_list` 查已有密钥，再决定是否请求；`request_secret` 固定使用本机 `global` scope。删除仅用户手动。

旧 vault 需显式启用（`OH_MY_TEAM_VAULT=1`），用于离线场景，把加密密钥存在项目内，不是默认方案。安装细节见 [docs/install.md](docs/install.md)。

## 学习与跨设备

worker 用 `learning.candidate` 提交技能草稿；Chief 用 `learning.candidates` 审核，`learning.promote` / `learning.reject` 处理（技能更新带审计，可撤销）。记忆候选用 `learning.apply_memory`。审查与提升都会写入 audit batch。

技能生命周期：相似度只作建议（归一标题相同，或按字段取 max 的 Jaccard ≥0.55）。promote 遇到相似技能时列出候选，不再硬拦截；判断是同一技能请用 `learning_merge_skills`，确认不同则带 `confirmSimilar:"<建议 id>"` 重试。`learning_merge_skills` 把源 SKILL.md 正文写入目标 `references/merged-<源>.md`，并迁移源技能 `references/`、`scripts/`、`assets/` 下所有一层资源，统一加 `merged-<源>-` 前缀（脚本保留可执行位）；在目标 SKILL.md 追加“Merged from”段落并逐行列出迁移路径，把源目录软归档到 `archive/skills/`，从 `skills.json` 移除，并把迁移文件清单写入 `curator.jsonl`。每周 curator 仍自动归档 stale、failing、harmful；重复技能（≥0.7）只写 `suggest-merge` 建议，不移动文件，由 Chief 判断后合并。归档内容保留在磁盘，可恢复。

便携的项目意图（plan、team memory、角色 memory/skills/learning）与设备本地运行时（state、snapshot、queue、worktree）分开。会话本身不跨设备；新设备首次 Chief 对话时，插件会在项目根重建缺失的角色会话。详见 [docs/cross-device.md](docs/cross-device.md)。

## 项目状态

```text
<project>/.oh-my-team/
├── plan.json
├── state.json
├── SESSION_STATE.md
└── worktrees/<role>
```

`.oh-my-team/` 被 git 忽略；worktree 会加入 `.git/info/exclude`。`SESSION_STATE.md` 始终是完整表；会话 instruction 收到的是紧凑视图或 delta。

## 开发

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm lint
pnpm audit:docs
pnpm validate:resources
pnpm verify:plugin
pnpm prompts:check
pnpm skills:validate --strict
```

运行时 prompt 生成在 `.oh-my-team/agents/`，由 `.prompt-sync.json` 跟踪。修改默认提示词后运行 `pnpm prompts:sync`；`pnpm prompts:check` 校验漂移。自定义 prompt 会保留。

包：`@oh-my-team/core`（plan/state/role/worktree 原语）与 `@oh-my-team/opencode`（插件适配层）。

## 文档

- [架构](docs/architecture.md)
- [角色 agent](docs/agents.md)
- [在 OpenCode 中安装](docs/install.md)
- [跨设备使用](docs/cross-device.md)
- [最终方案](docs/plans/final-plan-v2.md)
- [Work 协作 v1](docs/plans/work-collaboration-v1.md)
- [清理清单](docs/audits/p0-inventory.md)
- [完整索引](docs/INDEX.md)

## 许可

Apache License 2.0。见 [LICENSE](LICENSE)。
