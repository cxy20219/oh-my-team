# Token、性能与缓存效率审计 v3

- 审查对象：oh-my-team 当前 master `323eb9d`（`merge test (learning apply and retry verification)`）
- 审查分支：`team/audit-v3-token`
- 审查日期：2026-12-11
- 方式：只读代码 + 当前项目真实运行数据 + 本地 OpenCode API（session token、instructions entries、message 历史）+ 临时 fake Ctx 探针（已删除，未提交）
- 范围：`packages/opencode/src/{memory-hooks,memory-store,state-sync,index,learning-*,memory-tools,tools,wake,bounded-output,session-latest,prompts}.ts`、`packages/core/src/{state,memory}.ts`、`.oh-my-team` 运行数据
- 边界：只新增本报告；不修改产品代码、测试或运行时文件；不 push

> 口径：token 估算按用户指定的 `chars / 4`。中文/混合文本通常更密，数值应视为**保守下限**，不是 provider 计费值。OpenCode `tokens.input` 与 `tokens.cache.read` 按独立计数理解；绝对值会随宿主语义变化，但相对结论可用。**当前会话与旧审计不是同一个任务，不能做严格 A/B。**

## 结论摘要

### 当前最大的 3 个 token 浪费

1. **长会话历史重读，而不是插件 instruction。**
   - 7 个相关 session 合计 `input 55.0M`、`cache.read 1,549.1M`，cache 占 prompt 总量 **96.6%**；其中 Chief 主会话 `cache.read 364.8M`、`input 26.7M`（cache 93.2%）。
   - 最近 50 条消息窗口内，每个 assistant 请求平均 cache read：Chief **425K**、worker **305–709K**，最大 **848K**。插件自有 instruction 只有 7.1–16.0K chars（约 1.8–4.0K tok），不到单次 context 的 **1–2%**。
   - 结论：继续压 instruction 的绝对收益有限；真正的成本是宿主持久化历史。插件能做的是减少**新增长**：降低工具输出、减少 wake 回合、在任务边界轮换/压缩 session。
2. **worker 工具输出是最大的可控历史增量。**
   - 最近 50 条消息窗口：review 工具输出 **292.0K chars**（62 次调用，shell 单次最大 18.3K）、arch **145.1K**（57 次，最大 19.4K）、verify **59.1K**。这些输出会进入历史，并在后续每个 turn 被重复读取。
   - 当前插件自有的 `collect/report/verify/status` 已截断到 6K/12K/8K/12K；主要增量来自宿主 `shell/read`（不是插件），但插件可以通过 worker prompt 输出纪律和更低的总预算间接约束。
3. **state 通知与 memory instruction 仍在“重复写、重复注入”。**
   - Chief 当前 instruction **16,010 chars**（team 6,780 + agent 7,750 + state 1,480）；worker 7,073–11,645 chars，其中 team memory 5.2–6.8K、state 125–213。
   - 最近 50 条 Chief 消息里仍有 **4 条 `oh-my-team.state` system 通知**，合计约 **6.4K chars**；其中两条相隔 **4.4 秒**（`14:28:26` / `14:28:31`），内容几乎相同，符合同一轮 `team_spawn` 多次 sync 的重复 put。旧历史中的同类通知不会因 key 覆盖而消失。
   - state 渲染包含 `Updated:` 和每行 `updatedAt`；`saveAndPublish` 对 caller 无条件 `put`，即使值未变。这既制造重复 system 消息，也使 STATE_KEY 持续 churn。
   - memory snapshot 使用字母 key（`oh-my-team.memory.team.snapshot`），数字 delta key 按字典序排在它**前面**；每次新 delta 都插入到 snapshot 之前，破坏 append-only 前缀缓存；skills catalog delta 又不在 compaction 统计范围内，可能无界累积。

### 总体判断

- 旧审计中的主要浪费已经大部分修复：state 双写/工具整表回显、wake 2s、wait、collect/report 无界等。**不应重复报告这些已修项。**
- 当前插件侧稳态开销很轻：`injectMemory` 无变化路径实测 **p50 0.64ms / p95 1.98ms**，且 0 次 put；`saveAndPublish` 只在 caller/变化 session 上写。性能不是主要问题。
- 当前最值得做的不是继续压 system prompt，而是：
  1. 修 state 重复 put（立刻减少历史和 cache churn）；
  2. 修 memory snapshot key 顺序 + skills delta 生命周期（防止未来无界）；
  3. 给 `skill_read` / `learning_candidates` / `audit` / `memory_recall` 加统一预算（防止单次 16–64K token 尖峰）；
  4. 降低 team 工具输出上限、增大 wake 聚合窗口；
  5. 在任务边界做 session 轮换/压缩，处理宿主历史。

## 1. 基线与测量

### 1.1 基线命令

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm test` | **86 files / 376 tests passed**，0 failed；首次 9.53s，预热复跑 6.35s |
| `pnpm lint` | `lint: ok (4 rules, 2 files)` |
| `node scripts/validate-skills.mjs --root .oh-my-team --strict` | `skills: 7, errors: 0, warnings: 0` |
| `node scripts/prompts-sync.mjs --check` | `prompts: check ok (7 file(s), 2 preserved, 0 skipped)` |

测试套件中较慢的卡片：`perf-output.test.ts` 1.57s 单测、`perf-git-evidence.test.ts` 1.06s/0.85s、`perf-cache.test.ts` 0.73s、`wake-on-done.test.ts` 0.71s。86 个文件各自 spawn worker（Vitest 提示 isolate 启动约 1.37–1.92s 可省），首次 9.53s、预热复跑 6.35s；优化属 P3。

### 1.2 当前 session token（OpenCode API 快照）

| 会话 | 角色 | input | cache.read | output | reasoning | cache 占比 |
|---|---|---:|---:|---:|---:|---:|
| 主会话 | Chief | 26,706,353 | 364,847,360 | 274,887 | 374,132 | **93.18%** |
| 审计 v3 | arch | 5,694,232 | 207,883,648 | 176,618 | 228,693 | 97.33% |
| 审计 v3 | review | 4,598,178 | 89,275,392 | 103,884 | 218,889 | 95.10% |
| Memory apply | backend2 | 8,945,137 | 566,233,984 | 393,137 | 459,738 | **98.44%** |
| Apply 验证 | test | 3,817,534 | 131,916,672 | 149,596 | 149,141 | 97.19% |
| 通知重试 | backend2 | 2,732,425 | 139,357,824 | 155,125 | 126,680 | 98.08% |
| Prompt sync | backend3 | 2,528,016 | 49,547,776 | 66,795 | 99,833 | 95.15% |
| **合计** |  | **55,021,875** | **1,549,062,656** | **1,320,042** | **1,657,106** | **96.57%** |

- prompt 总量约 **1.604B tokens**，cache 占 96.57%，与旧审计的 96.5% 基本一致；cache 策略没有退化，也没有更多可挤的“命中率”空间。
- Chief 的 26.7M uncached input 明显高于其它 session（93.18%），主要来自长历史中的 cache miss/模型/上下文变化；不是单一插件行为，不能据此归因。

### 1.3 最近 50 条消息的每请求上下文

对每个 session 的 `/api/session/:id/message` 最近 50 条消息，汇总 assistant `tokens.cache.read`：

| 会话 | assistant 消息数 | 平均 cache.read | 最大 cache.read |
|---|---:|---:|---:|
| Chief | 37 | 424,804 | 463,616 |
| arch | 38 | 604,089 | 847,744 |
| review | 40 | 618,986 | 848,384 |
| backend2 | 37 | 709,286 | 766,208 |
| test | 43 | 637,946 | 678,656 |
| backend2（重试） | 43 | 494,527 | 519,424 |
| backend3 | 38 | 304,916 | 346,624 |

**关键比例**：Chief 当前 instruction 16,010 chars ≈ 4.0K tok，占最近平均 425K cache read 的 **0.94%**；worker 7.1–11.6K chars ≈ 1.8–2.9K tok，占 305–709K 的 **0.3–0.8%**。因此“再压 instruction”不能解决主要 token 成本。

### 1.4 当前 instruction entries（真实注入）

| 会话 | 角色 | entries | 总 chars | team（snapshot+delta） | agent（snapshot+delta） | skills | state |
|---|---|---:|---:|---:|---:|---:|---:|
| 主会话 | Chief | 16 | 16,010 | 6,780（1+7） | 7,750（1+6） | 0 | 1,480 |
| 审计 v3 | arch | 13 | 8,637 | 6,797（1+8） | 1,697（1+2） | 0 | 143 |
| 审计 v3 | review | 8 | 7,645 | 5,798（1+3） | 930（1+0） | 774（0+2） | 143 |
| Memory apply | backend2 | 16 | 11,645 | 6,797（1+8） | 3,841（1+3） | 794（0+2） | 213 |
| Apply 验证 | test | 14 | 10,426 | 6,797（1+8） | 3,497（1+3） | 0 | 132 |
| 通知重试 | backend2 | 7 | 7,730 | 5,205（1+2） | 474（1+0） | 1,892（0+2） | 159 |
| Prompt sync | backend3 | 7 | 7,073 | 5,205（1+2） | 957（1+0） | 786（0+2） | 125 |
| **合计** |  | **81** | **69,166** | **43,379** | **19,146** | **4,246** | **2,395** |

- 平均每 session 9,881 chars（约 2.5K tok）；范围 7,073–16,010 chars。
- team memory 几乎被每个 worker 全量挂载（5.2–6.8K chars）；它对所有角色是否都必要，值得后续做“角色相关子集”，但当前单项收益不大。
- 快照 `MemorySnapshot.compaction` 在 7 个 session 中**全部为 none**；Chief 16.0K < 20K、worker 7.1–11.6K < 12K，尚未触发 compaction。

### 1.5 最近 50 条消息的工具输出

| 会话 | 工具调用 | 总输出 chars | 最大单次 | 主要来源 |
|---|---:|---:|---:|---|
| Chief | 38 | 26,627 | 6,818 | shell、execute、edit |
| arch | 57 | 145,130 | 19,388 | shell 106.4K（43 次）、read 38.2K |
| review | 62 | 291,980 | 18,306 | shell 225.1K（52 次）、read 66.8K |
| backend2 | 34 | 43,599 | 14,693 | shell 42.9K（24 次） |
| test | 41 | 59,128 | 10,150 | shell 58.8K（37 次） |
| backend2（重试） | 42 | 20,169 | 2,656 | read 9.8K、shell 9.4K |
| backend3 | 36 | 36,235 | 5,645 | shell 28.8K、read 4.7K、execute 2.3K |

- 这些是**最近 50 条窗口**，不是全历史；真实会话更长，累计影响高于此表。
- 最大单次输出集中在 `shell`（源码批量读取/多文件 cat）和 `read`，不是 team 工具；team 工具结果已被 `renderStateSummary` 压到几十字符。
- 旧审计的“全表工具回显”在新任务窗口中已基本消失；最近 50 条 Chief 中没有 state-bearing 工具结果，只有 4 条 state system 通知（见 W3）。

### 1.6 插件静态地面

| 项目 | chars | 说明 |
|---|---:|---|
| worker system prompt（base 833 + rules 309 + role 178–224） | 1,320–1,366 | 运行项目实测 |
| Chief system prompt | 2,145 | `CHIEF_SYSTEM` |
| 32 个插件工具 description + input schema | 10,947 | `tools.ts` 18 + memory 10 + learning 16，合计去重后 32 |
| 当前 instruction entries | 7,073–16,010 | 见 1.4 |
| **静态合计** | **约 19–29K** | 约 4.8–7.3K tok，仍不到单次 context 的 2% |

工具 schema 中最大的是 `spawn`（1,299 chars）、`candidate`（1,229）、`plan`（1,196）；即使全部压缩，收益也只是百 token 级，P3。

## 2. 已修复 / 不再重复的项

| 旧问题 | 当前状态 | 证据 |
|---|---|---|
| state 双写：system + 工具结果整表 | 工具结果改 `renderStateSummary`（约 39 chars）；worker state 改 role-local | `state-sync.ts:103-142`、`tools.ts:508-523`、`core/state.ts:325-335` |
| state 全量广播所有 session | 只写 caller + status/current/blocker 变化的 session | `state-sync.ts:71-91` |
| worker 每轮 1.4K state instruction | 143/132/125/159/213 chars | 见 1.4 |
| memory 只追加不压缩 | 已实现 `maybeCompactMemory`，阈值 worker 12K/30、Chief 20K/30 | `memory-hooks.ts:227-525`、`docs/audits/audit-compaction-2026-12.md` |
| wake 2s 逐 worker | 15s 聚合，文本短 | `wake.ts:5,50-58` |
| team_wait 阻塞 | 已移除，完成用 wake | 工具目录、`state-sync` 调用 |
| collect/report/verify/status 无界 | 6K/12K/8K/12K 默认截断 | `tools.ts:258-261,1068,1129` |
| skills 全量广播给所有 worker | 只注入本角色 `skills.json` | `memory-hooks.ts:548-560`、`memory-store.ts:1062-1064` |
| 技能包无校验 | `skills:validate --strict` 通过（7 技能） | 基线命令 |

这些改动应保留；本报告只列当前仍存在或新暴露的问题。

## 3. 浪费清单

### W1 长会话历史重读（最大，但主要不在插件侧）

- 证据：合计 1.549B cache read；Chief 平均每请求 425K、worker 305–709K；单次最大 848K。
- 机制：每个 turn 都会重读完整对话历史；插件 instruction 的 4K tok 只占 1%。会话越长，历史项越多；wake 每次都会强制一个 Chief turn。
- 可控部分：
  - 2 次最近 wake 后 assistant 的 cache.read 分别为 **454,912 / 439,424**，即约 **0.9M** 只为处理“某个 worker 完成”；
  - 工具输出（见 W2）和 state 通知（W3）是历史中可避免的新增项。
- 建议：任务边界轮换 session 或使用宿主编译/摘要；不要只靠 instruction compaction。

### W2 worker 工具输出累积

- 证据：review 最近 50 条 292K chars、arch 145K、test 59K；shell 单次最大 18–19K，read 单次最大 12.8K。
- 机制：宿主 `shell/read` 输出直接进入消息历史，后续每个 turn 重复读取；大文件批量 `cat/nl/sed` 尤其明显。
- 当前插件预算：全局 `TOOL_OUTPUT_MAX_CHARS=24K`，collect 6K、report 12K、verify 8K、status full 12K；对宿主 shell 无约束。
- 建议：worker prompt 增加输出纪律（按需 `rg`、`sed -n` 小窗口、测试 `--reporter=dot`/`--silent`、大日志写文件后只读尾部）；团队工具统一降到 4–8K；perf/大输出场景默认只回摘要。
- 预期：大型工具输出场景减少 20–40% 历史增量；每减少 1K chars 会在后续数十 turn 中反复受益。

### W3 state 通知与 memory instruction 的重复/churn

**3a. state 重复 put + 易变时间戳**

- `renderSessionState` 包含 `Updated: state.updatedAt` 和每行 `updatedAt`（`core/state.ts:254-281`）。
- `saveAndPublish` 对 caller 无条件 `put`（`state-sync.ts:128-141`），即使 `update=false`；spawn 结束前还会再 sync 一次。
- 最近 50 条 Chief 有 4 条 state system 通知，约 6.4K chars；两条相隔 4.4 秒，内容几乎相同。旧审计记录的主会话历史还有 79 条/116K chars，仍在上下文中。
- 影响：每个 task 约多 2–3 条 × 1.5K chars；更重要的是每次 put 让 STATE_KEY 变化，破坏 prompt cache 尾部。
- 修复：渲染 instruction 时去掉 `Updated`/每行 `updatedAt`（完整表继续写 `SESSION_STATE.md`）；`saveAndPublish` 复用 `putStateInstructionIfChanged`；spawn 的多次 sync 合并为一次最终 publish。
- 预期：当前最近窗口 4→1–2 条，节省约 3–4.5K chars/task；后续不再增长；state 内容稳定后，尾部 cache 不再因时间戳变化。

**3b. snapshot key 顺序破坏 append-only**

- 实测主会话 key 顺序：`oh-my-team.memory.0000000068...` … `0000000080...`，然后 `oh-my-team.memory.agent.chief.snapshot`、`oh-my-team.memory.team.snapshot`，最后 `oh-my-team.state`。
- `memoryKey` 生成数字 key（`memory-hooks.ts:150-152`），`memoryCompactionKeys` 生成字母 key（`memory-hooks.ts:186-192`）；按字典序，所有新数字 delta 都排在字母 snapshot **之前**。
- 影响：每次 memory 变化，新 delta 插入到 snapshot 之前，snapshot（4.7K）+ agent snapshot（3.2K）+ state（1.5K）约 **9.4K chars（约 2.4K tok）** 的尾部缓存被重排/失效；频繁 memory 写入会重复发生。
- 修复：compaction 的 snapshot 使用**数字 key**（例如 `seq = maxSequence + 1` 或低序号 `0000000000`），保证 snapshot 之后的新 delta 继续向后追加；一次性迁移后在任务边界写。
- 预期：每次 memory delta 少约 2.4K tok 的尾部失效；当前主会话 7 个 team delta + 6 个 agent delta，估计可避免约 15–25K tok 的重复读。

### W4 skills catalog delta 不参与 compaction

- `isTeamAgentMemoryKey` 只匹配 `.team.` / `.agent.`（`memory-hooks.ts:195-200`）；skills key 形如 `oh-my-team.memory.<seq>.skills.<role>.delta`，不在统计/删除范围。
- `renderSkillCatalog` 上限 12K chars（`core/memory.ts:12`）；每次 `skillsHash` 变化都会重新注入**整份目录**（`memory-hooks.ts:609-626`），旧目录不删除。
- 当前实际：4 个挂载技能的 session 共 4,246 chars（774–1,892），很小；但长期每次晋升都会新增一份最多 12K 的目录，且永不回收。
- 最坏情况：10 次晋升 × 12K = 120K chars/session（约 30K tok），4 个 session 合计约 120K tok，远超其它 instruction 项。
- 修复：把 skills 纳入 compaction 预算；或改为固定 key 覆盖（只保留最新目录）；目录只需 `id/title`，`description/path` 通过 `skill_list` 按需读取。
- 预期：长期上限从无界压到 ≤12K/session；当前无立即节省。

### W5 单次读取/候选/审计输出无统一上限

| 路径 | 当前上限 | 潜在单次注入 |
|---|---:|---:|
| `skill_read`（含 references/scripts/assets） | 256 KiB | 约 64K tok |
| `learning_candidates includeBody` | 单 candidate 64KB × 最多 100 条 | 理论 6.4MB |
| `learning_audit batch` | 128KB | 约 32K tok |
| `memory_recall includeArchive` | archive 无显式上限 | 取决于历史归档量 |

- 当前实际资源很小（最大 references 1.5KB、SKILL.md ≤1.2KB），所以现在没有发生；但一次误读大文件就会把 16–64K token 写进历史，并在后续每个 turn 重读，属于高杠杆风险。
- 修复：`skill_read` 默认 8–16K chars，资源文件给 `path` + 行号提示，让模型按需分段读；`learning_candidates includeBody` 仅允许 1–2 条且总 8K；audit batch 16–32K；`memory_recall` archive 8K 或分页。
- 预期：把最坏单次尖峰从 64K tok 降到 2–4K tok。

### W6 wake 仍按“每次完成”触发

- 15s 窗口只合并几乎同时完成的 worker；最近 2 次 wake 分别对应 test、backend2 完成，说明顺序完成仍会各触发一次 Chief turn。
- 每次 wake 后 assistant cache.read 约 440–455K；两次约 **0.9M**。wake 文本虽短，但 Chief 需要重读完整上下文。
- 修复：60s 窗口或“本轮所有 running worker 都结束/阻塞后只唤醒一次”；blocked 仍可立即唤醒；或在 Chief 明确 idle 时才 steer。
- 预期：当前样本 2→1 次，省约 0.45M cache read/task；代价是完成响应延迟增加。

### W7 热路径与效率（低影响，已实测）

- `injectMemory` 无变化路径：200 次临时项目探针 p50 **0.64ms**、p95 **1.98ms**，0 次 put；每次 context hook 约 7 次文件读（pending、team、revisions、agent、revisions、skills.json、snapshot）+ 3 次 SHA1。收益最多是省几次 IO，P3。
- `saveAndPublish` 每次 sync 都 `publishSessionState` 写 `SESSION_STATE.md`，即使无变化；属小 IO，不是 token 问题。
- `learning-notify` 2s 窗口、一次批量写 state 文件；当前未发现持续写放大。
- `prompts sync` 只在初始化/检查时跑，不在请求热路径。
- 测试套件 86 files/376 tests，首次 9.53s、预热 6.35s；perf 测试占约 5.5s，建议拆 `test:perf` 或共享 fixture，P3。

## 4. 可执行修复项（按收益/成本排序）

> 当前无 P0（安全类由 review 另报）。以下均为只读审计建议，不在本分支实现。

| 优先级 | 修复 | 关键位置 | 预期收益 | 风险/成本 |
|---|---|---|---|---|
| **P1** | state instruction 去时间戳 + 只在变化时 put + spawn 合并 sync | `core/state.ts:254-281`；`state-sync.ts:103-142`；`tools.ts:549-566`、`619-900` | 每 task 少 2–3 条×1.5K chars；STATE_KEY 稳定，减少 cache 尾部失效 | 低；需保留 `SESSION_STATE.md` 完整表 |
| **P1** | memory snapshot 改数字 key，保持 append-only | `memory-hooks.ts:150-152,186-192,537-661` | 每次 delta 少约 2.4K tok 尾部失效；当前主会话可省 15–25K tok | 中；需一次迁移/验证 key 顺序 |
| **P1** | skills catalog 纳入 compaction 或固定 key 覆盖 | `memory-hooks.ts:195-200,609-626`；`core/memory.ts:12` | 长期上限 12K/session，避免潜在 120K chars/session | 中；注意压缩时保留最新目录 |
| **P1** | `skill_read` / `learning_candidates` / `audit` / `memory_recall` 统一预算 | `memory-store.ts:176,1088-1108`；`memory-tools.ts:230-236,358-394`；`learning-store.ts:25-27`；`learning-tools.ts:1056-1072` | 防 16–64K tok 单次尖峰；每 session 最多多 2–8K tok | 低；需给模型可发现的截断提示 |
| **P2** | team 工具输出统一降到 4–8K；worker prompt 加输出纪律 | `bounded-output.ts:3`；`tools.ts:258-261,1068,1129`；`prompts.ts` | 大输出场景减 20–40% 历史增量 | 低；可能多轮读取 |
| **P2** | wake 窗口 15s→60s 或“全轮结束”聚合 | `wake.ts:5,50-58` | 每避免一次 wake 省约 0.45M cache read | 中；延迟增加，需产品取舍 |
| **P2** | Chief memory compaction 阈值 20K→12K，任务边界触发 | `memory-hooks.ts:180-184` | 当前 16.0K→约 12K（当前文件已增长），约 −1K tok/请求 | 中；一次 cache miss，需 idle/remove |
| **P2** | 每日复盘输入 24K→12K、memory 20K→8K | `learning-store.ts:21-23`；`learning-extract.ts:181-215` | 每角色每天约 −3–5K tok | 低；可能漏长会话细节 |
| **P3** | instruction 热路径按 revision/skillsHash 缓存，减少 7 次读/3 次 hash | `memory-hooks.ts:537-560` | 0.2–0.5ms/请求；IO 减半 | 低；需失效处理 |
| **P3** | 测试拆分 `test:perf` 或共享 fixture | `vitest.config.ts`、`packages/opencode/test/perf-*.test.ts` | 默认套件少约 5.5s；CI 更快 | 低；perf 仍需单独跑 |
| **P3** | worker/base/team-rules 去重 100–300 chars | `prompts.ts:9-70`、`TEAM_RULES` | 每 worker 请求约 25–75 tok | 低；收益小 |

## 5. 预估节省汇总（分项上限，不可相加）

| 修复 | 当前基线 | 目标 | 预计节省 | 置信度 |
|---|---:|---:|---:|---|
| state 去时间戳/去重 put | 4 条/6.4K chars/最近窗口 | 1–2 条/2–3K | ~3–4K chars/task + 更稳的 cache 尾部 | 高 |
| snapshot key 顺序 | 7 team + 6 agent delta | append-only | 约 2.4K tok/delta；当前 15–25K tok | 中 |
| skills compaction | 4.2K chars 现有；无界 | ≤12K/session | 长期避免 100K+ chars | 中 |
| 单次读取/候选预算 | 最高 64–256KB | 8–16K chars | 防 16–64K tok 尖峰 | 高 |
| team 工具 8K 上限 | 24K | 4–8K | 大输出 −20–40% | 高 |
| wake 聚合 | 2 次/最近窗口 | 1 次 | ~0.45M cache read/次 | 中 |
| Chief compaction 12K | 16.0K chars | 约 12K | ~1K tok/请求 | 中 |
| 每日复盘预算 | 24K+20K chars | 12K+8K | ~3–5K tok/role/day | 高 |
| instruction 热路径缓存 | 7 读/3 hash/请求 | 1–3 读 | 0.2–0.5ms/请求 | 中 |

## 6. 缓存风险专项

| 风险 | 现状 | 影响 | 建议 |
|---|---|---|---|
| `STATE_KEY` 覆盖 | 每个 session 只有 1 条当前 key，但每次 put 生成 system 通知 | 最近 Chief 4 条/6.4K chars；旧历史不可回收 | 去时间戳、只在变化时 put、spawn 合并 |
| instruction key 顺序 | 数字 delta 排在字母 snapshot 前 | 新 delta 插入 snapshot 前，尾部失效约 9.4K chars | snapshot 用数字 key |
| skills catalog | 整份目录作为 delta，不在 compaction | 长期无界；当前 4.2K chars | 固定 key/纳入 compaction |
| skillsHash | 每次 context hook 读 `skills.json` 并 hash | 0.64ms 稳态，可接受 | P3 revision 缓存 |
| notify state | 2s 窗口，批量写 `.oh-my-team/meta/learning-notify.json` | 当前项目未发现该文件；无持续写放大 | 保持，加 busy 判断可选 |
| 工具结果 | team 工具摘要已小；宿主 shell/read 仍大 | 最近窗口 20–292K chars | 输出纪律 + 更低预算 |
| wake | 每次完成一个 Chief turn | 每次约 0.44–0.46M cache read | 60s/全轮聚合 |

## 7. 未验证与风险

1. **token 不是 A/B**：session 是不同任务/不同阶段；`input`/`cache.read` 是累计值，不能把差异归因于某一次优化。最近 50 条消息也不能代表全历史。
2. **cache 语义**：`cache.read` 与 `input` 的 provider 计费口径、prefix cache 的 key 排序行为未由 provider 文档确认；key 顺序结论来自本地 API 返回顺序 + 代码字典序，需真实 host 探针验证。
3. **compaction 运行时**：7 个 session 的 snapshot 均无 `compaction` 记录，说明当前未触发；`entry.remove` 真实 host 行为仍未验证（旧 verify 也只覆盖 fake ctx）。
4. **无界读取是潜在风险**：当前实际 skill 资源 ≤1.5KB、candidate 体积未测到极值；表中 64K/256K 是代码上限，不是当前实际浪费。
5. **工具输出归因**：worker 的 shell/read 多为审计/代码阅读所需，不全是冗余；20–40% 是可优化空间，不是必然节省。
6. **性能探针**：`injectMemory` 0.64ms 是临时 fake Ctx + 本地文件系统，不等于真实 host/大项目；仅用于判断热路径量级。
7. **多进程/多设备/Windows**：未覆盖；state、snapshot、notify 的并发/路径行为仍需真实环境验证。
8. **历史 system 通知**：`entry.remove` 只影响 instruction entries，不回收已生成的 system 消息；要清历史需宿主 compaction/会话轮换，当前未实现。

## 附录：复核命令与代码位置

```text
pnpm typecheck
pnpm test
pnpm lint
node scripts/validate-skills.mjs --root .oh-my-team --strict
node scripts/prompts-sync.mjs --check

# session token
opencode api get "/api/session/<sessionID>"

# instruction entries（含 key/chars/顺序）
opencode api get "/api/experimental/session/<sessionID>/instructions/entries"

# 最近 50 条消息（token、tool 输出）
opencode api get "/api/session/<sessionID>/message"
```

关键位置：

- state 渲染：`packages/core/src/state.ts:254-281`
- state put：`packages/opencode/src/state-sync.ts:103-142`
- state 变更判断：`packages/opencode/src/state-sync.ts:71-91`
- memory 注入/快照：`packages/opencode/src/memory-hooks.ts:537-661`
- memory compaction：`packages/opencode/src/memory-hooks.ts:227-525`
- compaction key：`packages/opencode/src/memory-hooks.ts:186-192`
- skills 注入：`packages/opencode/src/memory-hooks.ts:609-626`
- skill 读取：`packages/opencode/src/memory-store.ts:1066-1108`
- skill_read 工具：`packages/opencode/src/memory-tools.ts:358-394`
- learning candidates：`packages/opencode/src/learning-tools.ts:1030-1078`
- learning audit：`packages/opencode/src/learning-tools.ts:1081-1119`
- 每日复盘预算：`packages/opencode/src/learning-store.ts:21-27`
- 工具输出预算：`packages/opencode/src/bounded-output.ts:3`、`packages/opencode/src/tools.ts:258-261`
- wake：`packages/opencode/src/wake.ts:5,50-58`
- 测试配置：`vitest.config.ts`
