# Cache 命中与 state 注入优化专项（plugin-46）

- 审查对象：oh-my-team 当前 `team/cache-hit-audit` / master `67d707d`（plugin-46 安装并 reload 后）
- 对照基线：`docs/audits/audit-v2-token-collaboration.md`（代码基线 `591f486`，报告 commit `dc56dfb`）
- 审查日期：2026-12-11 20:16 +08:00
- 方式：只读代码 + 本地 OpenCode API（session token、instructions entries、message 历史）+ fake Ctx 组件脚本；未修改产品代码/测试/配置
- 本次基线：`pnpm typecheck` exit 0；`pnpm test` **78 files / 310 tests** 通过

> 口径：token 估算按用户指定的 `chars / 4`；中文/混合文本实际 token 可能更高。OpenCode `tokens.input` 与 `tokens.cache.read` 按独立计数理解；如宿主计费语义不同，绝对值会变，但相对结论可用。**当前会话与基线审计不是同一个任务**，即使部分 session 被复用，也不能当作严格 A/B。

## 结论摘要

1. **Cache 命中率没有变化，也不需要变化**：
   - 当前 7 个相关 session 合计 `input 37,735,712`、`cache.read 1,014,347,264`，cache 占 prompt 总量 **96.4%**；
   - 基线为 **96.5%**（input 28,065,831 / cache.read 779,841,408）。
   - 说明 append-only + 稳定前缀的 cache 策略已经饱和；plugin-46 的收益不体现在 cache 命中率，而体现在 **state 写入次数、worker state 体积、工具结果回显**。
2. **state 注入优化对 worker 非常有效**：
   - worker state instruction 从基线的 **1,453 chars 降到 102–127 chars**（约 −91–93%）；
   - 当前 worker 的 state key 只有 1 条（`statePutEntries=1`）；state 渲染改为 role-local（own row + active roles）。
   - fake Ctx 测得：一次“1 个 worker 变化”的工具 sync 从 **7 put / 10,171 chars** 降到 **2 put / 1,550 chars**；无变化 publish 从 **7 put / 10,171 chars** 降到 **1 put / 1,426 chars**；worker `execution.started` 从 **1 put** 降到 **0 put**。
3. **但 Chief 侧和 memory 侧仍然膨胀，instruction compaction 仍然建议做**：
   - 当前 Chief 主会话 instruction entries **67 条 / 38,014 chars（约 9.5K tok）**，高于基线 55 条 / 29,824；其中 team 24 条（1 snapshot + 23 delta）9,706 chars，agent 42 条（1 snapshot + 41 delta）26,882 chars。
   - worker 也保留 19 条 team delta + 7 条 agent delta（backend 16,468 chars）。
   - state 优化只压缩了 **state**，没有压缩 memory delta；append-only 历史仍然每轮参与 prompt。
4. **“state key 覆盖”不等于“旧 state 消失”**：
   - 当前每个 session 的 `oh-my-team.state` instruction 只有 1 条（当前值 1,426 chars Chief；worker 102–127 chars）；
   - 但 Chief 主会话历史中仍有 **79 条 state system 通知（116,675 chars）**，是过去每次 put 触发的 system context；这些是消息历史，不会因为当前 key 覆盖而删除。
   - 工具结果里的整表回显已明显减少：当前任务窗口（12:13Z 后）manager 的 state-bearing tool result 为 **0**；历史旧记录仍保留。

**判断**：plugin-46 的 state 优化应保留；下一步应做 **instruction compaction**（用 `entry.remove` 或同键快照刷新），而不是继续优化 cache 命中率。compaction 的收益主要在 absolute context，不一定提高 cache 占比；若刷新 snapshot，短期会有一次 cache miss，需在任务边界执行。

## 1. 当前 token 统计与基线对比

### 1.1 当前 session token（2026-12-11T12:15Z 左右）

| 会话 | 标题 | input | cache.read | output | reasoning |
|---|---|---:|---:|---:|---:|
| 主会话 | Chief | 23,042,525 | 264,384,256 | 199,239 | 246,878 |
| arch | 缓存命中专项 | 1,532,441 | 87,292,032 | 104,022 | 143,497 |
| review | 安全与稳定性评估 | 3,706,599 | 89,141,760 | 101,204 | 216,612 |
| backend | Token/协作优化第二批 | 5,244,735 | 375,723,904 | 297,783 | 329,019 |
| test | 独立验证 | 1,455,359 | 51,398,016 | 93,532 | 100,592 |
| backend2 | 性能收尾 | 1,261,684 | 108,446,336 | 136,141 | 111,651 |
| backend3 | Cache 友好 state 注入 | 1,492,369 | 37,960,960 | 55,868 | 80,878 |
| **合计** |  | **37,735,712** | **1,014,347,264** | **987,789** | **1,229,127** |

- 当前 prompt 总量（input + cache.read）约 **1.052B tokens**，cache 占 **96.4%**。
- 基线同一批 session 合计 **808M**、cache **96.5%**；数值增加主要因为同一 session 又跑了不同任务/更多工具，**不是 plugin-46 的 A/B 结果**。
- 当前 Chief 主会话 583 个 assistant turn，平均 uncached input **38,065**、cache read **434,656**，max cache **847,616**；基线为 490 turns / 33,564 / 377,140 / 743,680。平均上下文变大，但任务不同，不能归因于 state 优化。

### 1.2 当前 instruction entries 与 key 分布

| 会话 | entries | 总 chars | 估算 tok | state entries | state chars | team entries/chars | agent entries/chars |
|---|---:|---:|---:|---:|---:|---:|---:|
| 主会话 Chief | 67 | 38,014 | 9,504 | 1 | 1,426 | 24 / 9,706（1 snapshot + 23 delta） | 42 / 26,882（1 snapshot + 41 delta） |
| arch | 24 | 9,263 | 2,316 | 1 | 124 | 20 / 8,643（1+19） | 3 / 496（1+2） |
| review | 25 | 9,680 | 2,420 | 1 | 114 | 未拆（约 8.6K） | 未拆 |
| backend | 28 | 16,468 | 4,117 | 1 | 118 | 19 / 8,627（1+18） | 8 / 7,723（1+7） |
| test | 27 | 12,641 | 3,160 | 1 | 102 | 未拆 | 未拆 |
| backend2 | 19 | 9,397 | 2,349 | 1 | 124 | 未拆 | 未拆 |
| backend3 | 21 | 8,418 | 2,105 | 1 | 127 | 未拆 | 未拆 |

（未拆项来自逐条 key 统计；team/agent 总量已包含在总 chars 中。）

**与基线对比（同一 session，不同任务，不可直接 A/B）**：

| 会话 | 基线 entries/chars | 当前 entries/chars | state instruction 变化 |
|---|---:|---:|---:|
| Chief 主会话 | 55 / 29,824 | 67 / 38,014 | 1,453 → 1,426（−2%） |
| arch | 20 / 9,621 | 24 / 9,263 | 1,453 → 124（−91.5%） |
| backend | 22 / 14,024 | 28 / 16,468 | 1,453 → 118（−91.9%） |
| review | 21 / 10,048 | 25 / 9,680 | 1,453 → 114（−92.2%） |

结论：

- **worker state 优化非常成功**，state 从全表变成 role-local 单行/活跃行；
- **memory delta 抵消了 state 的节省**：Chief 总 instruction 反而从 29.8K 增到 38.0K；arch 总 chars 略降是因为 state 省了 1.3K、但 team memory 仍累计 8.6K；
- `state key 覆盖次数`：当前 API 每个 session 只有 1 条 `oh-my-team.state`；历史 system 通知另行统计（见 2.2），不能合并成一个指标。

### 1.3 state 实际大小（当前值）

| 视图 | chars | 说明 |
|---|---:|---|
| 完整 `renderSessionState`（Chief / SESSION_STATE.md） | 1,426 | 6 个 role 全字段表 |
| worker local（arch） | 124 | own row + active roles |
| worker local（backend） | 118 | own row + active roles（含已完成 own row） |
| `renderStateSummary`（工具结果） | **39** | `state: 6 session(s) (running=1, done=5)` |

- state instruction 的 worker 视图与工具摘要已经分别把 1.4K 降到 ~120 / 39 chars；这是 plugin-46 的主要收益。
- `team_status` 仍然返回完整 `renderSessionState`（路径未改），所以如果 Chief 频繁调用 status，仍会新增一张全表 + 一次 state put；建议后续给 `team_status` 加 `compact`/`changedOnly`，或默认返回摘要+按需详情。

## 2. state put 次数：优化前 vs plugin-46

用 fake Ctx + 临时项目、6 个已绑定 session、caller 为 manager，实测当前 `saveAndPublish`/`watchEvents`：

| 场景 | 优化前（广播所有 session） | plugin-46 当前 | 变化 |
|---|---:|---:|---|
| 工具 sync，1 个 worker 状态变化 | 7 puts / 10,171 chars | **2 puts / 1,550 chars**（caller full 1,426 + worker local 124） | puts −71%，chars −84.8% |
| 工具 publish，无状态变化 | 7 puts / 10,171 chars | **1 put / 1,426 chars** | puts −86%，chars −86% |
| worker `execution.started` | 1 put / 1,453 chars | **0 puts / 0 chars** | −100% |
| worker `execution.succeeded` | 1 put / 1,453 chars | **1 put / 124 chars** | chars −91.5% |
| worker `permission.asked` / `form.created`（blocked） | 1 put / 1,453 chars | **1 put / 124 chars** | chars −91.5% |
| Chief 角色 status 变化 | 1 put / 1,453 chars | 1 put / 1,426 chars | 基本不变（Chief 需要全表） |

说明：

- “优化前”按基线 `state-sync.ts` 行为：`sessionIDs`（caller）+ 所有 `saved.sessions` 都 put；6 个 role + manager = 7。
- 当前按 `changedSessionIDs`（只比较 status/current/blocker，忽略 updatedAt/notifiedAt）+ caller；每个目标用 `renderSessionStateFor`，worker 得到 local 表。
- 一个 spawn 通常调用 3 次 sync（planned、running、最终 publish）；若新增 1 个 worker，puts 从 21 降到约 5–6；若新增 6 个 worker，需要按 changed 数公式计算，收益主要来自“未变化 session 不再广播”。
- 当前任务窗口（12:13Z 后）：manager 只有 **2 条 state system 通知（3,070 chars）**，没有 state-bearing tool result；说明工具摘要路径已生效。但当前任务尚未完成，不能当成 24h 平均。

## 3. 历史 state 通知与工具回显

### 3.1 full-history state system 通知

| 会话 | state system 通知次数 | chars | 说明 |
|---|---:|---:|---|
| Chief 主会话 | 79 | 116,675 | 全历史，包含优化前旧通知 |
| arch | 3 | 4,999 | 旧 full 通知 + 当前 local |
| review | 4 | 6,312 | 旧 full 通知 |
| backend | 27 | 42,740 | 旧 full 通知多（优化前多次状态变化） |

`state key` 的当前值是 1 条；历史 system 通知是**消息历史**，不会因 key 覆盖而消失。plugin-46 只阻止新的不必要 put，不能回收旧通知。若要降低绝对 context，需要在宿主支持时做 session compaction / 轮换会话，或在任务边界使用新的 session。

### 3.2 工具结果整表回显

- 当前任务窗口 manager：state-bearing tool result **0**；工具返回 `renderStateSummary`（39 chars），符合预期。
- full history 中仍有旧记录（上次审计的 81 个/170,772 chars，及本次更新后的 99 个/208,338 chars），属于优化前历史，不是 plugin-46 新产生。
- 仍会返回整表的工具：`team_status`（代码未改，输出 `renderSessionState`）；`team_publish` 现在只返回 path+summary（已改好）。
- 因此“新增长”显著降低，但“旧历史”仍在；cache 读取量不会因为新逻辑自动下降。

## 4. Host instruction API：remove / compaction

### 4.1 类型层确认

OpenCode client 类型中存在：

```ts
// @opencode/client generated api
ExperimentalSessionInstructionsEntryPutOperation
ExperimentalSessionInstructionsEntryRemoveOperation
```

`SessionDomain` 包含 `instructions`，其 `entry` 类型提供 `list` / `put` / `remove`；`remove` 入参是 `{ sessionID, key }`，对应 API 端点：

```text
DELETE /api/experimental/session/:sessionID/instructions/entries/:key
```

- **类型层：支持 remove**。
- **运行时：未调用 remove 做探针**（只读约束；且 remove 会修改 session）。因此以下行为未确认：
  - remove 后旧 system 通知是否消失；
  - remove 是否触发新的 `session.instructions.updated` / system message；
  - remove 对 provider prompt cache 的具体影响。
- 当前插件没有调用 `entry.remove`；memory-hooks 仍只 append delta。

### 4.2 如果 remove 不可用/行为不可接受

替代方案（按优先级）：

1. **同键快照刷新**：不使用唯一递增 key，改用固定 key（如 `memory.snapshot`）周期性覆盖完整 snapshot；不再累积 delta。优点：不依赖 remove；缺点：每次刷新使该 key 之后的 prefix cache 失效，应在任务边界低频执行。
2. **会话轮换**：当 instruction 超过阈值（如 12K chars/30 entries）时，在任务完成/cleanup 后新建 worker session（保留旧 session 供审计）。代价是丢历史对话，但能清空 instruction/system 历史；需 Chief/用户确认。
3. **宿主 compaction**：如果 `ctx.session.compact`/host 支持生成摘要并截断 system 消息，可调用；当前未验证，且摘要本身可能改变语义。
4. **append-only + 周期 snapshot**：继续 delta 以保 cache，但每 N 条/大阈值插入一个完整 snapshot，同时用固定 key 替换旧 snapshot；这是“append-only delta + 周期 snapshot”的折中。

## 5. 是否建议做 instruction compaction

**建议做，但目标是 absolute context，不是 cache 命中率。**

### 5.1 触发理由

- 当前 Chief instruction 38,014 chars（9.5K tok），其中 memory 36,588 chars；worker backend 16,468 chars，team delta 8,627 + agent delta 7,723。
- 这些 instruction 每轮都随 system prompt 进入上下文；cache 虽命中 96%，但 cache read 仍需传输/处理（当前 Chief 平均 434K cache read/turn）。
- 当前 state 优化已把 state 压到 ~120/1.4K，但 memory delta 是新的主项；不做 compaction，长时间任务/多日 session 仍会膨胀。

### 5.2 建议方案

1. 设定阈值：每 session 总 memory instruction > **12K chars** 或 memory entries > **30**（或 Chief > 20K）时触发。
2. 在安全边界（任务完成、idle 且无 wake 待处理、下一条 user 消息前）执行：
   - 读取当前 team/agent entries；
   - 用 `entry.remove` 删除本 session 的所有旧 `oh-my-team.memory.*` key（只删 memory，不删 state/其他）；
   - 写入一条新的 team snapshot、一条 agent snapshot（固定或新 seq key）；
   - 保持 state key 为当前 local/full 值，不重复写入。
3. 如果 remove 运行时不可用：改固定 key 覆盖 snapshot，或在 cleanup 后轮换 session。
4. 预期节省（按当前值）：
   - Chief：38,014 → 约 8.4K（team 3.3K + agent 3.7K + state 1.4K），**−78%，约 −7.4K tok/请求**；
   - arch：9,263 → 约 3.9K（team 3.3K + agent 0.5K + state 0.1K），**−58%**；
   - backend：16,468 → 约 4.3K（team 3.3K + agent 0.9K + state 0.1K），**−74%**。
5. 不要每轮 compaction：一次 cache miss 换长期缩减；建议只在任务边界或阈值触发，且保留 audit/文件。
6. 对历史 system 通知：remove 只影响当前 instruction entries，旧 system 消息可能仍在；若要清理，需要 host compaction/会话轮换，另行验证。

## 6. 当前优化评价与下一步

### 已验证的收益

- worker state instruction：1,453 → 102–127 chars（−91–93%）。
- 工具 sync put：7 → 2（1 个 worker 变化）；publish-only 7 → 1；worker started 1 → 0。
- 工具结果 state 回显：新任务窗口 manager 0 个 state-bearing result；summary 仅 39 chars。
- worker completion 需要 1 put，但值从 1,453 降到 ~124 chars；Chief completion/status 仍需全表。
- cache 占比保持 96.4%（基线 96.5%），说明原策略没有退化；优化目标是写入/绝对字符，不是命中率。

### 仍然存在的浪费

1. **Chief memory instruction 38K**：42 agent entries + 24 team entries；delta 历史比文件大 7×/3×。
2. **旧 state system 历史**：Chief 79 条/116K chars；plugin-46 只减少新写入。
3. **`team_status` 全表**：当前仍是完整 `renderSessionState` + state put；高频 status 会抵消 state 优化。
4. **工具结果/报告**：本次未重复评估，沿用上次审计的 24K report/collect 和 verify 无界问题；建议统一 clip。
5. **worker 仍收到 team deltas**：team memory 同步会向所有 session 注入，worker team 8.6K 累计；建议按 role/相关性收敛。

### 建议优先级

- **P0（保留 plugin-46，补两个小口）**：
  1. `team_status` 增加 compact/changedOnly 默认，避免全表结果；
  2. 给 `team_status`/`team_collect`/`verify` 加统一 `clipText` 上限。
- **P1（下一步主线）**：
  3. 实现 instruction compaction（先做 runtime remove 探针；不可用则固定 key snapshot/会话轮换）；
  4. 对 memory delta 做阈值压缩，优先 Chief/长时间 worker；
  5. 技能目录当前仍为空，active 后按上次建议 IDs/titles + top-K，不要全量广播。
- **P2**：
  6. 历史 system 通知的宿主 compaction/会话轮换验证；
  7. 用 `learning-report` 增加 instruction chars/state put 指标，持续观测。

## 7. 未验证项

1. **不是 A/B**：当前 session 与基线 session 部分复用，但任务/时长/工具数量不同；token 绝对值不能直接归因于 plugin-46。
2. **cache 计数语义**：`input` 与 `cache.read` 是否互斥、cache 计费单位需 provider 账单确认；本文按独立计数相加。
3. **remove 运行时行为**：类型层确认 `entry.remove` 存在，但未在真实 session 调用；旧 system 通知是否删除、cache 影响未知。
4. **当前任务窗口样本小**：manager 只有 2 条 state system、0 个 state tool result；不能代表完整任务/24h。
5. **`team_status` 未在本任务调用**：代码仍是全表；若实际高频调用，需按建议改。
6. **memory compaction 收益估算**基于当前文件/entries；不同角色、不同任务会变化。
7. **多设备/多进程**：instruction/key 行为、compaction 并发未验证；当前只单 server。
8. **CJK token**：chars/4 可能低估实际 token；本报告的 token 数均为估算。

## 附录：复核数据

### A. 当前 state 与 instruction 体积

- 当前 state full（`SESSION_STATE.md`）：1,426 chars；worker local：102–127 chars；summary：39 chars。
- 当前 instruction：Chief 67 entries/38,014 chars；arch 24/9,263；review 25/9,680；backend 28/16,468；test 27/12,641；backend2 19/9,397；backend3 21/8,418。
- Chief key 分布：team 24 entries/9,706，agent 42/26,882，state 1/1,426。
- arch：team 20/8,643，agent 3/496，state 1/124。
- backend：team 19/8,627，agent 8/7,723，state 1/118。

### B. 命令

```text
# session token
opencode api get "/api/session/<sessionID>"

# current instructions
opencode api get "/api/experimental/session/<sessionID>/instructions/entries"

# message history (limit 100 + cursor)
opencode api get "/api/session/<sessionID>/message?limit=100"
```

### C. 代码位置

- state 变更/只注入 caller + changed：`packages/opencode/src/state-sync.ts:38-105`
- worker local view / full view / summary：`packages/core/src/state.ts:254-342`
- 事件 started 跳过 worker state put：`packages/opencode/src/index.ts:485-498`
- `team_status` 仍 full + put：`packages/opencode/src/tools.ts:860-886`
- `team_publish`/spawn 返回 summary：`packages/opencode/src/tools.ts:833-837`、`1613-1622`
- memory append-only：`packages/opencode/src/memory-hooks.ts:155-291`
- host remove 类型：`@opencode/client` generated `ExperimentalSessionInstructionsEntryRemoveOperation`（`entry.remove`）
