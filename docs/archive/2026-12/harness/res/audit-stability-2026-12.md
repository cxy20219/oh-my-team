# oh-my-team 稳定性与可靠性审查报告

- 审查对象：`oh-my-team`（OpenCode 团队编排插件）worktree `team/arch-audit`
- 审查基线：`ecd2d0d`（`fix: infer init language from project docs when session is blank`）
- 审查日期：2026-12-11
- 范围：`packages/core/src/**`、`packages/opencode/src/**`、`packages/*/test/**`、`scripts/**`、`package.json`、`pnpm-workspace.yaml`、`.github/**`
- 方式：只读代码审查 + 本地安装/类型/测试基线 + 针对关键并发路径的独立复现脚本（均在 `/tmp` 下运行编译产物，未修改产品代码）
- 界限：安全与性能由另一会话负责；附录只记录顺带发现的其它领域问题

## 结论摘要

- **未发现 P0 阻断问题。**
- 共 14 条：**P1 × 4、P2 × 6、P3 × 4**。
- 最高风险集中在三处：
  1. **状态一致性**：事件 hook 使用串行队列，但所有 team 工具和跨设备 bootstrap 仍直接整文件写 `state.json`；正常的“工具执行期间 worker 完成”即可静默覆盖状态更新。
  2. **初始化生命周期**：全新项目执行 `/team-init` 后没有启动状态事件订阅，worker 状态不再自动流转，必须 `opencode reload` 才恢复；初始化中途失败后重试也不会补齐。
  3. **记忆数据安全**：记忆文件读取失败被当作“空记忆”，下一次写入会用新内容覆盖旧文件；已用 `chmod 000` 复现旧条目丢失。
- 另有一个高频失败放大问题：记忆维护失败后，每次 idle 都会重置退避并再次生成 + 发送维护 prompt，形成自我触发的循环。
- 正向结论：`setup` 的逐项 best-effort 结构符合 `harness/harness.md` 的 503 约束；原子写（tmp + rename）和日志轮转的基本实现正确；类型检查、单元测试、live smoke 均通过。

## 环境与测试基线

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | 3 个 workspace 项目，lockfile 未变更，1.7s |
| `pnpm typecheck` | 0 | `tsc -b --pretty false` 无输出 |
| `pnpm test` | 0 | 17 个测试文件、67 个测试全部通过（850ms） |
| `pnpm test:live`（smoke） | 0 | 插件加载、`chief` + 后端角色 Agent 注册成功；model e2e 跳过 |

环境：macOS（darwin）、Node `v26.0.0`、pnpm `11.5.0`、OpenCode `2.3.2`、`@opencode/plugin 2.5.1`。CI 使用 Ubuntu + Node 22（`.github/workflows/ci.yml`）；本地 Node 26 高于 `engines >=22`，不构成失败。

复现说明：第 1–5 条中的并发/失败行为使用 `/tmp/omt-*.mjs` 直接 import `packages/*/dist` 验证，仓库文件未改动。下文给出最小复现步骤与实际输出要点。

## 问题清单（按级别排序）

### P1-1 `/team-init` 成功后不启动状态事件订阅，初始化失败也无法在会话内重试

- **位置**：`packages/opencode/src/index.ts:265-281`（未初始化 location 的 setup 只注册 command 后直接返回）、`index.ts:224-249`（`watchEvents` 的唯一订阅点）、`index.ts:329-334`（仅初始化分支调用）、`index.ts:109-145`（`initializeProject`）、`index.ts:115-117`（已初始化早返回）
- **描述**：`setup` 在未初始化 location 中只注册 `/team-init`，随后 `return () => {}`；`ctx.event.subscribe` 只在已初始化分支的 `watchEvents` 中调用。`initializeProject` 成功后只注册 tools、memory tools、memory hooks、Chief，**没有启动 watcher**。因此全新项目通过 `/team-init` 进入 Chief 后，`session.execution.*`、`session.idle`、`permission.asked`、`form.created` 都不会更新 `state.json`，直到 `opencode reload` 重新走 setup。
- **触发/复现**：全新 git 项目加载插件 → `/team-init` → `team_spawn` 一个 worker → worker 执行完成。观察 `state.json`：`status` 保持 `running`/`planned`，没有 `review`/`blocked` 转换；`SESSION_STATE.md` 同样陈旧。重载后同一 worker 的事件才会生效。
- **二次影响**：`initializeProject` 中 `ensureProjectWorkspace` 会先把 `project.json` 写入（`packages/opencode/src/memory-store.ts:303`），之后任一步骤抛错（如 `readEntries` 冲突标记、磁盘错误、`agent.transform` 失败），项目已被视为 initialized；再次执行 `/team-init` 会在 `index.ts:115` 早返回，不会补装失败项，也不会切到 Chief。只能 reload。
- **影响**：核心状态机在首次初始化后失效；Chief 看到过期的 `running`，可能重复派活 / 误判完成；permission/form 阻塞状态不可见。
- **证据**：静态调用链确认（`event.subscribe` 全仓库仅 `index.ts:226` 一处，`watchEvents` 仅 `index.ts:330` 一处调用）；运行态验证见“未验证项”第 1 条。
- **修复建议**：把“初始化运行时装配”提取成幂等函数（注册 tools/memory/chief + 读取/对齐 project roles + 启动 watcher），`setup` 与 `initializeProject` 共用；`initializeProject` 成功后再写 `project.json` 或提供失败回滚/重试标记；已初始化早返回分支也应确保 watcher 存在（或在 `team-init` 中显式启动）。

### P1-2 state.json 只有事件路径走串行队列，工具与 bootstrap 的整文件写入会覆盖并发更新

- **位置**：`packages/opencode/src/state-queue.ts:10-27`（唯一串行队列）；`packages/opencode/src/index.ts:175-221`（唯一使用队列的写入方）；`packages/opencode/src/state-sync.ts:28-35`（`saveAndPublish` 直接 `writeTeamState`）；`packages/opencode/src/tools.ts:407-415`（所有工具通过 `sync` 整文件写）、`tools.ts:489` + `tools.ts:622` + `tools.ts:663`（spawn 开始时读全量、结束才写）、`tools.ts:1334`、`tools.ts:1358`（`markSession` 直接写）；`packages/opencode/src/cross-device.ts:243`（bootstrap 整文件写）；`packages/core/src/state.ts:63-75`（`writeTeamState` 无锁，最后写者赢）
- **描述**：事件 hook 的 `updateTeamState` 会在队列内重新读取最新 state 再做变更；但 team 工具在操作开始时读取一份 state，经过 worktree/session/git/prompt 等耗时步骤后调用 `saveAndPublish` 把整份旧快照写回。`markSession`、bootstrap 同样直接写整文件。两条写路径没有共享锁，也没有版本检查。
- **触发/复现**（确定性顺序即可，无需真正并发）：
  1. state 中 backend 为 `running`；
  2. agent 持有该快照；
  3. 事件 hook 将 backend 更新为 `review`；
  4. agent 随后 `saveAndPublish` 写回旧快照。
  实际输出：`backend status after tool write = running`（事件写入的 `review` 丢失）。
- **影响**：状态、blocker、`promptedAt`、`directory`、`sessionID` 等字段可能回退；典型场景是 `team_spawn`/`team_verify`/`team_merge`/`team_cleanup` 执行期间 worker 完成或阻塞，事件结果被覆盖。Chief 依据 state 决策时会看到错误状态；并发 `team_send` 也可能覆盖另一个角色的更新。
- **修复建议**：所有写路径统一走 `updateTeamState` 的 mutator（在队列内重新读取并打补丁），或引入跨进程文件锁 + 每次写入前重新读；避免“读全量 → 长操作 → 写全量”。至少给 `writeTeamState` 增加 `updatedAt`/版本 compare-and-swap，冲突时重读重放变更。

### P1-3 记忆维护失败后每次 idle 重置退避并再次生成/prompt，形成自我触发循环

- **位置**：`packages/opencode/src/memory-hooks.ts:245-274`（每次 idle 根据 `reviewed` 游标重新 enqueue review）、`memory-hooks.ts:252-260`；`packages/opencode/src/memory-store.ts:592-599`（`enqueue` 对已有 pending item 无条件把 `nextRunAt` 设为当前时间）；`packages/opencode/src/memory-maintenance.ts:279-301`（失败后写回 pending + 60s 退避，并立即向同一会话排入 fallback prompt）；`memory-maintenance.ts:227-234`、`253-260`（只有成功/无新内容时才推进 `reviewed` 游标）
- **描述**：维护失败时 `reviewed` 不推进，item 以指数退避写回；但下一次 idle 先执行 `enqueue`，发现同 scope 的 pending item 并把 `nextRunAt` 重置为 `now`，退避完全失效；`runMaintenance` 立即重试，再次失败又排入 fallback prompt。fallback prompt 本身会产生新的助手消息和 idle，形成闭环。
- **触发/复现**：模拟 `experimental.idle` 三次，`generate` 每次抛错（模型不可用/返回非 JSON 等价）：
  ```
  generateCalls: 3
  fallbackPrompts: 3
  queue: [{ reason: "review", status: "pending", attempts: 3 }]
  ```
  每次 idle 都新增一次 LLM 生成尝试和一条排入会话的维护 prompt；`attempts` 递增但不产生实际等待。
- **影响**：模型不可用、JSON 解析失败或 provider 限流时，空闲会话会持续自我提示并消耗 token；用户看到周期性注入的维护 prompt；退避/attempts 设计失效。
- **修复建议**：`enqueue` 仅更新 reason/priority，不重置已有 pending item 的 `nextRunAt`（或只在显式 `tidy` 时重置）；`runMaintenance` 失败后不要无上限地 fallback prompt，可设置最大尝试次数并停止（记录 blocker/日志）；idle hook 在 enqueue 前检查 `nextRunAt`。

### P1-4 记忆文件读取失败被当作空记忆，下一次写入会静默覆盖旧内容（数据丢失）

- **位置**：`packages/opencode/src/memory-store.ts:351-367`（`readEntries` 捕获除冲突标记外的所有错误并返回 `[]`）、`memory-store.ts:491-522`（`mutateMemory` 用该结果作为 before）、`memory-store.ts:398-426`（`writeMemoryUnlocked` 直接写新内容）、`memory-store.ts:209-215`（`atomicWrite` 的 tmp + rename）
- **描述**：读取 `memory/team.md` 或 `agents/<role>/memory.md` 时，除冲突标记外的任何错误（EACCES、EIO、部分同步导致的解析失败、Windows 上同步工具占用）都会被吞掉并返回空数组。随后 `mutateMemory` 认为旧记忆为空，把“新条目”写成完整文件；由于目录仍可写，`rename` 可以覆盖读保护/损坏的原文件。
- **触发/复现**：
  1. 写入一条团队记忆；
  2. `chmod 000 .oh-my-team/memory/team.md`；
  3. 调用 `mutateMemory` 新增一条。
  实际输出：旧条目 `keep this fact` 消失，文件只剩 `new fact`。无异常、无日志。
- **影响**：团队/角色记忆是跨设备 portable 数据；权限异常、外部同步半写、磁盘瞬态错误或解析回归都可能造成静默数据丢失，且之后 `reconcile`/snapshot 无法恢复。
- **修复建议**：区分 `ENOENT`（可安全初始化为空）与其它读取/解析错误；非 `ENOENT` 时抛错并记录日志，写路径拒绝覆盖；解析采用严格模式并保留原始文件备份/轮转（如 `memory.md.bak`）；冲突标记的拒绝逻辑可复用。

### P2-1 state.json 损坏/不可读时事件同步静默停止，bootstrap 会用新绑定覆盖旧 state

- **位置**：`packages/opencode/src/state-queue.ts:16-22`（读取失败直接 `return undefined`，不区分“无 state”和“坏 state”）、`packages/opencode/src/state-sync.ts:17-26`（`loadOrCreateState` 对任何读取错误创建空 state）、`packages/opencode/src/cross-device.ts:155` + `cross-device.ts:243`（用空 state 继续 bootstrap 并整文件写回）、`packages/core/src/state.ts:53-61`（JSON/版本错误抛异常）
- **触发/复现**：写入一条合法 `sessionID` 绑定 → 把 `state.json` 改成非法 JSON → 调用 `ensureRoleSessions`。实际结果：旧绑定 `ses_old_binding` 不存在，新会话 `ses_new_1` 被写入；旧 state 被替换。事件路径同样会静默 no-op，直到文件恢复可读。
- **影响**：所有角色会话绑定丢失；下次启动为每个角色创建新会话（旧会话变成孤儿）；事件状态机无任何日志地停止。`state.json` 是 device-local，但用户手工编辑、外部同步误覆盖、磁盘错误都可能触发。
- **修复建议**：读取失败时区分 `ENOENT` vs 解析/权限错误；解析失败时备份原文件并抛出/记录 `ERROR`，不要原地重建；bootstrap 在写回前校验现有文件，损坏时中止并提示 `team_doctor`，而不是用空 state 覆盖。

### P2-2 维护任务可被并发执行，queue/reviewed/tidy 的读改写没有锁

- **位置**：`packages/opencode/src/memory-maintenance.ts:179-206`（`readQueue` → 标记 running → `writeQueue`，无锁）、`memory-maintenance.ts:262-284`（mutate + reviewed + queue 删除）、`packages/opencode/src/memory-store.ts:559-566`（`writeQueue` 本身就是无锁整文件写）、`memory-store.ts:622-637`（reviewed/tidy 读改写）、`packages/opencode/src/memory-tools.ts:256-258`（`memory_apply` 直接删 queue 项）
- **触发/复现**：同一个 review 队列项，两个 Chief 会话同时 idle，并发调用 `runMaintenance`。实际输出：
  ```
  generated: 2
  teamEntries: ["Use PostgreSQL 17.", "Use PostgreSQL 17."]
  results: revision=2 / revision=1
  ```
  同一维护任务被生成并应用两次，产生重复记忆；queue 被两个执行者各删一次。
- **影响**：多 Chief 会话或并发 idle 时重复调用 LLM、重复/冲突记忆、queue 与 reviewed 游标错乱；`memory_apply` 与维护并发时可能互相覆盖 queue。
- **修复建议**：为维护加项目级互斥锁，或把 queue 的选择改为 compare-and-set（重新读取确认仍是 pending 且未过期）；所有 queue 读改写统一走同一把锁；reviewed/tidy 也复用该锁或使用原子合并写。

### P2-3 project.json 的读改写无串行化，并发注册会丢角色；且每次 Chief 请求重复写

- **位置**：`packages/opencode/src/project-store.ts:139-202`（`ensureProjectInfo` 读取 → 合并 → 原子写）、`project-store.ts:204-224`（`upsertProjectRole` 再次整文件写，且不比较是否变化）、`packages/opencode/src/agents.ts:207`（`ensureRoleAgent` 每次都调用 `upsertProjectRole`）、`packages/opencode/src/memory-hooks.ts:223-233`（每次 Chief context 都 `ensureRoleSessions`）、`index.ts:319-328`（setup 逐角色注册）
- **触发/复现**：并发 `upsertProjectRole` 写入 12 个不同角色。实际结果：`project.json` 只保留 1 个角色（`["r6"]`）。
- **影响**：`project.json` 是跨设备身份和 Agent ID 的来源；并发 spawn、Chief context bootstrap、setup 角色注册同时发生时可能丢失整个角色或 `agent`/`instructions`/`skills` 字段。`ensureRoleSessions` 在每个 Chief 请求中为每个角色无条件重写 `project.json`，放大了竞态窗口和磁盘 IO。
- **修复建议**：使用与 project 绑定的写锁，提供 `updateProjectInfo(mutate)`（锁内重新读取）；`upsertProjectRole` 只在 compact JSON 变化时写；bootstrap 的逐角色注册合并为一次批量更新。

### P2-4 Chief 使用全局固定 Agent ID，跨项目会互相覆盖/删除

- **位置**：`packages/opencode/src/index.ts:269`（默认 `agentID = "chief"`）、`index.ts:147-161`（`registerChief` 用该固定 ID 写入当前项目 prompt）、`index.ts:278-280`（未初始化 location 调用 `removeChiefAgent`）、`packages/opencode/src/agents.ts:97-104`（按 `"chief"` 删除）；依据 `docs/compatibility.md:35`：`ctx.agent.transform` 是 server-wide（项目 A 注册的 agent 项目 B 可见）
- **描述**：角色 Agent 使用 projectID 派生的 `team-<hash>-<role>`，但 Chief 默认仍是固定 `"chief"`。同一个 OpenCode server 打开两个 location 时：B 的 setup 会把 Chief 的 system prompt/permissions 覆盖成 B 的；若 B 未初始化，`removeChiefAgent` 会把 A 的 Chief 从共享注册表删除。这与文档中“project-local Chief”的描述不一致。
- **触发/复现（需 live host）**：同一 server 依次加载项目 A（已初始化）、项目 B（未初始化），查询 `/api/agent/chief` 或回到 A 发消息，观察 Chief 缺失或 prompt 变成 B 的内容。代码路径与兼容性探针均支持该结论；实际 server 行为见“未验证项”第 2 条。
- **影响**：多项目共享 server 时 Chief 丢失或使用错误项目的提示词/权限，A 的请求可能因 agent 不存在失败；项目隔离被破坏。
- **修复建议**：Chief 也使用 projectID 派生的稳定 ID（如 `team-<short>-chief`），`removeChiefAgent` 只移除当前项目拥有且记录在 `project.json`/state 中的 ID；不要按全局固定 ID 删除。

### P2-5 `team_merge` 不校验当前 checkout 是否等于 `state.base`，可能合并到错误分支

- **位置**：`packages/opencode/src/tools.ts:1009-1011`（只检查 worktree 干净）、`tools.ts:1036-1045`（用 `state.base` 计算 ahead，但 `mergeNoFf(root, branch, ...)` 合并到当前 HEAD）、`packages/opencode/src/git.ts:40-55`（`git merge --no-ff` 无 checkout）
- **触发/复现**：用户在项目根 `git switch feature` 后调用 `team_merge`。工具把各角色分支合并进 `feature`，而 `state.base`（如 `main`）没有变化；随后报告仍以 `state.base..branch` 计算，显示已合并但 base 实际未更新。
- **影响**：合并提交落在错误分支，团队状态记录为 `review`/`done`；清理 worktree/分支后难以恢复；用户以为 base 已集成。
- **修复建议**：合并前断言 `currentBranch(root) === state.base`，否则报错并提示切回；或显式接受 `targetBranch` 并校验/记录；合并完成后校验 base 的 HEAD 前进。

### P2-6 安装脚本先删除正在使用的插件目录，复制失败会让 OpenCode 插件激活失败

- **位置**：`scripts/install-opencode.mjs:18-30`（`rmSync(dest)` 后逐项 `cpSync`）、`scripts/install-opencode.mjs:32-36`（创建 `@opencode/plugin` 符号链接）；失败后果参考 `harness/exp/plugin-activation-request-failures.md` 与 `docs/install.md:45-49`
- **触发/复现**：在 `pnpm install:opencode` 执行期间制造失败（dist 缺失、磁盘满、目标权限不足、符号链接创建失败），`~/.config/opencode/oh-my-team-plugin` 会停留在半复制状态；全局 `plugins` 仍指向该目录，OpenCode 重新加载后插件激活失败，按项目文档会导致该 location 的请求连续失败。
- **影响**：一次失败的安装/升级会破坏正在运行的 OpenCode 环境，需要手工恢复；这是文档明确警告的故障模式（不要让服务 import 半写入的 dist）。
- **修复建议**：先复制到同目录下的 staging 路径（`dest.tmp-<pid>`），校验 `dist/index.js`、`@oh-my-team/core`、`@opencode/plugin` 链接全部就绪后，再用 `rename` 原子替换旧目录（旧目录保留为回滚点）；失败时删除 staging 并保持旧版本不变。

### P3-1 记忆 revisions/pending 元数据跨 scope 竞争，revision 计数会丢更新

- **位置**：`packages/opencode/src/memory-store.ts:256-265`（`bumpRevision` 读改写 `revisions.json`）、`memory-store.ts:418-425`（共享 `pending.json`）、`memory-store.ts:486-489` / `499-501`（锁粒度是 `${root}:${scopeKey}`，不同 scope 不互斥）
- **触发/复现**：并发执行 20 次 team 与 agent 记忆写入。实际结果：`revisions.json={"team":2,"agent:backend":18}`，期望各 20。
- **影响**：revision 计数丢失会让 `injectMemory` 误判 `snapshot.*Revision`，产生多余/重复 delta；`pending.json` 被另一个 scope 覆盖时，崩溃恢复可能只恢复最后一次 pending。记忆正文本身有 per-scope 锁和原子写，未观察到正文损坏。
- **修复建议**：元数据使用项目级统一锁，或把 revisions/pending 按 scope 拆文件；`readJson` 对损坏的 revisions 不应静默归零，至少记录日志。

### P3-2 若干模块级 Map/快照目录只增不减（长驻 server 的资源增长）

- **位置**：`packages/opencode/src/memory-store.ts:148-165`（`lock()` 的 finally 实际上从不删除 map 项，`if (map.get(key) === undefined) return` 是空操作）、`packages/opencode/src/memory-hooks.ts:36` + `84-86` + `203-209`（`injectionLocks` 按 `root:sessionID` 累积）、`packages/opencode/src/memory-store.ts:383-395`（每个 session 一个 snapshot 文件，无清理）、`packages/opencode/src/logger.ts:15` + `111-116`（每个日志文件的 promise 队列不删除）
- **影响**：单次增量很小，但 OpenCode server 是长驻进程；跨多个项目、多个会话长期运行后，内存 map 与 `.oh-my-team/memory/meta/snapshots/` 会持续增长，session 删除后 snapshot 也不会回收。
- **修复建议**：修复 `lock()` 的清理逻辑；会话删除/cleanup 时清理对应 snapshot；`injectionLocks` 使用有界缓存或在 session 结束后删除；日志队列在空闲时移除。

### P3-3 跨设备 bootstrap 失败时不写已创建绑定，重试会累积孤儿会话

- **位置**：`packages/opencode/src/cross-device.ts:167-243`（逐角色 `ctx.session.create`，只有全部成功后才在 `243` 写 state）
- **触发/复现**：bootstrap 过程中某次 `session.create`/`switchAgent` 抛错（瞬时限流、server 重启）；函数退出，之前已创建的会话没有写入 state。下一次 Chief context hook 再次 bootstrap，不识别这些未绑定会话，重新创建新的会话，重复失败会持续累积孤儿。
- **影响**：本地会话数据库出现重复角色会话；state 与 session 列表不一致；`team_doctor` 无法发现未绑定会话。
- **修复建议**：每创建一个绑定就增量写 state（或最后用 `finally` 落盘已成功项）；创建前可按 metadata `oh-my-team.projectID/role` 搜索并复用；单角色失败记录 warning 后继续其它角色，而不是整体退出。

### P3-4 `team_spawn`/`team_merge` 的 git/会话副作用先于状态持久化，失败时状态不回写、worktree 校验不足

- **位置**：`packages/opencode/src/tools.ts:489`（读取全量 state）、`tools.ts:520-619`（循环创建 Agent/会话/worktree）、`tools.ts:539-551`（目录存在且 `.git` 存在即复用，不校验分支；`.git` 不存在则 `rmSync` 整个目录）、`tools.ts:622` + `663`（成功/失败后才 sync）、`tools.ts:1017-1088`（merge 循环中 `currentBranch`/`commitsAhead`/git 异常会跳过最终 `sync`）
- **触发/复现**：
  - spawn 第 2 个角色时 `git worktree add` 失败 → 第 1 个角色的 worktree/session 已创建、state 未保存、prompt 未发送；重试会再建一个会话（旧会话成为孤儿）。
  - 同一角色换 `branch` 再次 spawn → 复用旧 worktree（分支仍是旧的），state 记录新 `branch`；直到 `team_merge` 才发现 `branch != session.branch`。
  - merge 第 1 个角色成功后，第 2 个角色的 `commitsAhead` 抛错 → git 已产生 merge commit，state 仍是旧状态。
- **影响**：失败后留下未跟踪的会话/worktree；状态与 git/文件系统不一致，重试路径不幂等；现有 worktree 与请求分支不一致时，合并阶段才失败。
- **修复建议**：spawn 使用项目级互斥锁，按角色增量落盘（创建成功后立即写 state）；复用前校验 `currentBranch(directory) === spec.branch` 且 `git worktree list` 中存在该路径；remove 失败时保留 state 并明确报错；merge/spawn 用 `try/finally` 保证状态落盘，并把已完成的 git 操作写入结果。

## 测试覆盖缺口

| 区域 | 现状 | 缺口与建议用例 |
|---|---|---|
| `packages/opencode/src/index.ts`（setup / initializeProject / watchEvents / handleEvent） | **0 测试** | 用 `cross-device.test.ts` 的 fake Ctx 模式断言：未初始化 setup 只注册 command；`/team-init` 后 watcher 存在并处理 `session.execution.*`；初始化中途失败后重试能补齐（当前会失败，覆盖 P1-1） |
| `packages/opencode/src/tools.ts`（spawn/send/mark/verify/merge/cleanup/wait） | **0 单元测试**，仅依赖 `test:live` | 临时 git 仓库 + fake Ctx：worktree 复用分支校验、spawn 中途失败回滚、merge 当前分支校验（覆盖 P2-5/P3-4）、cleanup 空占位目录约束、wait 超时/abort |
| `state-queue.ts` 与跨写入方一致性 | 只有 core 队列测试（`packages/core/test/state.test.ts:63`）；opencode 包装层无测试 | 并发 `updateTeamState` + `saveAndPublish` 同一 state，断言事件更新不被覆盖（覆盖 P1-2）；损坏 state 的读取/恢复行为（覆盖 P2-1） |
| 记忆读写 | happy path 较全（store/hooks/maintenance/tools） | 读取失败不覆盖（覆盖 P1-4）、跨 scope 并发 revision/pending（P3-1）、queue 并发维护（P2-2）、失败退避 + idle 重入（P1-3）；这些用例在当前实现下都应失败或暴露行为 |
| `project-store.ts` | 有身份/角色持久化测试 | 并发 `upsertProjectRole`/`ensureRoleAgent` 断言不丢角色（覆盖 P2-3） |
| `cross-device.ts` | 绑定修复、并发 bootstrap 测试较好 | 损坏 state 不覆盖（P2-1）、`session.create` 部分失败后的孤儿/重试（P3-3） |
| worktree | `packages/core/test/worktree.test.ts` 仅测试创建成功 | 分支已 checkout、目录已存在但非该 repo worktree、remove 失败、角色名 sanitize 冲突（`a b` 与 `a-b`） |
| live harness | `pnpm test:live` smoke 通过 | `scripts/live-test.mjs:243-244` 仍断言 `.opencode/agents/<agent>.md` 存在，而当前设计明确不生成该文件（`harness/harness.md:19`），model e2e 会在成功路径末尾假失败；smoke 依赖 probe 先创建 `project.json` 才能看到 Chief（`:143-163`），存在加载顺序依赖 |
| CI | Ubuntu + Node 22，运行 typecheck/test | 无 macOS/Windows 矩阵（路径与符号链接安装是跨平台重点）；无 install 脚本冒烟；无 live smoke |

## 范围外重要发现（附录）

以下属于安全/性能/文档领域，仅记录，未深入：

- **安全**：`team_verify` 直接执行调用方传入的 shell 命令（`packages/opencode/src/tools.ts:922-982` → `git.ts:85-112` 的 `exec`），没有像 merge/cleanup 那样调用 `ctx.permission.assert`；`team_merge` 的 `testCommand` 同理（`tools.ts:1060-1065`）。命令来自模型/工具输入，建议安全审查确认权限边界。
- **安全**：安装脚本用环境变量 `OH_MY_TEAM_PLUGIN_DIR` 决定 `rmSync` 目标（`scripts/install-opencode.mjs:8-18`），变量误设可能删除任意目录；建议安全审查。
- **路径边界**：`team_cleanup`/`team_merge`/`team_verify` 对 `session.directory`（来自 state.json）直接做 git/exec 操作，未统一 `assertProjectLocal`（`tools.ts:948-956`、`1023-1044`、`1126-1155`）。state 是 device-local、可被手工编辑；安全审查关注。
- **性能**：`ensureRoleSessions` 在每次 Chief 请求执行，并为每个角色调用 `ensureRoleAgent → upsertProjectRole`，后者无条件重写 `project.json`（`memory-hooks.ts:223-233`、`agents.ts:207`、`project-store.ts:218-222`）；记忆 idle hook 每次 idle 都拉取完整会话上下文（`memory-hooks.ts:253-255`）。建议性能会话量化。
- **文档不一致**：`docs/cross-device.md:222-224`、`:258` 称冲突标记尚未拒绝，但 `memory-store.ts:351-367` 已拒绝；`docs/live-test.md` 与 `scripts/live-test.mjs` 仍描述 `.opencode/agents` 文件，已被当前架构移除。

## 未验证项

1. **P1-1 运行态确认**：未在本机用真实 OpenCode server 跑“全新项目 → `/team-init` → spawn → worker 完成 → 不 reload”的完整链路；结论基于静态调用链。验证方法：临时项目加载插件，`/team-init` 后 spawn 一个会输出固定文本的 worker，观察 `state.json` 是否从 `running` 变为 `review`；再 reload 对比。
2. **P2-4 跨项目行为**：未在同一 server 上实际加载两个项目验证 Chief 覆盖/删除；依据是 `docs/compatibility.md` 的 server-wide 探针（OpenCode 2.3.2 / plugin 2.5.1）。验证方法：同一 `opencode serve` 下先初始化项目 A，再加载未初始化项目 B，查询 `/api/agent/chief` 并回 A 发消息。
3. **崩溃/断电一致性**：tmp + rename 未 `fsync`，未做进程 kill/power-loss 注入；`state.json`/记忆文件在极端掉电下可能丢最后写入。
4. **跨平台**：未在 Windows 验证路径大小写、文件占用/rename 语义、`symlinkSync` 权限；CI 仅 Ubuntu。
5. **多进程**：所有队列/锁都是进程内 `Map`；同一 checkout 同时跑两个 OpenCode server 时的 state/project.json/memory 竞争未验证（文档也声明不支持 live 协作）。
6. **真实模型维护失败形态**：P1-3 的循环用“generate 抛错”模拟；真实 provider 返回非 JSON/超时/限流时的频率和 host 对 hook 异常的处理未实测。
7. **`pnpm test:live:model`** 未运行（需要模型和费用）；只验证了 smoke。其最后一条 `.opencode/agents` 断言按当前代码预期会失败（见测试缺口表）。
