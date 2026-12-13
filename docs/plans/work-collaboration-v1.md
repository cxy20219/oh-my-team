# Work 协作 v1：重新设计

状态：已实现（v1.0.0，破坏性重写，不做兼容）。

## 1. 目标

把当前“session + prompt + 状态字符串”的派发模型，改成 DS-Bot 式的 **Work 驱动**：

- 一个 Work 只对应一个具体任务/问题；
- 任务、背景、附件、验收、边界在创建 Work 时一次绑定；
- worker 只看到本 Work 的信封和附件，不再从历史/旧附件猜测；
- 完成后结果自动返回 caller；缺信息必须 `work_ask`；
- 等待时结束回合，不轮询；
- 删除 `team_send / team_collect / team_mark / team_publish / team_report`。

非目标：group chat、IM、多 Main Bot、SQLite wait graph、claim-key 全图、revision merge、旧项目迁移。

## 2. Work 模型

```ts
type WorkStatus =
  | "queued" | "running" | "waiting_input"
  | "review" | "done" | "failed" | "cancelled";

interface WorkAttachment {
  name: string;
  path: string;      // project-relative, materialized under works/<id>/attachments/
  uri: string;       // file:// path for the host prompt
  sha256: string;
  purpose?: string;
}

interface Work {
  id: string;
  ref: string;                 // W1, W2...
  fromRole: string;
  toRole: string;
  goal: string;
  background: string;
  acceptance: string;
  boundaries?: string;
  attachments: WorkAttachment[];
  status: WorkStatus;
  result?: string;
  question?: string;
  answer?: string;
  requestId?: string;
  when: "now" | "queue";
  sessionID?: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  updatedAt: string;
}
```

存储：

```text
.oh-my-team/works.json                 # snapshot, atomic write, project lock
.oh-my-team/works/<workId>/attachments/  # materialized copies
```

- `works.json` 只保存 snapshot；每次 transition 原子写。
- 使用项目锁串行化 read-modify-write；跨进程安全由 lockfile 保证。
- 路径必须 project-local；symlink 拒绝。

## 3. 工具面

### 3.1 新工具

```text
work_delegate({ to, goal, background, acceptance, boundaries?,
                attachments?, attachmentNames?, requestId?, when? })
work_ask({ question, workId? })
work_answer({ answer, workId? })
work_cancel({ workId, reason? })
work_accept({ workId, result? })
work_note({ to, text })
work_status({ workId? })
```

- `to`：role 名；必须已有 session（由 team_spawn 创建）。
- `goal/background/acceptance` 必填；`boundaries` 可选。
- `attachments`：显式 `{name, purpose?, path?}`；`attachmentNames`：从**当前 user 消息**解析。
- 没有附件就是没有；不自动回看历史。
- `requestId`：幂等键；重复返回已有 Work。
- `work_delegate` 仅 Chief 可调用；worker 只能 `work_ask / work_note / work_status`（只看自己的 Work）。
- `when=queue`：worker 忙时排队；busy = running 或 waiting_input，review 不阻塞新 Work。
- `work_ask` 只允许当前 active Work 的 assignee；`work_answer` 只允许 caller。
- `work_accept` 只允许 caller/Chief，把 review 的 Work 置为 done；`work_cancel` 只允许 caller 或 Chief。
- v1 不做 parent/child、followUpTo、deliverTo=user；这些留到后续版本。
- `work_note` 单向记录，不唤醒。

### 3.2 保留/改造

```text
team_spawn   只创建/复用角色 agent、worktree、session；不再发送任务（不再有 prompt/files 参数）
team_status  session 概览 + work board
team_verify  可用 workId 绑定单个 Work 的 acceptance；结果写 note，不改 Work 状态
team_merge / team_cleanup / team_doctor / team_agents / team_permission / team_form
```

### 3.3 删除

```text
team_send / team_collect / team_mark / team_publish / team_report / team_migrate
```

所有引用、提示词、README、测试同步删除。

## 4. 附件规则

1. 自动解析只允许**当前最新 user 消息**；不扫描历史。
2. 多任务/多附件必须用 `attachmentNames` 或显式 `attachments` 逐任务绑定；不能把同一组附件广播给多个 worker。
3. 物化到 `.oh-my-team/works/<workId>/attachments/`，记录 sha256；worker 只拿到本 Work 的路径。
4. inbox 文件大小上限（单文件 20 MiB，总计 50 MiB）；超限拒绝。
5. 图片以 `file://` 附件形式随 worker prompt 发送；文本文件由 worker 读取。
6. 附件与 Work 生命周期绑定；Work 结束后文件保留，供验收/审计。

## 5. Work 信封

worker 收到的 prompt：

```text
[Work #W12 from Chief · 本次任务]
Goal: ...
Background / 已确认结论: ...
Attachments:
- image.png → .oh-my-team/works/<id>/attachments/image.png (purpose)
Acceptance: ...
Boundaries: ...
完成后用最终回答关闭本次工作；缺信息用 work_ask。
---
<goal 的正文>
```

- 信封是 user message，不写 system prompt；system prompt 只保留稳定的 team/role rules。
- worker 的最终回答自动关闭 Work，结果返回 caller。
- 阻塞时 `work_ask`：Work → waiting_input，caller 收到唤醒；`work_answer` 后 → running，继续原 session。

## 6. 生命周期与唤醒

```text
queued -> running -> waiting_input -> running -> review -> done
                         |                         └-> failed
                         └-> cancelled
```

- `work.delegate`：
  - 目标空闲：status=running，prompt worker。
  - 目标忙且 `when=queue`：status=queued，等待。
  - 目标忙且 `when=now`：拒绝并提示已有 active Work。
- worker 完成（execution.succeeded/idle/fallback）：
  - 取最后 assistant 文本作为 result；
  - status=review（默认）→ 唤醒 caller；
  - caller 验收后用 `work_accept` → done。
- worker `ask`：waiting_input，唤醒 caller；`answer` 唤醒 worker。
- cancel：cancelled，通知；不等待回复。
- 每个 transition 只发一次通知；删除 `notifiedStatus/lastActivityAt`。
- 队列：Work 完成后自动 pump 该 worker 的下一个 queued Work。

## 7. Prompt 分段

1. `TEAM_RULES`（共享、字节稳定）：Work 是唯一任务单元；只派具体任务；禁止感谢/确认/收尾/待命；缺信息 ask；等待结束回合。
2. `MAIN_RULES`（Chief）：拆分用户请求、绑定附件、建 Work、等待返回、验收；不接管 worker。
3. `WORKER_RULES`：只执行当前 Work；不用旧附件/旧任务；缺信息 ask；最终回答关闭；里程碑才更新。
4. Role identity / memory / skills 独立 section；Work 信封只追加到 user message。

## 8. Session / 状态

- Session 仍是执行器；`state.json` 保留 role、agent、worktree、sessionID、status。
- `current` 从 active Work.goal 派生；status 跟随 Work（queued/running/waiting_input/review/done）。
- `SESSION_STATE.md` 保留 session 状态；`work_status` 提供 Work board。work store 不覆盖该文件。
- `team_status` 返回 session + work board 摘要；`work_status` 返回单个 Work 详情/结果。

## 9. 事件映射

| host 事件 | Work 行为 |
|---|---|
| `session.execution.started` | 标记 queued/running Work started；不重复 prompt |
| `session.execution.succeeded` / `session.idle` | 关闭 running Work，写 result，通知 caller，pump queue |
| `session.execution.failed/interrupted` | Work failed，通知 caller |
| `permission.asked` / `form.created` | Work 保持 running；状态显示 blocked（不改变 Work status） |
| `session.compaction.ended` | 保留现有 prompt/memory 重建；Work 不变 |

## 10. 文件映射

```text
packages/opencode/src/works-store.ts       # Work 类型、store、锁、状态机
packages/opencode/src/works-attachments.ts # 物化、hash、大小限制
packages/opencode/src/work-envelope.ts     # 信封渲染
packages/opencode/src/work-board.ts        # board / status 渲染
packages/opencode/src/works-tools.ts       # work_* 工具注册
packages/opencode/src/index.ts             # 注册 + 事件映射
packages/opencode/src/tools.ts             # 删除旧 dispatch；spawn 改为只建 session
packages/opencode/src/chief-prompt.ts      # MAIN_RULES / 派活规则
packages/opencode/src/prompts.ts           # WORKER_RULES
```

## 11. 验收

1. 一条 user 消息两个任务/两个附件 → 两个 Work，各自只带对应附件。
2. 上一轮附件 + 本轮无附件 → 新 Work 不带旧附件。
3. worker 忙时 `when=queue` → 排队；完成后自动执行。
4. `work_ask` → caller 唤醒 → `work_answer` → worker 继续。
5. 重复 `requestId` → 只产生一个 Work。
6. work_ask/answer 的权限与恢复（v1 不做 parent/child）。
7. 重启恢复 queued/running Work；不重复执行 done。
8. 删除旧工具后 typecheck/lint/test/prompts/skills/audit 全绿。
9. Prompt cache：TEAM/role rules 稳定；信封只追加；compaction 后完整重建。

## 12. 实施阶段

1. works-store + works-attachments + works-tools + 单测。
2. work-envelope + work-board + 提示词。
3. index 事件映射 + 删除旧 wake/status 去重。
4. tools.ts 删除旧 dispatch；spawn 改造；状态/board。
5. 测试重写/删除旧 API 测试；README/CHANGELOG。
6. 全量验证、live smoke、v1.0.0 发布。

## 13. v1.0.3 tools 收尾语义

- 完成/失败通知按 caller 缓冲 2.5s（`OH_MY_TEAM_WORK_NOTICE_MS`，0–30000；0=立即）；ask/answer 立即发送。
- `finishActiveWork` / `failActiveWork` 用进程内 in-flight Map 合并并发调用；结果优先读 assistant snapshot，缺失才读 session context。
- 目标 session 必须属于当前 project、目录在项目内、且不是 subagent；校验失败时 delegate 拒绝，通知/queue pump 只 WARN 跳过。
- 非 Chief context hook 删除管理工具（`work_delegate` / `work_accept` / `work_cancel` / `work_answer`，`team_plan` / `team_spawn` / `team_verify` / `team_merge` / `team_cleanup` 及点/下划线变体）。
- 终态 Work 归档到 `works-archive.jsonl`；`work_status` 未命中 active 时回退归档并标 `archived (read-only)`。
- `team_verify` 的 `workId` 只接受 running/waiting_input/review；写 note，不改 Work 状态。
- 可选 `sharp` 安装时对图片附件降采样。
