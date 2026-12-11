# 方案 v2 Token 与协作效率评估

- 审查对象：oh-my-team（OpenCode 团队编排插件）当前 master
- 审查基线：`591f486`（`feat: complete weekly curator, model config, weekly tidy and docs index`）
- 审查日期：2026-12-11
- 范围：`packages/opencode/src/{memory-hooks,state-sync,index,learning-*,memory-store,tools,wake,bounded-output,session-latest}.ts`、`packages/core/src/memory.ts`、`.oh-my-team/agents/**`、`.oh-my-team` 运行数据、`docs/plans/final-plan-v2.md`
- 方式：只读代码 + 当前项目真实运行数据 + 本地 OpenCode API（session token、message、instructions entries）；未修改产品代码、测试或配置
- 基线：`pnpm typecheck` exit 0；`pnpm test` **73 files / 282 tests** 通过

> Token 口径：用户指定按 `chars / 4` 估算 token。中文/混合文本通常还会更高，因此本文数值应视为**保守下限估算**，不是 provider 计费值。OpenCode session token 计数来自本地 API，`input` 与 `cache.read` 按独立计数理解；如果宿主语义不同，绝对值会变化，但相对结论不变。

## 结论摘要

### 最大的 3 个 token 浪费

1. **同一份全量 state 表被重复放进 system 通知和工具结果。**
   - 当前 Chief 主会话历史中：`63` 条 `oh-my-team.state` system 通知，合计 **91,234 chars（约 22.8K tok）**；
   - `81` 个工具结果内嵌了 `# Team State`，合计 **170,772 chars（约 42.7K tok）**；
   - 两项合计 **262,006 chars（约 65.5K tok）**，且 21 次 spawn、12 次 merge、7 次 cleanup、6 次 publish 都在重复整表。
2. **记忆/技能 instruction 只追加不压缩，长会话 context 持续膨胀。**
   - Chief 主会话当前有 `55` 条 instruction entries，合计 **29,824 chars（约 7.5K tok）**；其中 agent memory 累计 **20,021 chars**、team memory 累计 **8,350 chars**，而当前文件内容只有 3,676 / 3,275 chars；
   - 一个普通 worker（backend）当前也有 **14,024 chars（约 3.5K tok）** instruction；arch/review/test 为 9.6K–13K chars；
   - 代码只 `put` 新 delta，从不 remove/compact（`memory-hooks.ts:155-291`）。
3. **唤醒按 worker 完成触发，每次唤醒都让 Chief 重新读一遍巨大的上下文。**
   - 主会话共收到 `13` 次 `[oh-my-team] Worker update`，唤醒文本只有 1,721 chars；
   - 每次唤醒后的 Chief 请求 `cache.read` 在 **301,952–637,952 tokens** 之间，13 次合计约 **5.30M cache read tokens**；uncached input 376–3,971，输出 55–276；
   - 2 秒聚合窗口（`wake.ts:5`）只能合并几乎同时完成的 worker，无法避免多数独立唤醒。

### 最大的 3 个协作堵点

1. **`team_wait` 读取一次性 state 快照，且 wake/steer 与等待并行，导致等待超时和重复处理。**
   - 实际主会话 `14` 次 wait 结果中 **6 次超时**（480s/600s），超时时 worker 仍为 `running`；
   - `team_wait` 只在开始时读一次 state（`tools.ts:917-940`），之后只轮询 `liveStatus`；它看不到等待期间由事件写入的 `blocked`/权限状态；
   - 同时 wake 以 `delivery:"steer"` 发消息（`index.ts:507-513`），可能打断 Chief 正在进行的 wait/回合，造成“先处理完成者、再继续等”的重复扫描。
2. **`team_spawn`/`team_send` 无条件使用 steer，复用正在运行的 worker 时会打断现有任务。**
   - spawn 明明计算了 `busy`（`tools.ts:775-781`），但发送时完全没用，固定 `delivery:"steer"`（`tools.ts:813-819`）；
   - send 也不检查 busy，固定 steer（`tools.ts:1601-1622`）；
   - 结果是旧任务被新提示插队、worker 可能半途改方向，产生重复工作/重复汇报，Chief 再花 token 验收。
3. **状态可见性以“全表广播 + 全表回显”实现，没有 changed-only/角色视图；完成角色永久留在表里。**
   - 每个 worker 的 state/memory instruction 都包含完整团队表；当前 6 行 state（1,453 chars）里 worktree/sessionID/agent/updatedAt 等字段占 860/1,034 个单元格字符的大部分，worker 真正需要的往往只有 `role/status/current/blocker`；
   - 已完成角色（test/backend2/backend3）仍留在 state 和每次注入中；角色越多，表越大；
   - Chief 每次 `status/publish/spawn/merge/cleanup` 都拿到整表，导致反复 `status/collect` 而不是看增量。

### 总体判断

- 空闲 LLM review 已关闭、L1 即时记忆无模型、每日 L2 每 agent 一次、curator 每周无模型——这些方向正确，**空闲 0 调用目标基本达成**。
- Prompt cache 命中率很高（7 个会话合计 `input 28,065,831`、`cache.read 779,841,408`，cache 占 prompt 总量 **96.5%**），说明 append-only 前缀缓存有效；但**缓存降低单价，不降低 context 长度和延迟**，当前主要问题是绝对上下文太大。
- 先做“压缩 state + 不再回显 + 输出截断 + wake 批处理 + 每日复盘预算”，可以在不改架构的情况下消掉大部分插件侧冗余；再做 instruction compaction 和技能目录瘦身。

## 1. 测量数据

### 1.1 当前真实文件大小

| 项目 | chars | 估算 tok | 可压缩空间（估算） | 说明 |
|---|---:|---:|---:|---|
| worker system prompt（base+team-rules+role） | 788–907 | 197–227 | ~20–35%（合并重复约束） | 6 个 worker 文件实测 |
| Chief system prompt | 1,726 | 432 | ~40%（保留流程，删解释） | `.oh-my-team/agents/chief/prompt.md` |
| team memory 渲染后 | 3,275 | 819 | ~40–55%（去重/角色相关） | 每个会话首次注入 |
| Chief agent memory 渲染后 | 3,676 | 919 | ~40–45%（上限 3K） | 当前文件 |
| 角色 agent memory | 222–976 | 56–244 | ~20–30% | backend3 最小，test 最大 |
| skills catalog 当前 | 0 | 0 | — | 所有 `skills.json` 为空 |
| skills catalog 理论上限 | 9,315 | 2,329 | ~85%（IDs/titles + top-K） | 20 条 active、按字段上限构造 |
| state 渲染（6 行） | 1,453 | 363 | ~70%（紧凑 432） | 每次 injection/工具回显 |
| state 紧凑版（role/status/current/blocker） | 432 | 108 | — | 同数据实测 |
| worker 只看自己一行 | 50 | 13 | — | 同上 |
| Chief 主会话 instruction entries | 29,824 | 7,456 | ~71%（compaction 到 snapshot） | 55 条 |
| Chief 主会话 system prompt + instructions | 31,550 | 7,888 | ~65–70% | 不含工具 schema/对话历史 |
| backend worker system + instructions | 14,918 | 3,730 | ~60% | 不含工具 schema/对话历史 |

**state 字段分解（6 行）**：worktree 350、sessionID 180、updatedAt 144、agent 121、current 104、title 65、role/status/blocker 约 70；合计单元格 1,034，剩余为 Markdown 分隔。也就是说，**约 60% 的 state 注入字符对 worker 不是必需信息**。

### 1.2 会话实际 token 计数（OpenCode API，2026-12-11T10:42Z）

| 会话 | 角色/标题 | assistant turns | input | cache.read | output | reasoning |
|---|---|---:|---:|---:|---:|---:|
| 主会话 | Chief | 490 | 16,452,880 | 193,342,208 | 171,349 | 216,954 |
| arch | Token 与协作评估 | — | 1,440,239 | 60,671,360 | 78,016 | 116,563 |
| review | 安全与稳定性评估 | — | 3,605,442 | 66,102,272 | 82,771 | 175,957 |
| backend | 性能与资源评估 | — | 4,044,635 | 329,128,704 | 220,684 | 227,649 |
| test | 独立验证 | — | 1,455,359 | 51,398,016 | 93,532 | 100,592 |
| backend2 | P3 跨设备初始化 | — | 823,649 | 73,727,360 | 111,662 | 92,807 |
| backend3 | 批次 D | — | 243,627 | 5,471,488 | 16,995 | 30,686 |
| **合计** |  |  | **28,065,831** | **779,841,408** | **775,009** | **961,208** |

- 合计 prompt 处理量（input+cache.read）约 **807.9M tokens**，cache read 占 **96.5%**。
- Chief 主会话平均每 assistant turn：**uncached input 33.6K、cache read 377K、max cache 743K**；这是长会话 + 大量工具结果/state 注入的直接体现。
- 数字随当前会话继续运行会变化；本表是审查时快照。

### 1.3 每会话 instruction entries（真实注入内容，不只是文件大小）

| 会话 | entries | 总 chars | 估算 tok | 其中 team | 其中 agent | 其中 state |
|---|---:|---:|---:|---:|---:|---:|
| Chief 主会话 | 55 | 29,824 | 7,456 | 8,350 | 20,021 | 1,453 |
| arch | 20 | 9,621 | 2,405 | — | — | 1,453 |
| review | 21 | 10,048 | 2,512 | — | — | 1,453 |
| backend | 22 | 14,024 | 3,506 | 7,656 | 4,915 | 1,453 |
| test | 23 | 13,021 | 3,255 | 7,656 | 3,912 | 1,453 |
| backend2 | 15 | 9,755 | 2,439 | — | — | 1,453 |
| backend3 | 14 | 8,213 | 2,053 | — | — | 1,453 |

结论：

- **memory 文件不是实际注入成本**：Chief agent memory 当前 3,676 chars，但累计 delta 20,021 chars；team memory 当前 3,275，累计 8,350（worker 内 7,656）。长会话中 delta 历史是文件大小的 2–5 倍。
- `state` 虽然 1,453，但在 instruction 中只有一份；真正更贵的是 system 通知和工具结果中的重复回显（见 1.4）。

### 1.4 事件、state 与工具回显（Chief 主会话全量历史）

| 项目 | 次数 | chars | 估算 tok | 说明 |
|---|---:|---:|---:|---|
| `oh-my-team.state` system 通知 | 63 | 91,234 | 22,809 | 每次事件/工具 sync 追加一条 system context |
| 工具结果内嵌 `# Team State` | 81 | 170,772 | 42,693 | spawn/merge/cleanup/publish/status 等整表返回 |
| 两者合计 | 144 | 262,006 | 65,502 | 同一个 state 的重复历史 |
| system 消息全部 | 127 | 136,371 | 34,093 | 包含 state + memory delta |
| memory/skill instruction entries | 55 | 29,824 | 7,456 | 持久 instruction，不含 system 消息 |
| tool 结果全部 | 607 calls | 870,484 | 217,621 | 包含 shell/read/websearch 等，不全是插件成本 |

state-bearing 工具结果按首行粗分：spawn 21、merge 12、cleanup 7、publish 6、send 5、status 1，其余为带状态行的变体。**每次 spawn/merge/cleanup/publish 都在对话历史中留下整张表。**

### 1.5 wake / wait 实测

- 主会话收到 **13 次** `[oh-my-team] Worker update`，wake 文本合计仅 **1,721 chars**。
- 每次 wake 后的下一条 assistant 请求：

| 指标 | 范围 |
|---|---|
| cache.read | 301,952–637,952 tokens |
| uncached input | 376–3,971 tokens |
| output | 55–276 tokens |
| reasoning | 27–1,814 tokens |

- 13 次 wake 合计约 **5.30M cache read tokens**。wake 本身文本便宜，但它触发的 Chief 回合很贵。
- 主会话 wait 结果 **14 次**，其中 **6 次超时**（480s/600s），超时时 worker 仍显示 running。至少部分属于 `team_wait` 使用旧 state 快照 + 长任务/事件并发。
- spawn/send 的 steer 消息就是任务 prompt 本身（通常数百到数千 chars，schema 无 maxLength），没有额外插件包装；真正的问题是它会打断运行中的 worker，且工具结果又回显整表。
- 重复注入有两类：① memory/skill instruction 只追加不删除；② 同一状态在 system 通知、工具结果、`SESSION_STATE.md` 三处出现。

### 1.6 每次请求的“静态地面”

按实际 instruction entries + system prompt 计算，不含工具 schema、对话历史和工具结果：

| 会话 | system prompt | instructions | 合计 chars | 估算 tok |
|---|---:|---:|---:|---:|
| Chief 主会话 | 1,726 | 29,824 | 31,550 | 7,888 |
| backend | 894 | 14,024 | 14,918 | 3,730 |
| test | 884 | 13,021 | 13,905 | 3,476 |
| review | 864 | 10,048 | 10,912 | 2,728 |
| arch | 907 | 9,621 | 10,528 | 2,632 |
| backend2 | 795 | 9,755 | 10,550 | 2,638 |
| backend3 | 788 | 8,213 | 9,001 | 2,250 |

即使没有任何对话，Chief 每轮也要重新处理约 7.9K token 的插件上下文；worker 约 2.3K–3.7K。

## 2. 每日复盘 / 维护调用频率

| 通路 | 频率 | 模型调用 | 输入/输出 |
|---|---|---|---|
| L1 `applyInstantMemory` | 每个 idle（60s 防抖），关键词命中 | **0** | 用户原话 ≤2,000 chars 写入 |
| L2 `runDailyLearning` | 每 role 每天一次；首次活动触发 | 1 次 | 当前实现 batch 文本预算 24,000 chars；无新消息跳过 |
| memory tidy | 每 scope 每周一次 + overflow 即时 | 1 次/次 tidy | 当前 entries 最多 20K + newText；ops 上限 entries/5 |
| overflow maintenance | 记忆超限时 | 0/1 次 | 归档规则；必要时 maintenance |
| curator | 每周一次（首次只写基线） | **0** | 扫描 usage/skills，归档 stale/failure/harmful |
| `learning_review` 手动 | Chief 当前无每日配额 | 1 次/调用 | 同一份 learning prompt |

实际一次 L2 复盘（`.oh-my-team/agents/chief/learning/audit/learn-20261211T101003Z-dc55-d744.json`）：

- `sessions=1, messages=99, chars=23,888, truncated=true`
- `memoryOps=4, skillOps=0`，rejected 1（`invalid-skill-id`）
- 输出 candidate 文件 **4,356 chars（约 1.1K tok）**
- 估算输入：23,888 batch + 约 3.7K 当前指令/记忆 + 模板 ≈ **27.7K chars（约 6.9K tok）**
- 与 `final-plan-v2.md` 的“输入 ≤12K、输出 ≤2K”相比：**输入约 2.3×，输出约 2.2×**。

根因：

- learning prompt 允许 **24K 对话原文**，而不是 final-plan 的 12K 事件卡；
- skill candidate 允许 **body ≤4,000** 并随 candidate 输出；final-plan 要求正文在转正时生成；
- 单次 memory ops 最多 5 条、每条 2,000 chars；实际 candidate 4.3K；
- `learning_review` 的 Chief 手动入口没有配额/冷却；worker 有 3 次/日和 60s（`learning-tools.ts:145-174`、`196-233`），Chief 不受限；
- 无新消息时 `runDailyLearning` 仍会写 `lastReviewDate`（`learning-tools.ts:418-425`），当天后续新对话不会再自动复盘；不是 token 浪费，而是学习覆盖损失。

## 3. 工具输出上限

| 工具 | 当前上限 | 实际/风险 | 估算风险 |
|---|---|---|---|
| `team_status` | 无 `clipText` | 实际 2,473 chars（状态行+整表）；20 行/长 current 可到数万 | 每次 0.6K+ tok |
| `team_spawn` | 无 `clipText` | 实际 1,671 chars；最多 20 sessions | 状态表 + 行 |
| `team_publish` | 无 `clipText` | 实际 1,473 chars；主会话 6 次 | 每调用 368 tok |
| `team_mark/send/merge/cleanup/verify` | 无 `clipText` | 都返回整表；verify issues 还无上限 | 见下 |
| `team_verify` | 无总上限；每条失败 stderr 1,000 chars | 20 roles × 50 commands × ~1,000+ | 理论 ~1M chars/250K tok |
| `team_report` | `clipText` 24,000 | 每 role diffstat ≤8K，整表 24K | 6K tok/次 |
| `team_collect` | `clipText` 24,000；默认每 role 4,000 | 默认全部 roles，最多 20K/role | 6K tok/次 |
| `learning_candidates` | 无 `clipText`；`includeBody` 最多 100 条 | 单 candidate ≤16K | 理论 1.6MB/400K tok |
| `learning_audit` | 无 `clipText`；单批 ≤128K | 实际 6.5K | 32K tok/次 |
| `memory_recall includeArchive` | 无 `clipText` | archive JSONL 可无限增长 | 无上限 |
| `memory_skill_read` | 256KiB 截断 + 边界 | 单次最多 ~64K tok | 需调用方控制 |

`report/collect` 已有 24K 上限是正向的；`status/publish/spawn/merge/cleanup/verify` 没有总上限，`learning_*`/`memory_recall` 也没有。按“每 tool 结果最大 8K chars”可作为统一预算。

## 4. 浪费清单（按影响排序）

### W1 全量 state 双写：system 通知 + 工具结果（最高）

- 证据：63 条 state system（91,234 chars）+ 81 个 state 工具结果（170,772 chars）。
- 机制：
  - `state-sync.saveAndPublish` 每次工具 sync 后把整表 `entry.put` 到所有 session（`state-sync.ts:54-72`）；
  - 工具返回又拼一遍 `markdown`（`tools.ts:518-527` 及各处 `const markdown = await sync...`）；
  - 事件 `handleEvent` 再对事件 session 注入整表（`index.ts:482-487`）。
- 影响：同一状态变化在会话历史里出现 2 次（system + tool result），且旧的 system 通知不会删除；长会话线性增长。
- 改法（低风险，先做）：
  1. 注入和工具返回使用**紧凑 state**（role/status/current/blocker），去掉 worktree/sessionID/agent/updatedAt；完整文件 `SESSION_STATE.md` 保留全字段。
  2. **工具不再回显整表**：`spawn/mark/publish/send/merge/cleanup/verify` 只返回变化摘要/状态码；需要时显式调用 `team_status`。
  3. worker 只注入自己一行 + 活跃角色摘要（50–300 chars），Chief 才拿全表。
  4. 事件注入改为“只注入变化字段”或 `status: role running→review` 一行，而不是整表。
- 预计节省：
  - state 单次 1,453→432（−70%）；worker 单行约 50（−97%）。
  - 当前主会话 144 次 state 输出可省约 **147K chars（~37K tok）**；仅移除工具回显可省约 **171K chars（~43K tok）**。
  - 每 worker 请求省约 1.4K chars（~350 tok）。

### W2 记忆/技能 instruction 只追加、不压缩

- 证据：Chief 55 entries/29,824 chars；backend 14,024；test 13,021；memory 累计是文件 2–5 倍。
- 机制：`memory-hooks.injectMemory` 每次变化只 `put` 新 key（`memory-hooks.ts:155-291`），从不 `remove`；`nextSeq` 持续增长。
- 影响：长会话每轮都携带全部历史 delta；prompt cache 让单价下降，但 context 长度/延迟增长，最终触发宿主编译/截断。
- 改法：
  1. 设阈值（建议每 session memory entries >12 或 >10K chars）触发 **compaction**：读取当前 team/agent entries，`entry.remove` 旧 memory keys，`put` 一份新 snapshot（必须有 `remove`；OpenCode client 暴露 `experimental.session.instructions.entry.remove`）。
  2. 只在安全边界 compaction（idle 后 / 新任务开始），避免每轮破坏 prefix cache。
  3. 继续保留 delta 机制，但限制单 session 历史；session 结束时清理 snapshot。
  4. 对 worker 用角色相关的 team memory 子集，避免 8K team delta 全量广播。
- 预计节省：Chief 29,824→约 8,400（当前 snapshot + state），**−71%，约 5.3K tok/请求**；backend 14,024→约 5,600，**−60%，约 2.1K tok/请求**。一次性 cache miss 可接受。

### W3 技能目录全量广播 / 全量 delta

- 当前 skills 为空，所以实际为 0；一旦 active skill 增加：
  - 20 条 active 的 catalog 约 **9,315 chars（2.3K tok）**；
  - `injectMemory` 在 `skillsHash` 变化时重新注入**整份目录 delta**（`memory-hooks.ts:227-244`），旧目录不删除；
  - 每次晋升都会让所有 session 多一份完整目录。
- 改法：
  1. 目录只注入 `id/title`（约 20×30 = 600 chars），description/path 通过 `skill_list` 或 top-K 按需；
  2. 实现 final-plan 的 top-K（K=3，≤800 chars）并在 context hook 按最新任务匹配；
  3. skill delta 只追加新增/变更条目，不重发全量；`entry.remove` 旧目录；
  4. 团队 skill P4 不要直接全量广播给所有 worker。
- 预计节省：active 20 条时每请求 ~8.7K chars（~2.2K tok）；20 次晋升可避免约 186K chars（~46K tok）历史膨胀。

### W4 每日复盘超出 v2 预算

- 实际：输入 23,888 batch chars + 约 3.7K 固定 ≈ 27.7K chars（~6.9K tok）；输出 candidate 4,356 chars（~1.1K tok）。
- final-plan：≤12K 输入、≤2K 输出。
- 改法：
  1. 采集改成“事件卡”：任务、commit、测试结果、错误、用户纠正，≤12K；不送完整聊天（现在 `learning-cursor` 直接把 24K 对话拼入 prompt）。
  2. memory ops ≤5 条且每条 ≤500 chars（按需再扩展）；skill candidate 只输出 title/description/trigger/摘要，body 在 promote 时生成。
  3. Chief 手动 `learning_review` 也加每日/冷却配额（worker 已有，Chief 当前无限）。
  4. 无新消息不写 `lastReviewDate`，让当天后续新对话仍可自动复盘。
- 预计节省：每次复盘输入约 −3.9K tok、输出约 −0.6K tok；每 agent 每天一次，手动调用另计。

### W5 工具输出过大/无界

- `verify` 无总上限；`status/publish/spawn/merge/cleanup` 无 clip；`learning_candidates/audit` 无 clip；`memory_recall` archive 无界。
- 改法：
  - 统一 `clipText` 到 4K/8K；`verify` 只返回失败角色、失败数、首条错误，完整日志写文件；
  - `status` 默认只返回活跃/changed 角色，完整表可选；
  - `publish` 返回 `published + path + stateHash`，不返回表；
  - `learning_candidates` 默认元数据，`includeBody` 单次最多 1–2 条/4K；`learning_audit` 返回摘要，完整批按需；
  - `memory_recall` 分页/条目上限。
- 预计节省：`collect/report` 24K→4K（−5K tok/次）；`status` 2.5K→0.6K；`publish` 1.47K→0.1K；`verify` 从潜在数十万降到 4K。

### W6 wake 逐 worker 触发

- 证据：13 次 wake；每次后续 Chief 请求 cache.read 302K–638K；合计 5.3M cache read。
- 改法：
  1. 将 wake 聚合窗口从 2s 提升到 15–30s；或在 spawn 时记录本轮 worker 集合，全部进入 `review/blocked/done` 后才唤醒一次；
  2. Chief 正在 `team_wait` 时不发 wake（等待结束统一返回）；
  3. wake 使用 `delivery:"queue"` 而不是 steer（或只在 Chief idle 时 steer），避免打断；
  4. 文本只保留“哪些角色完成/阻塞 + 下一步”，并提示“在 wait 中则无需处理”。
- 预计节省：13→3 次唤醒，约少 10 次 Chief 回合（~4M cache read、~5K output/reasoning），同时减少状态扫描/collect 调用。

### W7 系统 prompt 可小幅压缩

- worker 788–907 chars；Chief 1,726 chars；其中 base/team-rules/role 有重复的“不创建子会话/不修改状态”等约束。
- 改法：合并重复约束，Chief 保留决策流程但去掉冗长解释；目标 worker ~600、Chief ~1,000 chars。
- 预计节省：worker ~200–300 chars/请求（50–75 tok），Chief ~700 chars（175 tok）。低优先级，但影响所有请求。

## 5. 协作效率与流程堵点

### 5.1 Chief 流程表

| 阶段 | 当前行为 | 堵点/浪费 | 建议 |
|---|---|---|---|
| 派活 | `team_spawn` 创建/复用会话，返回整表；固定 steer | busy 计算不用；运行中 worker 被插队；整表回显 | busy→queue，新增显式 `interrupt`；返回 sessionID/角色摘要；batch spawn |
| 等待 | `team_wait` 开始读一次 state，之后轮询 live | 6/14 超时；等待中状态变化不可见；wake 可能打断 | 每 poll 重读 state；任一 blocked 提前返回；wait 期间抑制 wake；默认超时缩短 |
| 唤醒 | 2s 聚合，steer 给 Chief | 13 次 wake/5.3M cache read；提示“do not wait”诱导逐完成处理 | 15–30s 或全轮结束唤醒；wait 中不唤醒；消息含完成集合+建议等待剩余 |
| 插话 | `team_send` 固定 steer，返回整表 | 打断运行中任务；无 busy 语义 | busy→queue；只返回 accepted/queued；`interrupt:true` 显式 |
| 验收 | `team_verify` 返回整表+所有 issues；`collect` 默认全角色 | 输出无界；重复扫描已完成角色 | 只返回失败摘要；`collect` 默认 running/review；`roles` 必填或 changedOnly |
| 合并 | `team_merge` 返回整表 | 12 次 merge 回显；状态表重复 | 返回合并 commit/角色摘要，不返回表 |
| 清理 | `team_cleanup` 返回整表；done 角色永久保留 | 7 次 cleanup 回显；state 只增不减 | 返回清理摘要；done 角色加 `archivedAt` 或从注入表隐藏 |
| 汇报 | `team_report` 24K + 最终总结 | 一次大输出后模型再总结，双倍 token | 报告写 `docs/reports/*.md`，工具只返回路径+关键指标；用户按需读 |

### 5.2 Worker 状态可见性/消息重复

- 正向：state 事件、wake、`team_status` 三层可见；`notifiedStatus` 有去重；worker 能收到完整状态。
- 问题：
  - worker 每轮都看到完整 team 表（1.45K chars）和 team memory delta，信息过载；
  - 同一状态在 system 通知、工具结果、`SESSION_STATE.md` 三处重复；
  - wake 文本“do not wait for more workers”会鼓励 Chief 在只完成一个 worker 时立即行动，增加 status/collect 轮次。
- 改法：worker 只注入 own row + 活跃角色摘要；状态变化用一行 delta；wake 文本改为“本轮 X/Y 完成，建议等剩余或明确只处理已完成项”。

### 5.3 跨设备交接

- 当前设计基本正确：`/team-init` 显式创建/绑定角色会话（P3），state/session 本地，schedule/candidates/audit 随项目，queue 本地。
- 风险：
  - 交接时旧设备的运行中 worker 不会被迁移；用户必须等 idle（文档已说明）；
  - 旧 `managerSessionID`/cursor 在新设备不可用，wake 只在本设备有效；
  - schedule 的 `lastReviewDate` 可避免重复复盘，但双设备同时离线复盘会各跑一次（内容寻址 candidate 可去重）。
- 建议：在 `/team-init` 输出“本地绑定/复用数量 + 未完成旧会话不可迁移”的短提示；跨设备交接清单加入“等待全部 worker 完成、不要把 queue/state 复制过去”。

### 5.4 角色覆盖与状态增长

- 实际 state 6 行中有 3 个已完成/历史角色（test、backend2、backend3），仍参与每次注入和工具回显；`cleanup` 保留会话是设计约束。
- 风险：长项目会不断累积 role（backend2/3/…），state 表、worker 注入和 status 输出线性增长；spawn 上限 20 sessions，但命名/保留没有归档层。
- 建议：
  - state 增加 `archivedAt`/`active` 语义：done + cleanup 后从默认注入/状态表隐藏，保留在 `state.json` 供审计；
  - 注入表只显示 active + 最近 N 个完成角色；
  - 对同角色并行任务，用 `role` + `taskID` 命名或复用同一 session 队列，避免无限新增 role。

## 6. 预期节省汇总

| 改动 | 当前 | 目标 | 预计节省 | 置信度 |
|---|---:|---:|---:|---|
| 紧凑 state + 去 worktree/sessionID/agent/updatedAt | 1,453 | 432 | 1,021 chars（255 tok）/次；当前历史约 −37K tok | 高 |
| 工具不再回显整表 | 1,453/次 | ~50–100/次 | 当前历史约 −43K tok | 高 |
| worker 只看 own row | 1,453 | ~50 | ~1.4K chars（350 tok）/worker 请求 | 高 |
| instruction compaction（`entry.remove` + snapshot） | Chief 29,824; worker 14,024 | ~8.4K; ~5.6K | Chief −5.3K tok/请求；worker −2.1K | 中（需处理 cache） |
| skills 目录瘦身/top-K | 9,315（未来） | ~1.4K | ~2K tok/请求；每次晋升少 ~8K chars | 中 |
| wake 批处理 | 13 次/会话 | 3 次 | ~4M cache read + ~5K output | 中 |
| 每日复盘预算 | 27.7K in / 4.36K out | 12K / 2K | ~4.5K tok/次/agent | 高 |
| 工具输出统一上限 | 24K/无界 | 4–8K | collect/report −5K tok/次；verify 可降数量级 | 高 |
| system prompt 压缩 | 788–1,726 | 600–1,000 | 50–175 tok/请求 | 低但稳定 |

注意：这些节省有重叠（例如 state 紧凑化与不再回显不能同时重复计算），上表是**分项上限**；落地时按“state + 工具输出”先拿低风险收益，再做 compaction/cache 权衡。

## 7. 实施优先级

### P0（1–2 天，低风险，先拿收益）

1. `team_status`/`publish`/`spawn`/`send`/`mark`/`merge`/`cleanup` 返回变化摘要，不回显整表；`publish` 只返回 path/hash。
2. 注入 state 改成紧凑表；worker 只注入 own row + 活跃角色；完整表保留在 `SESSION_STATE.md`。
3. `team_verify`、`team_collect`、`team_report`、`learning_candidates`、`learning_audit`、`memory_recall` 统一 `clipText`，默认 4–8K；verify 只回失败摘要。
4. wake 窗口 15–30s（或全轮结束），wait 中不 wake；wake 用 queue/不打断。
5. 每日复盘输入 12K、输出 2K；skill body 延迟到 promote；Chief 手动 before/after 配额。

### P1（结构性，影响最大）

6. instruction compaction：阈值 + `instructions.entry.remove` + 新 snapshot；安全边界触发。
7. skills 目录只保留 IDs/titles + top-K hint；skill delta 不重发全量。
8. `team_wait` 每次 poll 重读 state，blocked 提前返回；`team_collect` 默认 active/changed，roles 可选必填。
9. 角色归档/状态表 active 过滤，避免 done 角色永久膨胀。

### P2（体验/长期）

10. 报告写文件，工具返回路径；跨设备交接提示；prompt 压缩；worker 自己的 stale/heartbeat 摘要。
11. 用 `learning-report` 输出每日复盘输入/输出 chars、state 注入 chars、wake 次数，形成持续预算观测。

## 8. 未验证与风险

1. **chars/4 只是估算**：中文 token 比 4 chars/token 更密，实际 token 可能更高；本文所有 token 数都标注为估算。
2. **OpenCode token 计数语义**：`tokens.input`、`cache.read`、`cache.write` 的累计/去重口径需 provider 文档或账单确认；本文按 input 与 cache.read 独立相加理解。
3. **instruction entry 生命周期**：`entry.remove` 是 experimental API；compaction 对 prefix cache 的影响、宿主是否保留旧 system 消息需 live 验证。
4. **wake/steer 行为**：`delivery:"steer"` 是否真的打断正在执行的 `team_wait`/工具调用未在真实 host 复现；代码上存在风险。
5. **wait 超时原因**：6/14 超时既有旧 state 快照因素，也可能包含任务确实执行 8–10 分钟；需要按角色/任务类型拆分统计。
6. **样本偏差**：当前主会话 735 条消息包含一天开发过程，shell/read 输出不是插件开销；本文只把 state/memory/wake 归因给插件。
7. **跨设备/多进程**：未做双设备同时 handoff、两 server 同 checkout E2E；schedule/queue 的并发规则只在单进程验证。
8. **节省估算有重叠**：state 紧凑化、去回显、worker 视图、memory compaction 相互影响；上线后应用 `learning-report` 重新测量。

## 附录：可复核命令

```text
# 文件大小（chars；注意 wc -m 是字符数，不是字节）
wc -m .oh-my-team/SESSION_STATE.md .oh-my-team/memory/team.md \
  .oh-my-team/agents/*/memory.md .oh-my-team/agents/*/prompt.md \
  .oh-my-team/agents/chief/learning/candidates/*.json \
  .oh-my-team/agents/chief/learning/audit/*.json

# instruction entries（实际注入）
opencode api get "/api/experimental/session/<sessionID>/instructions/entries"

# session token 计数
opencode api get "/api/session/<sessionID>"

# 会话消息/工具结果扫描（limit 最大 100，用 cursor 翻页）
opencode api get "/api/session/<sessionID>/message?limit=100"
```

关键代码位置：

- state 整表注入：`packages/opencode/src/state-sync.ts:54-72`
- 工具 sync 返回整表：`packages/opencode/src/tools.ts:518-527`、`753-770`、`900-906`、`1207-1225`、`1337-1355`、`1446-1465`、`1701-1710`
- 事件 state 注入：`packages/opencode/src/index.ts:482-487`
- wake steer/2s 窗口：`packages/opencode/src/index.ts:507-513`、`packages/opencode/src/wake.ts:5`
- memory 只追加：`packages/opencode/src/memory-hooks.ts:155-291`
- 团队 memory 广播到所有 session：`packages/opencode/src/memory-hooks.ts:393-414`
- 每日 review 预算：`packages/opencode/src/learning-store.ts:17-27`、`packages/opencode/src/learning-cursor.ts:179-338`
- learning 输出上限：`packages/opencode/src/learning-extract.ts:40-52`、`178-214`、`555-576`
- 工具输出上限：`packages/opencode/src/bounded-output.ts:3-6`
- collect/report 截断：`packages/opencode/src/tools.ts:1037-1057`、`1077-1124`
- wait 快照：`packages/opencode/src/tools.ts:917-981`
- spawn busy 未使用：`packages/opencode/src/tools.ts:775-819`
