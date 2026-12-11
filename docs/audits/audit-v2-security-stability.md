# v2 安全与稳定性综合评估

- 审查基线：master `591f486`（`feat: complete weekly curator, model config, weekly tidy and docs index`，plugin-43）
- 审查日期：2026-12-11
- 范围：`packages/opencode/src/**`、`packages/core/src/**`、`scripts/**`、`docs/plans/final-plan-v2.md`、现有测试
- 方式：只读代码审查 + 临时项目/fake Ctx POC + 基线命令；未修改产品代码、测试或配置，仅新增本报告

## 结论摘要

- **未发现 P0 级即时阻断问题。**
- 共 4 个 P1，均已在临时项目中复现：
  1. **CUR-01**：curator 用未校验的 `skills.json` id 做 `rename`，id 含 `..` 可把项目内/外目录移入 `.oh-my-team`；插件默认每周自动运行。
  2. **CUR-02**：curator 把“没有任何 usage 记录”直接视为 >30 天未用；首次周检查会把所有没有 usage 的活跃技能归档，缺少创建时间宽限。
  3. **DAILY-01**：每日复盘 `skipped-no-new` 仍把 `lastReviewDate` 写成今天；当天后续新消息永远不再复盘；`dailyAttempts` 也使失败当天无法重试。
  4. **AUDIT-01**：`reconcileAudits` / `undoBatch` 信任 audit 文件里的 `change.path`，只做项目内检查；伪造的 prepared audit 可在下一次 review 时覆盖项目文件（POC 覆盖了 README）。
- P2 主要集中在：candidate 晋升缺少 audit/hash 绑定和项目锁、memory candidate 没有转正路径、schedule 合并没有锁、success/failure 归因到全部 active skill、wake manager/blocker 未做项目/边界校验、curator 没有插件侧项目闲置冻结、secret 过滤覆盖不足、legacy Chief 别名/损坏 project.json、team_wait 依赖 outcome。
- 正向结论：watcher 引用计数、state mutator、workspace/role 缓存、skill 读路径上限与边界转义、`team_collect` 有界输出、install staging、lint/validate/audit 脚本均正常；73 files / 282 tests 全绿，但这些测试未覆盖上述 P1/P2 路径。

## 测试基线

| 命令 | 退出码 | 结果 |
|---|---|---|
| `pnpm typecheck` | 0 | `tsc -b --pretty false` 无输出 |
| `pnpm test` | 0 | **73 files / 282 tests 全部通过**（6.70s） |
| `pnpm lint` | 0 | `lint: ok (4 rules, 2 files)` |
| `pnpm audit:docs` | 0 | 0 dead links / 0 long docs / 0 unscripted |
| `pnpm validate:resources` | 0 | 0 errors / 0 warnings |

环境：macOS、Node `v26.0.0`、pnpm `11.5.0`、OpenCode CLI `2.3.2`（依赖 `@opencode/plugin@2.5.1`）。未跑真实 OpenCode 2.5.1 Desktop E2E；见「未验证项」。

## P1 问题（含复现证据）

### P1-01 CUR-01：curator 使用未校验 skill id 做 rename，路径可逃逸

**位置**
- `packages/opencode/src/learning-curate.ts:58-138`：直接读原始 `skills.json`，`skill.id` 未校验；`from = join(role/skills, skill.id)`、`to = join(role/archive/skills, skill.id)`，`:117-129` 直接 `rename`。
- `scripts/curate.mjs:89-187`：脚本复制了同一逻辑，`from/to` 同样未校验。
- `packages/opencode/src/learning-curate.ts:149-167`：`maybeRunWeeklyCurator` 在每周（首次基线后）自动调用；`memory-hooks.ts:366-370` 默认 `curatorAuto !== false`。

**触发条件 / POC**
在临时项目写入：

```json
{"skills":[
  {"id":"new","title":"new","path":"skills/new/SKILL.md"},
  {"id":"../../../../src","title":"src","path":"skills/src/SKILL.md"}
]}
```

并创建 `src/marker.txt`，调用 `curateLearning(root, Date.now())`。结果：

```json
{"curator":{"archived":[
  {"role":"backend","id":"new","reason":"stale"},
  {"role":"backend","id":"../../../../src","reason":"stale"}
]},"srcStillExists":false,"archived":["new"],"index":{"skills":[]}}
```

`src/marker.txt` 实际被移动到 `<root>/.oh-my-team/src/marker.txt`。`from` 的 `..` 可以继续增加以指向项目外；`rename` 是移动，不是删除，但会把用户目录从原位移走，且默认由 weekly curator 自动触发。

**影响**
- 恶意/错误/旧格式的 `skills.json` 可让插件自动把项目内甚至项目外目录移入 `.oh-my-team`；用户看到源码/目录消失。
- 插件不校验 skill id/path，与 `readSkillIndex` 的防护不一致（`memory-store.ts:931-1046` 会拒绝 `..`/非法 path，但 curator 绕过了它）。
- 脚本 `pnpm curate` 同样可被利用；`--root` 也没有项目 marker 检查。

**修复建议**
- curator 只使用 `readSkillIndex` 验证后的 active 条目；id 必须是 `^[a-z0-9][a-z0-9._-]{0,63}$`，禁止 `.`/`..`/分隔符。
- 对 `from`/`to` 做 `assertProjectLocal` + 直接子目录校验（`relative` 单组件），lstat 拒绝 symlink；对 `skills.json` 本身也做 containment/lstat。
- 删除 `scripts/curate.mjs` 中的重复归档逻辑，改为调用同一 `curateLearning`/共享安全函数；加 `--dry-run` 默认或强制 dry-run 后再确认。
- 增加 `id: "../../../../src"`、symlink skills dir、`--root` 指向非项目的回归测试。

### P1-02 CUR-02：没有 usage 记录的技能被立即视为 30 天未用并归档

**位置**
- `packages/opencode/src/learning-curate.ts:68-78`：stats 只从 usage 事件构建。
- `packages/opencode/src/learning-curate.ts:88-89`：`const stale = !item.last || now - Date.parse(item.last) > STALE;`
- `scripts/curate.mjs:127-135` 同样逻辑。
- `maybeRunWeeklyCurator` 首次只写 baseline，7 天后才执行 `curateLearning`（`learning-curate.ts:149-167`）。

**触发条件 / POC**
临时项目中只有 `skills.json` 和一个 `new` skill 目录，没有 `usage.jsonl`。调用 `curateLearning`：

```text
archived = [{ role: "backend", id: "new", reason: "stale" }]
skills.json = {"skills":[]}
```

即使技能是今天刚创建、从未被读取，也会因 `!last` 归档；所有旧/手工技能在首次周检查后都会消失（archive 可恢复）。

**影响**
- 新安装/升级后，原有 active skills 没有历史 usage，首周就被批量归档，用户看到技能突然消失。
- 与计划 §8“30 天未用”不符：没有“创建/晋升时间”的 30 天宽限；`last` 为空不应等于已过期。
- 自动 curator 每周运行，故不是一次性人工误操作。

**修复建议**
- 在 `skills.json` 或 usage 中记录 `createdAt`/`promotedAt`/`lastUsed`；没有 usage 时以创建时间为起点，至少给 30 天宽限。
- 对没有时间戳的旧技能不自动归档，只输出“needs-review”并保留；首次 curator 只做 dry-run/报告。
- `scripts/curate` 与插件共用同一逻辑；加“刚创建但未使用”“旧技能无时间戳”测试。

### P1-03 DAILY-01：`skipped-no-new` 仍标记当天已复盘，后续消息不再处理

**位置**
- `packages/opencode/src/learning-tools.ts:386-425`：`runDailyLearning` 在 `runReview` 返回 skipped 后仍写 `lastReviewDate: today`。
- `packages/opencode/src/learning-tools.ts:400-404`：`dailyAttempts` 在调用前写入，失败/跳过都不清除。
- `packages/opencode/src/learning-tools.ts:187-194`：`markSkipped` 只写 `lastCheckedAt/lastResult`，但随后被 `runDailyLearning` 的 `lastReviewDate` 覆盖。
- `memory-hooks.ts:359-362`：idle 触发。

**触发条件 / POC**
fake Ctx 第一次 `context` 返回空消息：

```text
first  = {ran:true, reason:"skipped-no-new"}
second = {ran:false, reason:"already-reviewed"}
lastReviewDate = "2026-12-11"
cursor = {}
```

随后给同一 session 增加真实消息，仍不会再复盘；`dailyAttempts` 也会让失败后的同一天重试返回 `already-attempted`（代码 401-404），与计划“失败最多 2 次、退避”不符。

**影响**
- 当天第一次 idle 没有新消息（很常见，例如只发生了一次工具/系统消息）就把当天标记为已复盘；当天后续真正的工作/纠正/失败不会再进入 L2。
- 失败当天同样被 `dailyAttempts` 锁死，必须重启进程/次日才重试；每日复盘核心数据丢失。
- POC 使用真实 `runDailyLearning` + 临时文件，非仅静态推断。

**修复建议**
- 只有 committed 才写 `lastReviewDate`/`lastReviewAt`；skipped 只写 `lastCheckedAt` + `lastResult`。
- `dailyAttempts` 在 skipped/failed 时删除或使用短退避，不要永久锁定当天；失败走重试队列和 `nextRunAt`。
- 每日调度用 queue/claim + revision，避免 skip 与后续消息竞争；增加“先空后新消息”“生成失败后重试”测试。

### P1-04 AUDIT-01：audit 恢复/撤销信任 `change.path`，可覆盖项目文件

**位置**
- `packages/opencode/src/learning-audit.ts:363-408`：`reconcileAudits` 对 prepared audit 的每个 `change.path` 做 `join(root, path)`，只检查 hash；`states.some(after)` 时对 `change.before` 执行 `writeTextAtomic/rm`。
- `packages/opencode/src/learning-audit.ts:277-319`：`undoBatch` 同样信任 `change.path`，只做 `assertProjectLocal`。
- `packages/opencode/src/learning-tools.ts:224-228`：每次 review 前自动调用 `reconcileAudits`。

**触发条件 / POC**
写入一个 prepared audit，changes 为：

```json
[
  { "path": "README.md", "before": "pwned\n", "after": "<当前 README>", "beforeHash": "...", "afterHash": "..." },
  { "path": ".oh-my-team/agents/backend/learning/audit/keep.json", "before": "second-before\n", "after": "second-after\n", "beforeHash": "...", "afterHash": "different" }
]
```

调用 `reconcileAudits` 结果：

```json
{"result":{"committed":0,"rolledBack":1,"removed":0},"readmeAfter":"pwned\n"}
```

`README.md` 被覆盖为攻击者 `before`。真实 `learning_review` 在 `learning-tools.ts:226` 自动调用该函数；恶意 repo 可提交 `.oh-my-team/agents/<role>/learning/audit/*.json`，用户触发一次 review 即生效。

**影响**
- 任意项目内文件（source、config、project.json、state.json）可在自动 review 时被恢复/覆盖；`undoBatch` 也可手动触发。
- 与 SEC-08“仓库自带 `.oh-my-team` 信任”叠加：不需要用户执行显式 undo；每日 review 就会执行。
- `change.path` 没有限制在 `learning/candidates`，也没有检查 role/batch 归属。

**修复建议**
- audit 的 `change.path` 必须在 `agents/<role>/learning/candidates/` 下，且为直接子文件；`reconcile`/`undo` 统一使用 `relative` + `assertProjectLocal` + lstat，拒绝绝对路径/`..`/symlink。
- 对 `before/after` 校验 role/scope、batch 归属和大小；不在候选目录的变更一律标记 invalid，不写文件。
- `reconcileAudits` 只修复 prepared audit 的候选文件，不得删除/覆盖其它路径；增加 POC 回归测试。

## P2 问题

### P2-01 PROMOTE-01：candidate 晋升没有 audit/hash 绑定，也没有项目锁

**位置**
- `packages/opencode/src/learning-promote.ts:134-245`：读取 candidate 后直接写 `SKILL.md`、`skills.json`，再写 candidate/audit；`readSkills` 使用原始索引。
- `packages/opencode/src/learning-promote.ts:198-210`：active 写入发生在 candidate 状态/audit 之前，没有 rollback。
- `packages/opencode/test/learning-promote.test.ts:77`：测试 fixture `auditBatch:null` 仍可晋升。

**触发/影响**：候选文件可在 review 后被同权 agent 修改；`promote` 不校验 `contentHash`、`auditBatch` 是否 committed，也不校验候选 `scope/role`，晋升后 active skill 立即进入系统目录。两个并发 promote/curator 会丢更新；skills.json 写入失败会留下 orphan SKILL.md。计划 §17/§19 要求审批 + audit + 可回滚；当前只实现“手动调用”，没有绑定。

**修复建议**：晋升放在 `withMemoryProjectLock` 内；先校验 `candidate.contentHash` 与 candidate 内容、`auditBatch` 存在且 committed、scope/role 匹配；先写 audit/prepared，再写 active，失败回滚；复用 `readSkillIndex` 校验；加篡改 candidate、并发 promote、audit 失败测试。

### P2-02 MEMORY-01：memoryOps candidate 没有转正路径

**位置**：`packages/opencode/src/learning-extract.ts:408-418` 生成 memory candidate；`learning-promote.ts:141-143` 明确拒绝非 skill candidate；`learning-tools.ts:474-529` 的 promote 只调用 skill 晋升。

**触发/影响**：L2 每日复盘的 `memoryOps` 永远停留在 `learning/candidates/`，`memory.md` 不会更新；计划 §17/§164 声称 P2 完成“agent skill 与 memory 转正”，实际 memory self-improve 没有可用路径。用户会误以为记忆已学习。

**修复建议**：增加 Chief-only memory candidate promote（或明确 P2 只支持 skill 并改写文案）；把 memory candidate 的 ops 经 `mutateMemory` 应用，带 audit/hash、scope/role 校验和 project lock；补测试。

### P2-03 SCHED-01：schedule 读改写没有锁，daily 写入在项目锁外

**位置**
- `packages/opencode/src/learning-store.ts:406-453`：`mergeSchedule` 读 `readSchedule` 后直接 `writeSchedule`，没有项目锁。
- `packages/opencode/src/learning-tools.ts:418-425`：`runDailyLearning` 在 `runReview`（内部已 commit）之后再次写 schedule，位于项目锁外；`markFailed`/`markSkipped` 也无锁。
- `learning-tools.ts:313-321`：revision 变化只记录 WARN，不重试/不放弃。

**触发/影响**：并发每日复盘、手动 review、promote/curator 时 schedule 的 cursor/lastReviewDate/manual 可能被旧快照覆盖；跨设备 schedule 也可能回退。引擎会重复/漏复盘，cursor 与 audit 不一致。

**修复建议**：`mergeSchedule`/`markFailed`/`markSkipped` 统一在 `withMemoryProjectLock` 内；commit 用 revision/CAS，过期时重读 cursor 或拒绝；runDailyLearning 的收尾写入与 review commit 合并为一个事务；加并发 daily/manual 测试。

### P2-04 USAGE-01：session 级 success/failure 会归因到全部 active skill

**位置**
- `packages/opencode/src/learning-usage.ts:41-68`：有 `sessionID` 时只有 `onlyRead` 为 true 且无 read 才返回空；否则无 read 时仍对全部 active skills 写事件。
- `packages/opencode/src/index.ts:467-480`：execution succeeded/failed/interrupted 调用 `recordSkillOutcome` 未传 `onlyRead`。
- `packages/opencode/src/tools.ts:1185-1192`：`team_verify` 的 success/failure 同样未传 `onlyRead`。

**触发/影响**：worker 没读过任何 skill 时，一次 task 成功/失败会给该 role 的所有 active skills 记 success/failure；curator 可能因与技能无关的失败把全部技能归档。技能指标失真，feedback 语义与 `self-improve-final` 的“任务中引用/验收结果”不一致。

**修复建议**：session 级 outcome 默认 `onlyRead: true`；显式全量归因只允许 Chief/管理操作并记录 audit；`team_verify` success/failure 也按 read 集合；增加“无 read 时不写”“有 read 时只写 read”测试。

### P2-05 WAKE-01：managerSessionID 未做项目校验，wake blocker 原样进入 Chief prompt

**位置**
- `packages/opencode/src/index.ts:507-513`：`createWakeNotifier.send` 直接把 `managerSessionID` 传给 `ctx.session.prompt`，没有 `ensureProjectSession`/顶层/Chief 校验。
- `packages/opencode/src/wake.ts:51-62`：`wakeText` 把 `entry.blocker` 原样单行化后放入文本（clipped 240），没有数据边界/转义。

**触发/影响**：伪造/误拷贝 state 的 `managerSessionID` 可让插件向其它项目的 session 发送 steer 消息；`team_verify` 的 stderr/blocker 可包含 repo 控制的指令，被 wake 送进 Chief 的用户消息上下文。跨项目边界和 prompt injection 风险。

**修复建议**：wake 前用 `ctx.session.get` + projectID/顶层/agent 校验 manager；拒绝 foreign session；blocker 不作为可执行文本，使用明确的“worker data”边界/转义，或只发固定摘要；增加 foreign manager、blocker 注入测试。

### P2-06 CUR-03：插件 weekly curator 缺少项目闲置冻结

**位置**
- `packages/opencode/src/learning-curate.ts:149-167`：`maybeRunWeeklyCurator` 只检查 `lastRunAt`，没有 `lastProjectActivity`/30 天冻结。
- `scripts/curate.mjs:79-85` 已有 `latestActivity` 冻结，两者行为不一致。
- `docs/plans/final-plan-v2.md:46-49,192` 明确要求项目 >30 天无会话/任务时跳过、恢复后重新计时。

**触发/影响**：项目长期闲置后首次唤醒 idle 会执行 curator，按旧 lastUsed 归档技能，违背“闲置期不计入未使用、恢复后重新计时”。

**修复建议**：插件侧复用 `scripts/curate` 的 activity 检查（state/plan/team memory/usage mtime），或在 state 记录 lastProjectActivity；>30 天直接跳过并只写 baseline；恢复后重置计时；加 idle-gap 测试。

### P2-07 SECRET-01：secret 过滤覆盖不足，L1/L2 可持久化常见密钥

**位置**
- `packages/opencode/src/learning-extract.ts:54-63`：仅 `sk-`、`ghp_`、`xox*`、PEM、`password=`、`bearer` 六类。
- `packages/opencode/src/memory-hooks.ts:81-103`：L1 把 latest user text 直接写 memory，只调用上述过滤。
- `packages/opencode/src/learning-extract.ts:389-405`：memory `update` 分支只校验长度，不调用 `containsSecretText`（add 分支在 361 才检查）。

**POC**：`containsSecretText` 对以下返回 false：

```json
{"AKIAIOSFODNN7EXAMPLE":false,"password: hunter2":false,"postgres://user:secret@host/db":false}
```

**影响**：AWS access key、`password:`/`secret:` 配置、数据库 URL 等可直接进入 L1 团队记忆或 memory candidate；team memory 会注入所有会话，造成 secret 持久化/泄露。

**修复建议**：扩展 cloud/JWT/DB URL/`password:`/`secret:`/`token:`/`.env` 赋值模式；对 memory update 同样检查；L1 命中敏感模式时拒绝或要求用户确认；secret 过滤是 best-effort，禁止把“过滤通过”当安全保证；增加上述样本测试。

### P2-08 CHIEF-01：legacy 别名用正则判断，非十六进制 projectID/损坏 project.json 仍会失配

**位置**
- `packages/opencode/src/team-role.ts:15-17`：`isCanonicalChiefAgentID` 使用 `^team-[0-9a-f]{8}-chief$`。
- `packages/opencode/src/chief-id.ts:72-101`：`resolveChiefAgentID` 先 `ensureProjectInfo`，再 `upsertProjectChiefAgent`，两次独立事务。
- `packages/opencode/src/project-store.ts:46-85`：`readProject` 吞掉 JSON/parse 错误返回 undefined。

**触发/影响**：projectID 为 `stable-project-id` 时派生 `team-stablepr-chief`，不匹配正则，旧 `chief` 会话丢失 memory/tools；损坏 project.json 时两次 `loadProjectInfo` 会生成不同 projectID，并写入“A 的 projectID + B 的 chiefAgent”不一致状态。已有 INC-02 保留名修复，但这两个兼容性边界仍在。

**修复建议**：用 `derivedChiefAgentID(project.projectID)` 精确比较并持久化 `legacyAliasAllowed` 标记；`resolveChiefAgentID` 在单个 `updateProjectInfo` mutator 内完成解析/写入；损坏 project.json 备份并中止，不静默生成新 ID；加非 hex projectID、损坏文件测试。

### P2-09 WAIT-01：`team_wait` 的 final 依赖 `outcome`，无 outcome/无 sessionID 会等满超时

**位置**
- `packages/opencode/src/tools.ts:412-415`：`final = !running && Boolean(info.outcome) && ...`；`session.status === "review"` 且 `info.outcome` 为空时不算 final。
- `packages/opencode/src/tools.ts:940-980`：无 `sessionID` 只写 `"no sessionID"`，不增加 `finished`；每轮顺序 `liveStatus`。

**触发/影响**：host 不提供 outcome 或 planned role 未建 session 时，`team_wait` 可能一直等到默认 30 分钟；Chief 误以为 worker 未完成，重复发送/阻塞。`status` 的 stale 语义测试通过，但 wait 的完成条件未覆盖。

**修复建议**：把 `session.status === "review"`/`done` 作为 final 的充分条件（outcome 只作为标签）；无 sessionID 立即返回明确错误/跳过；每轮并行 `Promise.all`；增加 no-outcome/no-session 测试。

## P3 问题

### P3-01 STATE-01：`updateTeamState` 读取失败仍静默 no-op

`packages/core/src/state.ts:154-166` 捕获所有读取/解析错误并 `return undefined`，不区分 ENOENT 与损坏；state 损坏期间事件静默停止。建议 ENOENT no-op、其它错误记录 ERROR/抛出，补损坏 state 事件测试。

### P3-02 CROSS-01：bootstrap 先创建 session、最后才写 state，部分失败会累积孤儿

`packages/opencode/src/cross-device.ts:229-299` 逐 role create，`341-368` 才一次性写 state；进程崩溃或 `updateTeamState` 失败时，已创建但未绑定的 session 成为孤儿，重试再建。建议每个成功创建立即增量写/最后 finally 落盘，或按 metadata 查找复用；补部分失败测试。

### P3-03 INSTALL-01：安装副本仍 symlink `@opencode/plugin` 到 checkout

`scripts/install-opencode.mjs:32-36` 将 `@opencode/plugin` symlink 到仓库 `packages/opencode/node_modules`；移动/删除 checkout 后安装副本失效，且不是真正 self-contained。建议安装时复制/resolve 依赖，或在文档/verify 中明确依赖 checkout；加移动 checkout 的验证。

### P3-04 LINT-01：lint 对运行时 prompt 的规则在干净 checkout 中不生效

`scripts/lint.mjs:9-29` 扫描 `.oh-my-team/agents` 的 harness-evolver/AGENTS 规则，但 CI 的干净 checkout 没有该目录（run 输出 `2 files`）；真实项目的 `.oh-my-team/agents/chief/prompt.md` 仍可含 harness-evolver。建议在 `team-init`/verify 中运行同样的 prompt lint，或把 runtime prompt 作为测试 fixture。

### P3-05 DUP-01：`learning` 工具重复注册 `promote`/`reject`

`packages/opencode/src/learning-tools.ts:474-529` 与 `628-687` 定义了两套同名 `promote`/`reject`；测试用 Map 覆盖为后者，真实 host 的重复注册行为未验证，且前一套是 dead code。建议删除重复定义并加 `ctx.tool.list()` 断言。

### P3-06 SCRIPT-01：`scripts/curate --root` 没有项目 marker/路径保护

`scripts/curate.mjs:7-10` 接受任意 `--root`，`89-187` 直接按结构读 `skills.json`/rename；用户误传 `/`、`$HOME` 或非项目目录时可能误操作。建议要求 `.oh-my-team/project.json`/安装 marker，拒绝根/家目录/仓库祖先；默认 dry-run。

## 重点链路核对

| 链路 | 结论 |
|---|---|
| L1 即时记忆 | 写入路径有长度/scope/secret 基本防护，但 secret 模式覆盖不足；`不要/应该` 等宽泛关键词可能造成噪声（P2 SECRET-01） |
| L2 每日复盘 | 失败/跳过状态机有 P1（DAILY-01）；schedule 合并无锁（P2 SCHED-01）；输入 ≥24K + memory 20K，超过 plan §4 的 12K 预算；`collectLearningBatch` 仍加载完整 session 后再截断 |
| candidate/promote | candidate 不进 system prompt、catalog 拼接有边界转义（已修 SELF-02）；但 promote 无 audit/hash 绑定、无锁、active 先于 audit（P2 PROMOTE-01）；memoryOps 无转正路径（P2 MEMORY-01） |
| curator | 路径穿越/无 usage 即归档/无插件闲置冻结（P1 CUR-01/02、P2 CUR-03）；脚本与插件逻辑漂移 |
| wake/steer | 聚合/防重/失败不 rollback 有测试；managerSessionID 未校验、blocker 原样进入 Chief prompt（P2 WAKE-01）；steer 用于 spawn/send 会插话忙会话，建议明确产品语义 |
| state/queue/锁 | state mutator、watcher 引用计数、workspace/role 缓存正常；schedule/promote/curate 有锁缺口（P2 SCHED-01/PROMOTE-01） |
| watcher | INC-01 已修：`watchers` refcount/cleanup 测试通过；多 location cleanup 不再停共享订阅（已验证） |
| 跨设备/Chief | 跨设备 bootstrap 有缓存/逐角色继续；部分失败仍可能孤儿（P3 CROSS-01）；legacy/损坏 project 仍失配（P2 CHIEF-01） |
| status live/stale | busy→running/stale=false、非运行 5 分钟→stale 测试通过；wait 的 final 依赖 outcome、无 session 不结束（P2 WAIT-01） |
| 安装/脚本 | install staging/marker/目标校验通过；`@opencode/plugin` symlink、`curate --root`、lint runtime prompt 仍有 P3 |

## 测试覆盖缺口

| 区域 | 现状 | 缺口 |
|---|---|---|
| curator | `learning-curate.test`/`curator-regression` 覆盖 failure/harmful/成功和 weekly baseline | 未覆盖无 usage 的旧技能、`skill.id="../../..."`、symlink skills.json、`--root` 非项目、插件 idle 冻结 |
| learning daily | 覆盖 committed、disabled、maybe claim | 未覆盖 `skipped-no-new` 后的 `lastReviewDate`、失败当天重试、schedule 并发、mergeSchedule/CAS |
| audited undo/reconcile | 覆盖 candidate 路径、hash 变化、prepared 恢复 | 未覆盖 `path:"README.md"`/`state.json`、绝对路径、symlink、role 归属 |
| promote | 覆盖正常晋升/拒绝/feedback | fixture `auditBatch:null` 仍晋升；未覆盖 contentHash 篡改、并发 promote、audit 写失败回滚、memory candidate |
| usage/feedback | 覆盖 skillID、mark done/blocked onlyRead、verify failure harmful | 未覆盖无 read 时 execution success/failure 是否只归因 read；未覆盖 task failure 归因全部 active |
| wake | 覆盖聚合/防重/失败不 rollback/no manager | 未覆盖 foreign manager、blocker prompt injection、steer 忙会话 |
| wait/status | 覆盖 live busy/stale | 未覆盖 no-outcome review、no-session role、并行轮询 |
| scripts | install/lint/validate/audit 基线通过 | 未覆盖 curate root、curator 路径、runtime prompt lint |

## 已验证 / 无发现项

- `pnpm typecheck`、`pnpm test`（73 files / 282 tests）、`pnpm lint`、`pnpm audit:docs`、`pnpm validate:resources` 全部通过。
- watcher 引用计数/cleanup：`verification-inc01-watcher.test.ts` 通过；共享 root 单 location cleanup 不再 abort 其它 location。
- state mutator/`markSession` 的 stale writer 测试通过；`updateTeamState` 写队列清理正常（读取错误静默另列 P3）。
- workspace/role 缓存、`team_collect` 有界输出、`session-latest` 有界缓存、skill `readSkillIndex` active/path/长度/边界转义、`readSkill` 256 KiB 截断均有测试/代码验证。
- install staging/marker/目标校验测试通过；`scripts/validate-resources` 能发现 skill id/path 越界（但 curator 未使用该路径校验）。
- wake 聚合、防重、wakeOnDone=false、无 manager、发送失败不 rollback 的测试通过。
- status 的 busy→running/stale=false、非运行 5 分钟→stale 语义有测试。

## 未验证项

1. **真实 OpenCode 2.5.1 Desktop/多项目 E2E**：本地 CLI 2.3.2 与 `@opencode/plugin@2.5.1` 不一致，未跑 live/e2e；worker shell/file 沙箱、event 订阅作用域、`session.get.outcome` 语义、wake steer 在真实会话中的行为均未验证。
2. **P1 POC 的自动触发**：CUR-01/02 用 `curateLearning` 直接复现；未等真实 weekly idle 7 天。DAILY-01 用 fake Ctx 直接调用 `runDailyLearning`；未跑真实 idle hook 时序。AUDIT-01 直接调用 `reconcileAudits`；真实 review 的自动调用路径已知（`learning-tools.ts:226`），但未用真实 session/audit 端到端。
3. **Curator 路径 POC 的跨项目边界**：POC 在项目内 `src` 复现；未测试 `..` 指向项目外绝对目录、symlink skills 目录、不同 OS 的 rename 行为。
4. **candidate 篡改/晋升**：未实际篡改 candidate 后调用 `learning_promote` 验证 active skill 进入 system prompt；测试 fixture 的 `auditBatch:null` 已证明缺少 binding。
5. **secret 过滤**：POC 仅覆盖 AWS/password/DB URL 样本；未验证所有 provider token 格式，也不应把 regex 当安全边界。
6. **schedule 并发/多设备**：未压测两个 device 同时 `mergeSchedule`/daily；未验证 revision 回退在真实跨设备复制中的影响。
7. **wake foreign manager/blocker injection**：未用真实 session 验证 `ctx.session.prompt` 对 foreign ID 的行为；blocker 注入未做模型侧验证。
8. **team_wait no-outcome**：依赖真实 host 是否总是填 `session.outcome`；未实测。
9. **curator 首次/旧技能**：未在真实项目运行 weekly curator；POC 使用临时目录/temp files。
10. **多进程/Windows/断电**：所有锁仍为进程内 Map；同 checkout 两个 server、Windows rename/symlink、断电一致性未验证。
11. **安装/升级**：`@opencode/plugin` symlink、旧安装无 marker、桌面版 `file://` 加载在移动 checkout 后的行为未验证。
12. **性能/tokens**：L2 输入上限 24K 对话 + 20K memory 超过计划 12K；未测量真实 token/延迟，`collectLearningBatch` 仍加载完整 session 后再截断。

## 建议修复顺序

1. **CUR-01/02**：先禁止非法 skill id/path，再给无 usage 技能创建时间宽限；curator 默认 dry-run/报告，确认后归档。两项都是自动 weekly 触发，风险最高。
2. **AUDIT-01**：把 audit change path 限制到 `learning/candidates`，`reconcile/undo` 不碰项目其它文件；加 README/state 覆盖回归测试。
3. **DAILY-01 + SCHED-01**：把 skip/failure 从“当天已完成”改为“当天已检查”，重试/backoff；schedule 合并统一项目锁/CAS。
4. **PROMOTE-01/MEMORY-01**：晋升加 project lock、contentHash/audit binding、active 写入顺序/rollback；实现 memory promote 或明确标注未实现。
5. **USAGE-01 + WAKE-01 + CUR-03**：只归因 read skill；校验 wake manager/blocker；插件 curator 复用项目闲置冻结。
6. **CHIEF-01/WAIT-01/P3**：精确 derived Chief 比较/单事务 project 写入；wait 用 status review 作为 final；安装去 symlink、curator 脚本 `--root` 防护、删除重复 learning 工具定义。
