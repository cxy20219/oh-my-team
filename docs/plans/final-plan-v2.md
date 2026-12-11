# oh-my-team 最终方案 v2

目标：去掉 harness-evolver 与根 AGENTS.md 后，仍完整兜住原工作流；自动检查优先，记忆/技能自改进，省 token，跨设备可用。

## 1. 原则

1. 能机械检查的，交给 lint / 类型 / 测试 / CI / 脚本；不写文字。
2. 只保留自动检查抓不到的判断，写短（≤10 行），带证据、owner、lastVerified。
3. 复述代码、一次性记录、未打开过的文档，删除或归档。
4. 反复犯的错，转回归测试或 lint 规则，原文字删除。
5. 空闲不调模型；重要内容即时写，普通内容每天一次统一复盘。

## 2. 借鉴

| 来源 | 采用 |
|---|---|
| DS-Bot | 记忆分层（常驻/增量/召回/按需）、大小上限、每日 tidy、journal 撤销、技能提案审批、团队只整理一次 |
| Hermes | 小上限记忆、技能按需加载、patch 优先、技能写入审批、每周 curator 归档 30 天未用、技能写“规则+为什么”而非日志 |
| 不采用 | 每轮后台复盘（约 30K token/次）、向量库、知识图谱、多平台网关、实时多设备协作 |

## 3. 五层架构

### L0 自动检查与脚本
- 类型、lint、单测、集成测试、CI。
- 可执行流程全部脚本化：安装、验证、健康检查、资源校验、索引生成、文档审计、学习统计、curator。
- 规则：文档中的命令必须能从 `package.json` 或 `scripts/` 直接执行，否则视为死文字。

### L1 记忆
- 团队 `MEMORY.md`（8000 字）、个人 `memory.md`（1000/3000）、主题文件、archive、journal。
- 读法：会话开始常驻快照；增量；相关条目自动召回（关键词/BM25）；`memory_recall` 按需。
- 写：`memory_*` 工具；worker 只能写 own，Chief 写团队；单条上限、拒绝密钥；journal 可撤销。
- 整理：
  - L1 即时（0 模型）：识别“记住/偏好/纠正/失败原因”，直接写用户原话（截断、带来源）。
  - L2 每日（1 次模型）：当天首次活动，汇总事件卡，一次输出记忆+技能草稿。
  - L3 维护（每周/超限）：去重、压缩、过期、淘汰；规则优先。

### L2 技能
- `agents/<role>/skills/<id>/SKILL.md` + `skills.json` 元数据（status/uses/success/failure/lastUsed/evidence/source）。
- 内容：一条可泛化规则 + 为什么；不写叙事、日期、PR 号、聊天引用、代码复述。
- 生成：复盘产出 candidate；Chief/用户审批后 active；正文按需加载。
- 更新：patch 优先，不整篇重写；重复技能先合并。
- 上限：每 agent 20 active、团队 50；超限归档低分。

### L3 计分淘汰
- 指标：打开/使用次数、成功/失败、lastUsed、helpful/harmful、关联任务结果。
- **项目闲置保护**：记录 `lastProjectActivity`；项目超过 30 天没有任何会话/任务时，curator 直接跳过，不归档、不删除。闲置期不计入“未使用时间”；项目恢复后从恢复日重新计时，不追溯。
- **默认只归档，不删除**：30 天未用 → 移到 archive（可恢复）。delete 只用于：重复内容、已被新版本替代、连续失败、用户明确确认。
- **核心保护**：pinned、内置技能、项目入口/关键流程、机制自身配置永不参与时间淘汰。
- **自动归档**：curator 自动归档低分内容（archive 可恢复）；delete 仍需 Chief/用户确认；每次变更写 journal/audit，可撤销。
- 重复错误转测试/lint；未打开过的文档先标记未验证，闲置保护同样适用。

### L4 编排
- Chief + team_* 工具；worker 独立 worktree；完成唤醒；steer 插话。
- 跨设备 /team-init：已初始化项目显式创建/绑定缺失角色会话，当前会话切 Chief，记忆/技能注入。

## 4. 记忆 + 技能统一复盘

- 一次调用输出 `memoryOps` + `skillOps`；记忆和技能不再各跑一套。
- 输入：事件卡（任务、commit、测试、错误、用户纠正），≤12K 字符；不送全量聊天。
- 输出：记忆 ≤5 条（每条 ≤2000 字）；技能 ≤2 条（只出标题/描述/触发词/摘要，正文转正时生成）；总输出 ≤2K。
- 预筛：无新 commit/测试结果/纠正/错误 → 跳过，0 token。
- 本地去重：哈希/相似度先过滤。
- 模型：日常复盘用便宜模型；每周合并/晋升用强模型。
- 失败：最多 2 次，退避，不无限重试。

## 5. 空闲记忆 review 的处理

现状：每次空闲、有新消息就调一次模型；tidy 每天一次。
最终：
- 空闲 hook 只做防抖（60 秒）、判断新内容、标记待每日复盘、处理 L1 即时写入。
- 关闭 idle review 的 LLM 调用；memory-maintenance 只保留 tidy/overflow。
- 普通经验留给每日 L2；重要内容 L1 即时。

## 6. harness-evolver 职责映射

| 原职责 | 替代 |
|---|---|
| `harness/harness.md` 总览 | README 短入口 + 团队记忆/技能按需 |
| `harness/flow/*` | `scripts/*.mjs` + `package.json` scripts；文档只留命令 |
| `harness/exp/*` | 技能 `SKILL.md`（≤4K）或测试 |
| `harness/res/*` | 只读资源；自动引用/死链检查 |
| `harness/tool/*` | `scripts/`；CI 执行 |
| 根 `AGENTS.md` 索引 | 不再维护；入口由 README/scripts/记忆/技能提供 |
| 资源 validate | `scripts/validate-resources.mjs` + CI |
| 复盘沉淀 | 每日统一复盘（记忆+技能草稿） |
| 清理淘汰 | usage ledger + curator |

## 7. 文档清理规则

| 内容 | 处理 |
|---|---|
| 复述代码/类型/测试 | 删除；改为代码/测试 |
| 可执行步骤 | 迁移到 scripts/npm scripts；文档只留命令 |
| 可自动检查的约束 | 转 lint/类型/测试/CI |
| 反复犯的错 | 转回归测试或 lint，文字删除 |
| 自动检查抓不到的判断 | 短 ADR/技能：≤10 行，带证据、lastVerified、owner |
| 审查报告/一次性记录 | 归档，不进常驻索引；未打开则删除 |

自动审计脚本：死链、未被引用文件、代码块与源码相似度、未脚本化命令、超长文档、未验证文档。

## 8. 计分与淘汰

| 对象 | 指标 | 阈值 | 动作 |
|---|---|---|---|
| 技能 | uses/success/failure/lastUsed/helpful/harmful | 活跃期连续 30 天未用；失败率 >50% | 自动归档；删除需替代/重复/确认 |
| 文档 | 打开次数/被引用/lastVerified | 活跃期 30 天未被引用/读取 | 自动归档；删除需确认 |
| 记忆 | 冲突/过期/使用 | 冲突；过期；低价值 | 合并/归档/tidy 删除 |
| 重复错误 | 出现次数 | 第 2 次 | 转回归测试或 lint |

helpful/harmful 由 Chief 在验收时记录一次，不额外调模型。项目闲置超过 30 天时，以上时间淘汰全部暂停；恢复后重新计时。

## 9. 跨设备 /team-init

- 已初始化项目：`/team-init` 显式 `ensureRoleSessions` 创建/绑定缺失角色会话；当前会话切 Chief；返回创建数量；失败不阻塞。
- 未初始化项目：保持现有初始化，同时创建/绑定角色会话。
- 记忆/技能从 portable 文件注入；queue 本地；schedule/cursor 随项目同步，避免重复复盘。
- 验收：project.json + portable memory，无 state → `/team-init` → 角色会话创建/绑定、当前会话切 Chief、记忆注入。

## 10. 脚本清单

- `scripts/install-opencode.mjs`（已有）：安装。
- `scripts/verify-plugin.mjs`：build + install + health + reload 检查。
- `scripts/validate-resources.mjs`：引用、死链、长度、复述代码、未脚本化命令。
- `scripts/docs-index.mjs`：生成 README 索引（不再写 AGENTS.md）。
- `scripts/learning-report.mjs`：技能/记忆使用、成功/失败统计。
- `scripts/curate.mjs`：按阈值归档低分技能/文档。
- `scripts/audit-dead-text.mjs`：未使用/未引用/超长文档审计。
- CI：typecheck、test、lint、validate-resources、audit-dead-text。

## 11. 分阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 清理与脚本化 | 删死文字；迁移流程到 scripts；自动索引/校验进 CI | 文档无死链、无未脚本化命令 |
| P1 统一复盘 | L1/L2/L3 记忆；每日一次记忆+技能；技能 candidate/审批 | 空闲不调模型；一次复盘同时产出记忆+技能 |
| P2 计分淘汰 | usage ledger；curator；重复错误转测试 | 低分/未用自动归档；错误有测试 |
| P3 跨设备初始化 | /team-init 显式创建/绑定；切 Chief；注入记忆 | 无 state 场景测试通过 |
| P4 移除 harness-evolver | 关闭 harness 文档写入；删除根索引；CI 校验 | 原五件事全部由脚本/插件/CI 兜住 |

## 12. 角色分工

- arch：方案/ADR/边界，产出短设计。
- backend：脚本化、CI、学习闭环、跨设备初始化。
- backend2：记忆/技能/计分。
- test：独立验证（修复前失败、修复后通过）。
- review：死文字/重复错误审计，转为测试或 lint。
- docs：文档清理（可由 backend 兼）。

## 13. 去掉 harness-evolver 后的验收

- [ ] 安装/验证/排查：一条命令 + CI
- [ ] 经验沉淀：每日复盘产出技能/记忆草稿，审批后生效
- [ ] 资源索引：自动生成，无死链
- [ ] 质量校验：lint/type/test/CI 覆盖原文档约束
- [ ] 复盘/淘汰：usage ledger + curator 自动归档低分
- [ ] 文档：只剩自动检查抓不到的短 ADR/技能
- [ ] Token：空闲 0 调用；每日每 agent 1 次；输入 ≤12K、输出 ≤2K

## 实施状态（2026-12-11）

| 阶段 | 状态 | 证据 |
|---|---|---|
| P0 清理与脚本化 | 完成 | `4a8545a`；audit 0 死链、validate 0 error、lint 通过；`docs/INDEX.md` 自动生成 |
| P1 统一复盘 | 完成 | step1 `a127417`、step2 `de63e8e`、step3a `8a15c94`、step3b `0f7077a`；L1 0 模型、L2 每日一次、promote/reject；`dailyReflectModel` 可单独配置 |
| P2 计分淘汰 | 完成 | usage 记录 read/promote/success/failure/helpful/harmful；mark done 自动 helpful，`team_verify` 失败与 mark blocked 自动 harmful（均仅本任务读过的技能）；curator 按 stale/failure-rate/harmful 归档，每周自动（首次基线后），闲置 >30 天冻结；重复失败/有害写入 regression.jsonl，lint 要求对应 `packages/opencode/test/regressions/<role>-<id>.test.ts` |
| P3 跨设备初始化 | 完成 | `524b43e`；`/team-init` 显式创建/绑定角色会话 |
| P4 移除 harness-evolver | 完成 | harness 目录已删、根 AGENTS.md 已删、CI/脚本兜底 |
| 验证 | 完成 | typecheck + test 282 全绿；lint/audit/validate 通过 |

## 14. 风险

- 模型误判学习内容 → 审批门 + 证据 + 置信度 + 可回滚。
- 计分数据不足 → 先基础计数，再补 helpful/harmful。
- 迁移期双轨 → P4 前旧文档只读，之后一次性删除。
- 跨设备并发 → schedule 锁 + 日期标记；queue 本地。
- 真实 host/多进程 → 仍列为未验证，不作为 P0–P4 阻塞项。

## 15. 数据与计分来源

- usage ledger：`.oh-my-team/agents/<role>/learning/usage.jsonl`（portable，追加式）；跨设备按 projectID 合并，冲突取并集。
- 技能指标：注入命中、`skill_read`、任务中引用、验收结果；helpful/harmful 由 Chief 验收时记录一次（不额外调模型）。
- 文档指标：被 README/索引引用、被工具读取；没有“打开事件”时以引用/读取代替，只归档不删除。
- 记忆指标：冲突、过期、被 recall；由 tidy 自动处理。
- 重复错误：review 报告 + 测试失败聚合；第 2 次转测试/lint。
- 所有计分只产出“建议”，删除需确认（重复/被替代除外）。

## 16. 触发、补跑与时区

- L2 每日一次：按项目本地日期；当天首次活动触发；当天无活动则下次活动补跑最近一个未复盘日期，最多回溯 3 天。
- 多设备：`schedule.json` 记录 lastReviewDate + deviceID；项目锁 + 日期标记；queue 本地。
- 手动 `learning_review` 不受每日限制，但有冷却/每日上限。
- L3 curator：每周一次或空闲 2 小时；项目闲置 >30 天直接跳过，恢复后重新计时。
- 空闲 hook：60 秒防抖；只标记 + L1 即时写入；不调模型。

## 17. 审批、开关与用户控制

- 技能 candidate → active 需要 `learning_promote`（Chief/用户确认）；`learning_reject` 拒绝；candidate 30 天未处理归档。
- 开关：`dailyReflect`、`instantMemory`、`curatorAuto`、`wakeOnDone`、`workersManualLearning`；各自默认值写入文档。
- pin/保护：技能、记忆、文档可 pin；核心清单（插件代码、配置、机制、入口技能、内置技能）不可淘汰。
- curator 自动归档（archive 可恢复）；delete 需 Chief/用户确认；journal 可撤销。
- 每日复盘模型默认继承 Chief 会话模型；`dailyReflectModel` 可单独指定。

## 18. 失败、降级与观测

- 复盘失败：退避、最多 2 次、不阻塞主流程；记录 lastError。
- 脚本/CI 失败：不阻塞 OpenCode 请求；CI 失败阻断合并。
- 观测：每日复盘输入/输出字符、token 估算、技能命中/成功、归档/删除数量、死链数；由 `learning-report` 输出。
- 告警阈值：连续失败、token 超预算、文档死链 >0。

## 19. 迁移与兼容

- `skills.json` 新字段默认值：status=active、uses=0；旧技能自动迁移。
- P1 candidates/audit 保留；v2 统一复盘复用同一目录。
- harness 文档：P4 前只读；P4 删除 `harness/` 与根索引；`docs/plans` 保留决策记录；审查报告移入归档，不再索引。
- 旧链接：审计脚本报告并修复/删除。
- 数据版本：learning schema version；未知版本拒绝（已有）。

## 20. 已决决策（2026-12-11）

| 决策 | 结论 |
|---|---|
| 审批门 | Chief 自动审核；高风险/团队级变更在汇报中提示用户 |
| 记忆主题与自动召回 | P1 不做，保持单文件 + 按需 recall；P3 再评估 |
| curator | **自动归档**（archive 可恢复）；删除仍需 Chief/用户确认 |
| 每日复盘模型 | 默认继承 Chief 会话模型；可用 `dailyReflectModel` 单独配置 |
| 文档“打开”统计 | 无事件源，用引用/读取代替 |
