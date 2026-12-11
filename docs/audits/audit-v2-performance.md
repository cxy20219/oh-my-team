# v2 性能与资源评估（2026-12-11）

- 审计基线：master `591f486`（worktree 分支 `team/audit-v2-performance`，基于同一提交）
- 范围：`packages/opencode/src/**`、`packages/core/src/**`、`scripts/**`；只读审计，未修改源码/测试
- 方法：编译后的 `packages/*/dist` + mock `Ctx` + 临时 git 项目；每项先 warm-up，再采样取中位数；所有临时目录在 macOS `$TMPDIR`，结束后删除，不触碰真实项目 `.oh-my-team`
- 基线验证：`pnpm typecheck` exit 0；`pnpm test` 73 files / 282 tests 全部通过（4.72s）

## 结论摘要

1. **稳态热路径很轻**：worker context hook `0.63ms`、Chief `0.91ms`；事件处理（idle）`0.63ms`。单次请求的插件侧 CPU/IO 不是瓶颈。
2. **最慢的是团队工具里的 git 子进程**：`team_collect` 6 roles `131.3ms`、`team_report` 6 roles `95–123ms`（两次运行，受共享负载影响）；两者分别串行执行 18/12 个 `git` 进程，占总耗时 >95%。
3. **每次 worker 成功完成会写 20 条技能 usage**：`handleEvent(succeeded)` `2.27ms`，其中 `recordSkillOutcome` 约 `1.57ms`；且 usage 日志无轮转，10k 事件时 `readUsage` `2.76ms`、curator `3.86ms`。
4. **一次性路径可控**：冷初始化 `70ms`、`/team-init` 新项目 `70ms`（已配置 roles 时 `11ms`）、首次请求 `11.8ms`；安装脚本 `72ms`；worktree 创建+删除 `47ms`。
5. 三项优先优化：**并行/缓存 git evidence**、**收敛技能 outcome 写入并限制 usage 日志增长**、**减少 session RPC 放量（state 广播 + Chief 请求校验）**。

## 环境与口径

| 项 | 值 |
|---|---|
| 机器 | Apple M5，10 核，16 GB |
| 系统 | macOS 27.2.1（Darwin 27.2.0） |
| 文件系统 | APFS |
| Node / pnpm / git | `v26.0.0` / `11.5.0` / `2.54.0 (Apple Git-157)` |
| 构建产物 | `pnpm build`（tsc）生成的 `packages/opencode/dist`、`packages/core/dist` |
| 项目 fixture | 临时 git 仓库，master，0–25 个提交；6 个角色 + chief；40 条 team memory；12 条 agent memory；20 个 skills |
| 团队工具 fixture | 6 个角色均绑定同一临时仓库目录（无 worktree）；其中 report 变体有 120 个文件改动，diffstat 触发 100 行/8KB 上限 |
| 会话 fixture | 1000 条消息（collect 冷缓存）/ 2000 条（context hook）/ 20 会话 × 200 条（learning batch） |
| usage fixture | 100 事件/角色；另造 10k 事件单文件 |
| 统计 | 每项 warm-up 3–20 次后采样；中位数 + p95；`n` 见表 |

**重要口径**：mock `Ctx` 的 `session.get/context/create/prompt`、`instructions.entry.put`、`agent.transform` 均为内存实现，没有真实 OpenCode server/DB/HTTP/模型调用。因此表中数字是**插件侧开销**，不是端到端请求延迟；依赖 host RPC 的 fan-out 成本只能做代码级估算（见 H7），已单独标注。

## 基准数据

### 启动、初始化与 workspace

| 路径 | n | median | p95 |
|---|---:|---:|---:|
| `plugin.setup`（已初始化项目，幂等） | 20 | 2.538ms | 4.311ms |
| `initializeProject` 冷启动 | 5 | 69.554ms | 71.108ms |
| `runTeamInit` 冷启动（新项目，空 roles） | 5 | 70.339ms | 75.313ms |
| `runTeamInit`（roles 已配置，创建 6 个会话） | 5 | 10.966ms | 11.627ms |
| `ensureProjectWorkspace` 全量（每次失效） | 20 | 6.717ms | 6.913ms |
| `ensureProjectWorkspace` 命中缓存 | 200 | 0.023ms | 0.027ms |
| `ensureProjectInfo` 命中缓存 | 100 | 0.140ms | 0.155ms |
| `ensureRoleSessions` 创建 6 个会话（空 state） | 10 | 2.550ms | 3.553ms |

### context hook 与 memory 注入

| 路径 | n | median | p95 |
|---|---:|---:|---:|
| context hook Chief（热） | 100 | 0.907ms | 0.968ms |
| context hook worker（热） | 100 | 0.629ms | 0.684ms |
| context hook Chief（workspace + role 缓存全失效） | 20 | 11.839ms | 14.516ms |
| `ensureRoleSessions` 命中缓存 | 100 | 0.359ms | 0.395ms |
| `ensureRoleSessions` 冷缓存 | 20 | 2.203ms | 2.530ms |
| `injectMemory` 首次 snapshot（新会话） | 50 | 0.922ms | 1.087ms |
| `injectMemory` delta 无变化 | 100 | 0.534ms | 0.586ms |
| `mutateMemory` team add（40 条） | 50 | 1.361ms | 1.628ms |
| `injectMemory` delta + team 变更（不含 mutate） | 20 | 0.975ms | 1.192ms |
| `injectMemory` delta 无变化（磁盘 200 snapshots） | 50 | 0.634ms | 0.675ms |
| `injectMemory` 变更 + 200 snapshots（写 snapshot） | 20 | 1.061ms | 1.329ms |
| `writeSnapshot`（50 snapshots，prune 提前返回） | 20 | 0.330ms | 0.424ms |
| `writeSnapshot`（200 snapshots，触发 prune） | 20 | 0.922ms | 1.106ms |
| `readEntries` team（40 条） | 200 | 0.161ms | 0.183ms |
| `renderMemory` team（40 条） | 500 | 0.034ms | 0.049ms |
| `listSkills`（20 个） | 200 | 0.087ms | 0.095ms |
| `readSnapshot` 命中 | 200 | 0.108ms | 0.122ms |
| `recoverPending` 无 pending | 200 | 0.032ms | 0.038ms |
| context hook + 2000 条历史消息 | 20 | 0.740ms | 1.073ms |
| hook 在一次 state 写入之后（mtime 失效） | 20 | 1.084ms | 1.385ms |

### state / event / instructions

| 路径 | n | median | p95 |
|---|---:|---:|---:|
| `readTeamState`（41 sessions） | 200 | 0.062ms | 0.084ms |
| `renderSessionState`（41 sessions） | 500 | 0.017ms | 0.023ms |
| `updateTeamState`（7 sessions） | 100 | 0.292ms | 0.353ms |
| `publishSessionState`（7 sessions） | 100 | 0.297ms | 0.352ms |
| `saveAndPublish` 7 sessions（7 次 put，mock） | 50 | 0.563ms | 0.670ms |
| `saveAndPublish` 41 sessions（41 次 put，mock） | 20 | 0.554ms | 0.718ms |
| `watchEvents → handleEvent`（succeeded，20 skills） | 20 | 2.270ms | 7.091ms |
| `watchEvents → handleEvent`（idle，无 outcome） | 20 | 0.625ms | 0.809ms |

### 团队工具

| 路径 | n | median | p95 |
|---|---:|---:|---:|
| `team_status`（7 sessions） | 50 | 0.070ms | 0.085ms |
| `team_status`（41 sessions） | 20 | 0.142ms | 0.416ms |
| `team_collect`（缓存，6 roles，18 个 git） | 20 | 131.337ms | 202.751ms |
| `team_collect`（50k assistant text，1 role，3 个 git） | 30 | 22.987ms | 26.183ms |
| `team_collect` 冷缓存（1000 条消息，1 role，3 个 git） | 5 | 23.441ms | 25.719ms |
| `team_report`（6 roles，12 个 git） | 10 | 122.853ms | 173.371ms |
| `team_wait`（6 roles 已完成） | 20 | 0.091ms | 0.730ms |
| `git countCommits`（单 range） | 100 | 7.199ms | 8.890ms |
| `git recentCommits`（单 range） | 100 | 6.728ms | 7.660ms |
| `git diffstat`（120 文件改动，截断 100 行） | 50 | 10.964ms | 13.109ms |

> `team_collect`/`team_report` 受共享机器负载影响，两次完整运行的 median 分别为 131.4/94.5ms 与 131.3/122.9ms；单个 git 命令 6–11ms 的波动是主因。结论（git 子进程占主导）不受影响。

### learning / usage / curator

| 路径 | n | median | p95 |
|---|---:|---:|---:|
| `collectLearningBatch`（20 会话 × 200 消息） | 10 | 5.474ms | 6.025ms |
| `buildLearningPrompt`（12 memory + 20 skills） | 500 | 0.002ms | 0.002ms |
| `curateLearning`（6 roles × 20 skills，100 事件/角色） | 5 | 0.993ms | 1.064ms |
| `readUsage`（100 事件） | 200 | 0.072ms | 0.086ms |
| `appendUsage`（100 事件文件） | 200 | 0.074ms | 0.090ms |
| `recordSkillOutcome` success（20 skills，空 usage） | 50 | 1.573ms | 1.926ms |
| `readUsage`（10k 事件） | 50 | 2.759ms | 2.985ms |
| `curateLearning`（backend 10k usage，6 roles） | 5 | 3.859ms | 4.288ms |
| `recordSkillOutcome` success（20 skills，10k usage） | 20 | 4.510ms | 4.825ms |

### worktree / logger / install

| 路径 | n | median | p95 |
|---|---:|---:|---:|
| worktree 创建 + 删除（git） | 10 | 46.833ms | 53.559ms |
| `writeLog` 单行 | 200 | 0.099ms | 0.122ms |
| `install-opencode --no-build`（临时目标） | 5 | 72.498ms | 76.448ms |

## 热点分析

### H1（最高）`team_collect` / `team_report` 的 git evidence 串行执行

- 代码：`packages/opencode/src/tools.ts:1106-1109`（collect 每个角色 `countCommits` + `recentCommits` + `diffstat`，顺序 await）；`packages/opencode/src/tools.ts:1037-1038`（report 每个角色 `countCommits` + `diffstat`）。
- 证据：单个 git 进程 `6.7–11.0ms`；collect 6 roles = 18 个进程 → `131.3ms`，report 6 roles = 12 个进程 → `95–123ms`（两次运行）。把 collect 缩到 1 role（3 个进程）即降到 `23.0ms`，说明耗时几乎全部是进程启动/收集，不是输出裁剪或消息读取。
- 根因：每个角色串行 spawn 多个 `git`，同一仓库/同一目录的结果也不缓存；`collect` 对所有角色重复计算同一 `base..HEAD` 的 evidence（本 fixture 中 6 个角色目录相同）。
- 预期收益：对每个角色的 2–3 个 git 命令做 `Promise.all` 并行、限制并发 4–6；并用 `(realpath, base, HEAD sha)` 做短 TTL 缓存。实测基线推算 collect `131ms → 30–45ms`（约 65–77%），report `123ms → 20–35ms`（约 70–85%，按较慢一次）；共享目录场景重复调用可接近 0（完全命中）。若产品允许把 collect 的 git evidence 改为可选/只算一次，collect 可直接降到快照读取成本（<1ms）。
- 风险：evidence 过期（必须把 HEAD sha 和 base 纳入 key，TTL 5–10s）；并发 git 增多会抬高瞬时 CPU/IO（限制并发数）；worktree 各自目录时不能跨角色去重，但仍可并行化。

### H2（高）worker 完成事件写 20 条技能 usage

- 代码：`packages/opencode/src/index.ts:477` 在 `session.execution.succeeded/failed` 时调用 `recordSkillOutcome(..., { sessionID })`；`packages/opencode/src/learning-usage.ts:49-56` 中，若该 session 没有 `read` 记录且 `onlyRead` 未开启，会保留全部 skills；`learning-usage.ts:60-67` 逐个 `appendUsage`。
- 证据：`handleEvent(succeeded)` `2.270ms` vs `handleEvent(idle)` `0.625ms`，差值 `~1.65ms`；单独 `recordSkillOutcome`（20 skills、空 usage）`1.573ms`，与 20 次 `appendUsage`（每次 `~0.075ms`）吻合。
- 影响：每个 worker 完成事件产生 20 行写盘；更重要的是，这些 success 事件会刷新 curator 统计里的 `last`（`learning-curate.ts:69` 起），使未使用的 skill 永远不会因 stale 被归档，削弱 P2 curator 的淘汰语义。
- 预期收益：按“本 session 实际读过”的 skill 过滤（或 `onlyRead: true` 语义），事件处理 `2.27ms → ~0.6–0.8ms`（减少 65–75%）；写盘行数 20 → 0–1。若产品确实要对全部 active skill 记 success，则至少把 20 次 `appendUsage` 合并为一次 append（约 1.57ms → 0.1–0.2ms），但仍需解决 stale 语义。
- 风险：属于学习数据语义变更，需要产品确认“完成是否等于所有技能成功”；建议先加 `onlyRead` 分支测试再改。

### H3（高，代码级估算）usage.jsonl 只追加、不轮转

- 代码：`packages/opencode/src/learning-usage.ts:20-34` 只 `appendFile`；`71-93` 每次读取并解析整个文件；`learning-curate.ts:69` 对每个角色全量读取。
- 证据：100 事件 `readUsage 0.072ms`；10k 事件 `2.759ms`（约 38×），curator `0.993 → 3.859ms`，带 sessionID 的 outcome 写入 `4.510ms`。
- 影响：长期项目 usage 线性增长；每次完成事件读取全量日志，curator 每周全量扫描；磁盘占用无上限。
- 预期收益：按时间/行数保留（如保留 30–90 天或最近 5k–10k 行）并定期压缩，可把 10k 场景稳定在 ≤5k 的成本（read `~1.3ms`、curator `~2ms`）；结合 H2 后事件路径接近 idle 基线。
- 风险：历史统计丢失；需要保留聚合计数（按 skill 的 success/failure/helpful/harmful/last）而不是原始行，或把聚合写入独立小文件。

### H4（低）memory 变更时 snapshot 全量写；prune 仅在超限时明显

- 代码：`packages/opencode/src/memory-store.ts:580-586` 每次 `writeSnapshot` 都 `writeJson` + `pruneSnapshots`；`552-577` 在文件数 >200 时才 `stat` 全部文件并删除。
- 证据：`writeSnapshot`（50 snapshots，prune 提前返回）`0.330ms`；`writeSnapshot`（200 snapshots，实际 prune）`0.922ms`，删除扫描约多 `0.59ms`。`injectMemory` 变更（不含 mutate）`0.975ms`，无变化 `0.534ms`，snapshot 写约 `0.44ms`；`mutateMemory` 自身 `1.361ms`（全量 memory 文件原子替换）。prune 只在新建第 201+ 个 session snapshot 时触发，频率低。
- 预期收益：主体成本是 memory 文件/snapshot 的原子写，不是 prune。可缓存 snapshot 文件数或用 `keep + 余量` 再扫描，省掉每次注入的 `readdir` 检查（<0.1ms）；优化优先级低。
- 风险：snapshot 目录可短期超过 200；恢复逻辑不依赖精确数量，风险低。

### H5（中）Chief 热路径重复读 state 与逐会话校验

- 代码：`packages/opencode/src/memory-hooks.ts:302-330` 每次 context hook 执行 `ensureProjectWorkspace` +（Chief）`ensureRoleSessions`；`cross-device.ts:42-61` 的 `bootstrapSignature` 读取一次 state，`cross-device.ts:217` 的 `loadOrCreateState` 再读一次；`cross-device.ts:255` 对每个绑定会话调用 `validSession` → `ctx.session.get`。
- 证据：Chief hook `0.907ms` vs worker `0.629ms`；state 写入后 hook `1.084ms`（+0.18ms，多出的 state 读取/mtime 分支）。`ensureRoleSessions` 缓存命中仍 `0.359ms`（mock RPC），其中 6 次 `session.get` 在真实 host 上是 6 次 RPC。
- 预期收益：把 signature 读取的 state 传给 bootstrap，可省一次 state 读/解析（mock `~0.06ms`）；按 state/project 签名缓存会话校验结果可省 6 次 RPC（真实 host 收益取决于 RPC 延迟，可能数 ms/请求）。插件侧预计 `0.91 → 0.7–0.8ms`。
- 风险：会话被外部删除/切换 agent 时需要失效；必须用事件或 state 签名失效，不能纯 TTL。

### H6（中，代码级估算）`saveAndPublish` 向所有会话广播

- 代码：`packages/opencode/src/state-sync.ts:58-69` 收集 `saved.sessions` 中所有 sessionID，逐个 `ctx.session.instructions.entry.put`。
- 证据：mock 下 7/41 sessions 均为 `~0.55–0.56ms`（put 是空实现）；真实 host 上 41 次 put 是 41 次 RPC。`team_status`/`spawn`/`verify` 等写 state 的工具都会触发该 fan-out。
- 预期收益：只向“渲染结果发生变化”的会话 put（缓存每个 session 的 markdown hash），41 次 → 1–2 次；真实 host 上每次工具调用可省数十 ms（估算，未在真实 host 验证）。
- 风险：指令 entry 过期；需要保证会话首次订阅、重连、state 恢复时强制全量发布。

### H7（低）logger 每行 stat + append + chmod

- 代码：`packages/opencode/src/logger.ts:75-92`；每次写日志先 `stat` 判轮转，再 `appendFile`，再 `chmod`。
- 证据：`writeLog 0.099ms`；不是主路径（只在初始化/错误/学习维护时写），但错误风暴时会放大。
- 预期收益：批量/异步队列已存在；可把 `chmod` 只在文件创建时设置，或按大小缓存 `stat`，约省 1 次 syscall（<0.02ms/行）。优先级低。

### H8（低）进程内 map 跨项目增长

- `memory-store.ts:172-173` 的 `ensuredWorkspaces` / `ensuredAgents`、`learning-tools.ts:47` 的 `dailyAttempts` 没有容量上限；长时间运行、多项目/多角色 server 会缓慢增长（字符串/数字条目，量级小）。
- snapshot（200）、assistant snapshot（500）、idleRuns、injectionLocks、logger queues 均有界或及时清理，未见明显泄漏。
- 建议：给上述三个 map 加 LRU/上限（P3），或按项目删除时清理。

## 最慢的 3 条路径

| # | 路径 | 实测 median | 主要成本 |
|---|---|---:|---|
| 1 | `team_collect`（6 roles，缓存命中） | 131.3ms | 18 个串行 git 进程；每个 6.7–11.0ms |
| 2 | `team_report`（6 roles） | 95–123ms | 12 个串行 git 进程；每个 6.7–11.0ms |
| 3 | 冷初始化 / `/team-init`（新项目） | ~70ms（一次性） | workspace、project.json、agents、memory、state、日志写入 |
| 参考 | worktree 创建+删除 | 46.8ms | 2 个 git 进程 |
| 参考 | 安装脚本 `--no-build` | 72.5ms | 复制 dist + 建链接 + 校验 |

> 注：collect/report 的 fixture 中 6 个角色共享同一目录；真实 worktree 场景下目录不同，但 git 进程启动成本与串行结构不变，并行化收益仍成立。

## 最值得优化的 3 处

### 1. collect/report 的 git evidence：并行 + 去重/短 TTL 缓存

- 改动点：`tools.ts:1037-1038`、`1106-1109`。
- 预期：collect `131 → 30–45ms`，report `95–123 → 20–35ms`（约 65–80%）；重复调用（同一 HEAD）接近 0。
- 风险/约束：缓存 key 必须含 `realpath + base + HEAD sha`；限制并发；失败时回退到串行/空 evidence，不能阻塞报告。

### 2. 收敛技能 outcome 写入，并限制 usage 日志增长

- 改动点：`index.ts:477`、`learning-usage.ts:41-67`、`learning-curate.ts:69`。
- 预期：事件处理 `2.27 → 0.6–0.8ms`；每次完成 20 行写盘 → 0–1 行；10k usage 下 outcome `4.5 → ~2.5ms`（若同时轮转）；修复 stale 永不触发的语义问题。
- 风险：需要产品确认 success 的归属；建议先补“未读技能不记 outcome”和“批量 append”测试，再决定是否轮转。

### 3. 减少 session RPC 放量：state 广播 + Chief 请求校验

- 改动点：`state-sync.ts:58-69`（按变更会话发布）；`cross-device.ts:42-61/217/255`（复用 state 读、缓存 validSession 结果）。
- 预期：真实 host 上每次工具调用 41 次 put → 1–2 次；Chief 每次 context 6 次 `session.get` → 0–6 次（视缓存失效策略），插件侧 `0.91 → 0.7–0.8ms`。mock 无法量化 host RPC，需在真实 server 上补测。
- 风险：状态/指令可能短暂过期；必须绑定 state 签名/事件失效，并在会话首次出现时强制全量发布。

## 资源与容量

| 资源 | 现状 | 结论 |
|---|---|---|
| memory 文件 | 写入全量原子替换（`mutateMemory 1.36ms`）；变更注入 `0.98ms` | 规模小，可接受；更新频率高时可合并写 |
| snapshots | 上限 200；snapshot 写 `0.33ms`，超限 prune 额外 `~0.59ms`（低频） | 有界，成本可控 |
| session-latest | 上限 500；2000 条消息 hook `0.74ms` | 有界，扫描成本低 |
| state | 41 sessions 读取 `0.06ms` / 渲染 `0.017ms` | 有界（随团队规模线性），可接受 |
| usage.jsonl | 无上限、无轮转 | **需治理**（H2/H3） |
| 学习 audit / candidate | 有 keep/大小上限（100/20/128KB 等） | 有界 |
| 进程内 map | 3 个 map 无上限（H8） | 低风险，P3 处理 |
| 日志 | 1MiB × 3 备份，队列清理；单行 `0.099ms` | 有界；每行 3 次 syscall |

## 未覆盖与限制

- mock `Ctx` 无真实 OpenCode server/DB/HTTP；`session.get/context/create/prompt`、`instructions.entry.put`、`agent.transform` 都是内存实现，`saveAndPublish` 的 41 次 put 在真实 host 上的成本**未实测**，只能按 RPC 数估算。
- git 基准是单提交临时仓库；diffstat 场景为 120 个文件（触发 100 行/8KB 截断）。真实大仓库的 `git diff --stat` 计算量更高，但进程启动仍是主要成本。
- 所有数字是 warm page cache 下的中位数；首次冷读（p95）更高，例如 `countCommits` p95 `16.98ms`。
- 未测：多进程/多设备并发、Windows、真实 host 的 agent/session RPC、`team_spawn`/`team_merge`/`team_cleanup` 端到端、memory-maintenance 的 claim/commit 竞争、每日学习模型调用本身。
- 安装脚本只在临时 `OH_MY_TEAM_PLUGIN_DIR` + `--no-build` 下测，未触碰用户全局配置。

## 复现方法（一次性脚本，未提交）

1. `pnpm build` 生成 dist。
2. 用 Node 动态 import `packages/opencode/dist/{memory-store,cross-device,state-sync,tools,memory-hooks,learning-cursor,learning-extract,learning-curate,learning-usage,logger,index}.js` 与 `packages/core/dist/index.js`。
3. `fakeCtx` 提供 `location.project.canonical/id`、`session.get/context/create/prompt/instructions.entry.put`、`agent.get/transform`、`event.subscribe`；所有会话固定 `projectID` 与仓库目录。
4. fixture：`git init -b master` + 1 次提交；`ensureProjectWorkspace` + `upsertProjectRoles` + 6 个 `TeamSession` + chief；40 条 team memory、12 条 agent memory、20 个 skills。
5. 每项 warm-up 后采样 20–500 次，排序取中位数/p95；临时目录结束统一删除。
