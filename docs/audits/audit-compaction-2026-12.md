# Memory Instruction Compaction（P1）

- 实现基线：master `0dc925b`（plugin-46），当前分支 `team/cache-hit-audit`
- 实现日期：2026-12-11
- 范围：`packages/opencode/src/memory-hooks.ts`、`packages/opencode/src/memory-store.ts`、新增 `packages/opencode/test/memory-compaction.test.ts`
- 边界：不修改 host、不做会话轮换、不引入依赖、不 push

## 结论摘要

- 已实现 per-session memory instruction compaction：当同一 session 的 `oh-my-team.memory.*`（仅 team/agent 部分）超过阈值时，在 memory 写入后或 idle 安全时机：
  - 写入固定的 team snapshot + agent snapshot（完整当前记忆）；
  - 用 `entry.remove` 删除旧的 team/agent memory keys；
  - 保留 `oh-my-team.state`、skills catalog 和其它 key。
- 阈值：
  - worker：**12,000 chars 或 30 entries**；
  - Chief/manager：**20,000 chars 或 30 entries**。
- 语义等价：snapshot 值来自当前 `memory.md` / `team.md` 文件；压缩后 `MemorySnapshot` 记录当前 entries/hashes，下一次注入仍包含完整团队/个人记忆，后续变化继续走 delta。
- remove 不可用/失败有降级：
  - 缺少 `remove`：跳过并记录 `compaction.mode="skip"`，不写 instruction；
  - `remove` 抛错：先写入的 snapshot 保留，记录 `mode="overwrite"`，旧 delta 保留（不丢记忆），10 分钟内不重复尝试。
- 测试：新增 8 个用例，全 suite **79 files / 318 tests** 通过；`pnpm typecheck` exit 0。
- **remove 运行时状态：未验证**（仅在 fake ctx 覆盖成功/异常/缺失；未对真实 session 调用 `entry.remove`）。

## 1. 当前 instruction entries / chars（实现前实测）

测试时运行中的插件是 plugin-46（尚未加载本改动），数据来自本地 OpenCode API：

| 会话 | entries | 总 chars | team entries/chars | agent entries/chars | state chars |
|---|---:|---:|---:|---:|---:|
| Chief 主会话 | 67 | 38,014 | 24 / 9,706（1 snapshot + 23 delta） | 42 / 26,882（1 + 41） | 1,426 |
| arch | 24 | 9,263 | 20 / 8,643（1 + 19） | 3 / 496 | 124 |
| review | 25 | 9,680 | — | — | 114 |
| backend | 28 | 16,468 | 19 / 8,627（1 + 18） | 8 / 7,723（1 + 7） | 118 |
| test | 27 | 12,641 | — | — | 102 |
| backend2 | 19 | 9,397 | — | — | 124 |
| backend3 | 21 | 8,418 | — | — | 127 |

- Chief 的 **38,014 chars** 已超过 20K 阈值；arch 9,263/backend 16,468 中 backend 已超过 worker 12K 阈值；arch 因 team delta 8.6K 接近阈值。
- team/agent instruction 里 snapshot 只有 1 条，其余都是 delta；压缩目标是删除这些 delta，保留当前完整内容。

## 2. 阈值与触发时机

| 参数 | 值 | 说明 |
|---|---:|---|
| `MEMORY_COMPACTION_MAX_CHARS` | 12,000 | worker 普通上限 |
| `CHIEF_MEMORY_COMPACTION_MAX_CHARS` | 20,000 | Chief/manager |
| `MEMORY_COMPACTION_MAX_ENTRIES` | 30 | team+agent memory entries 总数 |
| `MEMORY_COMPACTION_RETRY_MS` | 10 分钟 | remove 失败/跳过后的重试冷却 |

触发点：

1. `syncMemoryScope` 注入完成后：memory 写入（remember/forget/apply/维护）后，对目标 session 检查；**session 非 running** 才压缩。
2. `experimental.idle` hook：在 `runMaintenance` 之后检查当前 session（已处于 idle，`assumeIdle`）。
3. 不在 `context` hook 每轮触发；不在 state 写入路径触发。

安全判定：

- 若 state 中该 session `status === "running"` → 跳过；
- 若 host `session.get` 的 `time.busy` 表示正在执行 → 跳过；
- `maybeCompactMemory` 与 `injectMemory` 共用 per-session `injectionLocks`，同一 session 不会并发；失败后有 10 分钟冷却。

## 3. 压缩算法

对单个 session：

1. `entry.list` 读取本 session 的 instructions；
2. 只统计/处理 key 满足 `oh-my-team.memory.*` 且包含 `.team.` 或 `.agent.` 的条目；
   - **不处理** `oh-my-team.state`；
   - **不处理** `oh-my-team.memory.*.skills.*`（技能目录保留，后续单独优化）；
3. 未超过阈值（entries ≤30 且 chars ≤12K/20K）→ 返回 `below-threshold`，不做任何写入；
4. 超过阈值：
   - 从当前 `team.md` / agent `memory.md` 读取完整 entries；
   - 生成两条固定 key 的完整 snapshot：
     - `oh-my-team.memory.team.snapshot`
     - `oh-my-team.memory.agent.<role>.snapshot`
   - **先 put 两条 snapshot**（确保即使 remove 失败也不丢当前记忆）；
   - 再尝试删除旧 team/agent keys（使用 `entry.remove`）；
   - 任意 remove 失败：保留已写 snapshot，`mode="overwrite"`，记录错误；旧 delta 仍在但语义完整；
   - 全部成功：`mode="remove"`；
5. 更新 `MemorySnapshot`（`memory/meta/snapshots/<session>.json`）：
   - 当前 team/agent entries、revision、hash、skillsHash；
   - `nextSeq = max(旧 nextSeq, 旧最大数字 key + 1)`，避免后续 delta key 冲突；
   - `compaction` 元数据：`at/mode/beforeEntries/beforeChars/afterEntries/afterChars/removed/reason`；
6. 压缩后仅剩固定 team/agent snapshot（+ state + skills）；下一次 `injectMemory` 识别 snapshot，看到内容未变则不再注入，后续变化继续 delta。

固定 key 的理由：避免 seq 与旧 skills/delta 冲突；下一次压缩只需覆盖这两条，不会因 key 递增继续膨胀。`nextSeq` 保持旧最大值之后，保证后续 delta 唯一。

## 4. 降级与幂等

- **remove 不存在**：不 put、不 remove；给 snapshot 写 `compaction.mode="skip"`（如 snapshot 存在），日志 `memory compaction skipped: remove unavailable`；不影响 memory 注入/工具。
- **remove 抛错**：snapshot 已写；`mode="overwrite"`；旧的未被删除条目保留；10 分钟内不重复（避免每次 memory 写入都探测）。
- **连续调用**：成功后 team/agent memory entries 只有 2 条、chars 低于阈值，第二次直接 `below-threshold`，不会再次 put/remove（测试断言）。
- **语义**：即使旧 delta 未删除，新 snapshot 包含当前完整记忆；下一次注入不会因为“snapshot 未更新”而漏掉新写入（测试覆盖 late fact）。

## 5. 压缩后预期收益（基于当前实测）

当前文件内容来自 `.oh-my-team`：

| 会话 | 压缩前 entries/chars | 预期压缩后（memory entries/约 chars） | 节省 |
|---|---:|---:|---:|
| Chief | 67 / 38,014 | 2+state / ~8.4K（team 3,275 + agent 3,676 + state 1,426 + 包装） | ~−78% |
| arch | 24 / 9,263 | 2+state / ~3.9K（team 3,275 + agent 496 + state 124） | ~−58% |
| backend | 28 / 16,468 | 2+state / ~4.3K（team 3,275 + agent 872 + state 118） | ~−74% |

注：这是 instruction 当前值，不含旧 system 通知历史；旧的 79 条 Chief state system 通知（116,675 chars）不会被 `entry.remove` 自动删除，需要 host compaction/会话轮换另行处理。

## 6. 测试数据

新增 `packages/opencode/test/memory-compaction.test.ts`，8 个用例：

| 用例 | 断言 |
|---|---|
| worker 超过 12K | 4 个 team/agent memory entries / **12,998 chars → 2 entries / 398 chars**；固定 team/agent snapshot 含完整事实；state 与 skills key 未被 remove |
| 低于阈值/连续两次 | 第一次成功 `compacted=true`；成功后第二次 `below-threshold`，put/remove 次数不增加 |
| session running | `session-busy`，不 put/remove |
| remove 抛错 | `mode="overwrite"`，snapshot 仍写入；立即重试 `retry-cooldown`，不重复 put |
| remove 缺失 | `mode="skip"`，不 put/remove，state 保留 |
| 压缩后注入 | 新 team/agent snapshot 与后续 `late durable fact` 均出现在 instructions |
| `syncMemoryScope` 接线 | memory 写入后自动触发压缩 |
| Chief 阈值 | 13K 不压缩；21K 才压缩（20K 上限） |

实际测试 fixture：

- 压缩前：state + skills + team snapshot + agent snapshot + team delta 12,100 + agent delta 500；
  - team/agent memory entries = 4；chars ≈ 12,998；
- 压缩后：team/agent memory entries = 2；chars ≈ 398；
- remove 成功时只删除 team/agent keys，state/skills 保留。

全量验证：

```text
pnpm typecheck  -> exit 0
pnpm test       -> 79 files / 318 tests passed
```

## 7. remove 运行时状态

- 类型层：主 host client 有 `ExperimentalSessionInstructionsEntryRemoveOperation`，`instructions.entry.remove({ sessionID, key })` 对应 `DELETE /api/experimental/session/:sessionID/instructions/entries/:key`。
- 代码：已调用 `entry.remove`；找不到时走 skip。
- 测试：fake ctx 覆盖 remove 成功、抛错、缺失三条路径。
- **真实 host：未验证**（没有对 live session 调用 remove；当前运行插件也尚未 reload 本改动）。因此：
  - 无法确认 remove 后旧 system 通知是否消失；
  - 无法确认 remove 对 prompt cache 的实际影响；
  - 需要在安装本改动后做一次小 session 探针：list → put/remove 一个临时 key → list，确认 key 消失且无异常。

## 8. 风险与未验证

1. **历史 system 通知不会回收**：当前 Chief 79 条 state system/116,675 chars 是消息历史；`entry.remove` 只影响 instruction entries。absolute context 的完全回收仍需 host compaction/会话轮换（本次不做）。
2. **remove 兼容性**：真实 host 版本未调用验证；若 remove 缺失/失败，会保留快照但旧 delta 可能继续存在，threshold 可能仍超；10 分钟冷却后重试。
3. **skills 未压缩**：skills catalog key 被刻意保留；若 active skills 增多，仍是后续 token 主项，建议另行 IDs/top-K。
4. **固定 key 与 `nextSeq`**：测试覆盖，但真实 host 的 instruction key 排序/缓存行为未验证；固定 key 可能造成一次 prefix cache miss。
5. **性能**：`syncMemoryScope` 在每次 memory 写入后对目标 session 执行 list（+可能 remove/put）；只在超过阈值时真正写，未超过时多一次 list RPC；对正常注入语义无影响。
6. **并发**：per-session `injectionLocks` 序列化 injection/compaction；多进程/多设备仍不覆盖。
7. **压缩后旧 system 消息**：语义完整但历史不缩短，因此报告中的“absolute context”收益只在当前 instruction 层；历史清理需另做。

## 9. 文件改动

- `packages/opencode/src/memory-hooks.ts`
  - 新增 `maybeCompactMemory`、阈值/固定 key/compaction 元数据；
  - `syncMemoryScope` 与 idle hook 接线；
  - 复用 `injectionLocks` 串行化。
- `packages/opencode/src/memory-store.ts`
  - `MemorySnapshot` 增加可选 `compaction` 字段（兼容旧 snapshot）。
- `packages/opencode/test/memory-compaction.test.ts`
  - 新增 8 个测试。
- `docs/audits/audit-compaction-2026-12.md`
  - 本报告。
