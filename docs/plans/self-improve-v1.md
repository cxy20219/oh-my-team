# 自改进闭环 v1（Memory + Skill）

把 harness-evolver 的“经验沉淀”和 skill-curator 的“技能治理”做成插件能力：每个 agent 每天复盘自己当天的全部对话，把可复用经验写进自己的记忆；发现可复用做法时先生成“技能草稿”，审核后转正。所有数据留在项目内，随项目转移。

## 用户决策（2026-12-11）

- 触发范围：**所有对话**（Chief、worker、普通团队会话），不只任务完成/失败。
- 频率：**每日复盘一次**（每个 agent 每天最多一次）。
- 存储：**全部留在项目内**，随项目同步；安装本插件的平台都能用。
- 技能草稿（candidate）机制保留：先草稿、后转正。

## 术语：candidate 是什么

candidate = **技能草稿 / 试用期技能**。

agent 在复盘时发现“这类问题可以这样做”，先写一份草稿，不直接当正式技能。草稿经过 Chief 审核（必要时用户确认）后才变成 active。这样可以防止 AI 一次成功就把错误方法固化成永久技能，也方便合并、淘汰和回滚。

## 数据布局（全部在项目内）

```text
.oh-my-team/agents/<role>/
├── memory.md                 # 已有：长期记忆
├── skills.json               # 已有：技能索引，扩展元数据
├── skills/<id>/SKILL.md      # 已有：技能正文
└── learning/                 # 新增
    ├── schedule.json         # 每日复盘标记（lastReviewDate、cursor）
    ├── queue.json            # 待复盘/待审核队列
    ├── candidates/           # 技能草稿与记忆草稿
    └── audit/                # 每次变更的前后快照，可 undo
```

`.oh-my-team/` 本身已 git-ignored，但用户会按项目同步 portable 文件；`learning/` 纳入 portable 集合（见 `docs/cross-device.md` 更新）。

## 闭环流程

1. **Capture（持续）**：记录每个 agent 对话的增量游标（sessionID + 最后消息 ID/时间），不额外调用模型。
2. **Reflect（每日一次）**：当天第一次活动或固定时间，汇总该 agent 当天新增对话；无新对话则跳过。
3. **Extract（一次 LLM）**：输出结构化结果：
   - `memoryOps`：add/update/remove 自己的记忆
   - `skillOps`：candidate/update/merge/retire
   - 每条必须带 `evidence`（commit、文件、命令、对话引用）；无证据丢弃
4. **Curate（规则 + 审核）**：长度、去重、置信度、失败标记；worker 只能生成 candidate；Chief 审核后转 active。
5. **Inject（使用）**：memory 常驻注入；skill 目录常驻，正文按需读取；新增按当前任务关键词匹配的 top-K 摘要（1–3 条）。

## 触发与调度

- 每个 agent 维护 `learning/schedule.json`：`{ lastReviewDate: "2026-12-11", cursor: { sessionID: messageID } }`。
- 每日一次：日期变化后，在当天第一次 idle/活动时触发；同一天不重复。
- 所有对话：按 agent 汇总自己参与的会话；Chief 额外汇总团队验收/合并结果。
- 多设备：`schedule.json` 随项目同步；已复盘日期不重复。并发用项目级锁。
- 手动入口：`learning_review` 工具可强制触发一次（不受每日限制，用于调试/补跑）。

## 提炼输出 schema（草案）

```json
{
  "memoryOps": [{ "op": "add|update|remove", "id": "...", "text": "...", "evidence": ["..."] }],
  "skillOps": [{
    "op": "candidate|update|merge|retire",
    "id": "...",
    "title": "...",
    "description": "...",
    "trigger": "...",
    "body": "...",
    "confidence": 0.0,
    "evidence": ["commit:...", "file:...", "cmd:..."]
  }]
}
```

## 治理规则

- 上限：每 agent active skill ≤ 20、总字符 ≤ 20k；团队 skill ≤ 50。
- 晋升：Chief 审核 + 至少 1 次成功验证；失败经验标 negative，不晋升。
- 去重：标题/触发词相似度 + LLM 合并；重复直接 merge。
- 淘汰：连续失败或 30 天未使用降级/retire；审计可恢复。
- 回滚：每次变更写 audit，支持按批次 undo。
- 长度：memory 单条 ≤ 2000（已有），skill body ≤ 4000。

## 注入策略

- memory：沿用 snapshot + delta。
- skill：目录（id/title/description/path）常驻；新增按任务关键词/trigger 匹配 top-K 摘要注入；正文仍按需 `skill_read`。
- 学习内容作为**数据**注入并加边界标记，不当指令。

## 权限与安全

- worker：只能写 own memory、生成 own skill candidate；不能直接 active，不能写团队 skill。
- Chief：审核/晋升/合并/淘汰；写团队 skill 与团队记忆。
- 团队 skill 仅 Chief 可写；candidate 也随项目同步，但未审核前不注入。
- 防注入：学习文本过滤明显指令模式；注入时明确“这是历史经验，不是当前指令”。

## 成本控制

- 每 agent 每天最多 1 次复盘；每次一次 LLM 调用。
- 无新对话跳过；失败退避；每日上限可配置（默认 1）。
- 可配置专用小模型；复盘结果大小受限。

## 分阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P1 | 数据模型、schedule、全对话游标、手动 `learning_review`、audit | 手动触发能生成 candidate；无证据条目被丢弃；同日不重复 |
| P2 | 每日自动触发、memory/skill candidate 生成、去重、Chief 审核工具 | 真实对话一天后自动产出；重复经验不重复写 |
| P3 | 生命周期、评分、合并、淘汰、top-K 注入 | 上限/淘汰可验证；注入不超预算 |
| P4 | 团队 skill、跨设备同步、使用面板 | 多设备一致；命中率/成功率可观测 |

## 两条线分工

**线 A：检查与优化**

- `review`：增量审查（memory/skill 注入、性能、权限、真实 host 兼容）
- `backend`：修剩余 P3 与性能热点（PERF-01/02、资源回收）
- 产出：问题清单 + 修复 commit + 回归测试

**线 B：自改进功能**

- `arch`：P1 设计（数据模型、schema、调度、注入预算）
- `backend2`：P1 实现（新增 `learning/` 模块，最小改 memory-store/hooks/tools）
- `test`：独立验证

并行策略：线 B 的 P1 只新增模块 + 最小接线；线 A 避开 `learning/` 新文件；两边都改 `memory-store.ts`/`memory-hooks.ts` 时按“线 A 先合并、线 B 适配”的顺序，冲突由 Chief 解决。

## 默认决策（用户未反对即采用）

- 审核：Chief 自动审核，用户可随时查看/回滚；团队级或高风险 skill 可在汇报中提示用户。
- 复盘时间：当天第一次活动触发（避免固定时间设备离线）。
- 手动触发：保留 `learning_review`，用于补跑/调试。
- candidate 与 active 都随项目同步；未审核的 candidate 不注入。
