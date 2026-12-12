# v3 首批验证：记忆 topics/BM25/自动召回 + 加密 vault（2026-12-12）

- 分支：`team/verify-topics-vault`
- 基线：master `7e5d929`（含 `ab7f58f` memory topics、`e7dd061` encrypted vault、`7e5d929` merge）
- 环境：macOS，Node `v26.0.0`，pnpm `11.5.0`；OpenCode desktop 2.5.1（`opencode-cli serve --service`）
- 方式：只读源码 + 临时 POC（未提交，验证后删除）+ 真实 OpenCode form HTTP API。未修改产品代码、既有测试、运行时 prompt 或 `.oh-my-team` 状态。
- 说明：验证期间宿主插件被外部重装（`plugin-57` → `plugin-59`）并多次触发 location 重启；worktree 源码始终为 `7e5d929`，不影响下列结果。

## 结论摘要

| 范围 | 结论 |
|---|---|
| A. topics / BM25 / 自动召回 | **PASS**（A1-A4 全部通过，无功能缺陷） |
| B. 加密 vault | **PASS**（B1-B3 全部通过；真实 host form 隐私通过） |
| C. 基线命令 | **PASS**：92 files / 425 tests ×2、typecheck/lint/validate/prompts 全绿 |
| 真实 OpenCode form POC | **PASS**：form 可创建/回复；reply 后 session messages 为空，不含 answer |
| 残余风险 | 3 条设计边界/低风险项，见文末；不构成本批功能 FAIL |

## 基线命令（worktree，`7e5d929`）

| 命令 | 结果 |
|---|---|
| `pnpm install` | exit 0，3 workspace projects |
| `pnpm typecheck` | exit 0，无输出 |
| `pnpm test` run 1 | **92 files / 425 tests passed**，0 failed |
| `pnpm test` run 2 | **92 files / 425 tests passed**，0 failed |
| `pnpm lint` | `lint: ok (4 rules, 2 files)` |
| `pnpm skills:validate --strict`（项目根） | `skills: 7, errors: 0, warnings: 0` |
| `pnpm prompts:check`（项目根） | `prompts: check ok (7 file(s), 2 preserved, 0 skipped)` |

补充定向运行：

| 命令 | 结果 |
|---|---|
| 临时 POC：`pnpm exec vitest run packages/opencode/test/zz-poc-topics.test.ts packages/opencode/test/zz-poc-vault.test.ts` | **2 files / 10 tests passed** |
| `pnpm exec vitest run packages/opencode/test/memory-maintenance.test.ts packages/opencode/test/memory-compaction.test.ts packages/opencode/test/memory-search.test.ts packages/opencode/test/memory-hooks-auto.test.ts` | **4 files / 20 tests passed** |
| `pnpm exec vitest run packages/opencode/test/memory-store.test.ts` | **1 file / 21 tests passed** |

临时 POC 已删除，未进入提交。下文 A/B 的“独立 POC”均指这两个临时文件。

## A. topics / BM25 / 自动召回

### A1. topic 元数据、resident 注入隔离、移动与限额 — PASS

独立 POC 覆盖：

- `mutateMemory` 写入 resident + `topic: "travel"` 条目；`readEntries` 读回 topic；磁盘文件包含 `topic: travel` 元数据（`renderMemoryFile` 保留）。
- `renderMemory`（注入用）只含 resident，**不含 topic 文本**；`recallMemory` 可读回 topic。
- `update(id, topic: "food")` 移动 topic；`update(id, topic: null)` 移回 resident，注入文本恢复。
- `cleanTopicName` 归一化空白；拒绝 `; [ ]` 与换行；超过 64 字符报错。
- 限额：41 个 topic、单 topic > 16000 字符、总 topic > 48000 字符均报错；`mutateMemory` 写 41 个 topic 被拒绝且不落盘。

源码依据：`packages/core/src/memory.ts:10`（limits）、`:113`（topic name）、`:159`（assertTopicLimits）、`:284`（resident-only render）、`:203`（topic metadata）；`packages/opencode/src/memory-store.ts:804`（写入前校验）。

既有测试补充：`memory-tools.test.ts:149`（remember/recall topic 过滤与移动）、`memory-store.test.ts:314`（topic 数量限额）。

### A2. BM25 中英文排序、只排 topic — PASS

独立 POC 覆盖：

- 英文 query `window seat flight` → travel topic 排第一；food 不匹配。
- 中文 query `部署 pnpm` → `部署使用 pnpm 和 TypeScript` 排第一（Han 2-gram）。
- resident 条目永不进入排序，即使 query 命中其文本。
- 无命中返回空数组；`recallTopicEntries` 最多 5 条、文本总量 ≤2000 字符；超长条目被跳过。

源码依据：`packages/opencode/src/memory-search.ts:83`（只过滤 `entry.topic`）、`:135`（5/2000 截断）。

### A3. 自动召回固定 key、去重、清除、2K、不破坏既有注入 — PASS

独立 POC 覆盖：

- 固定 key `oh-my-team.zz.recall`（`memory-hooks.ts:50`），每次 `put` 同一 key，不追加。
- 同一 user message（相同 messageID 或相同 query hash）只评估一次，不重复 `put`。
- 新消息无命中时 `remove` 该 key；预先放入的 `STATE_KEY`、skills key、compaction snapshot key 在命中/无命中两种路径下均不变。
- team topic 与 agent topic 同时命中；注入块被 `<oh-my-team-recall trust="data">` 包裹，长度 ≤2000。
- 3 条 700 字 topic 只选 2 条（2000 文本预算），输出仍 ≤2000 字符。

既有测试补充：`memory-recall.test.ts`（固定 key/去重/清除/边界转义/context hook）、`memory-compaction.test.ts:110`（compaction 保留 `STATE_KEY`、skills、recall 注入）。

### A4. tidy prompt/ops 将细节移入 topic、archive 保留 — PASS

- `memory-maintenance.test.ts:149`：tidy prompt 含 `topic: "name"` 指引；模型返回 `update(id, topic: "travel")` 后条目进入 topic，文本不丢失。
- `memory-maintenance.test.ts:62`：tidy prompt 保留 `[skill]` 条目、移除一次性状态。
- `memory-store.test.ts:169`：tidy 删除/合并会写入 archive，带 `reason: "tidy"`/`archivedAt`，且 batch 仍可 undo。
- 源码：`packages/opencode/src/memory-maintenance.ts:107-143`（resident/topic 规则、archive 保留）、`packages/opencode/src/memory-store.ts:736`（先 archive 再改 live memory）。

## B. 加密 vault

### B1. locked / 加密 roundtrip / 错误 passphrase / 篡改 — PASS

独立 POC 覆盖：

- 无 passphrase：`vaultStatus` 返回 `available: false`；`vault.request` 直接返回 `vault is locked`，**不创建 form**；已有 vault 文件时仍为 locked，不误报损坏。
- `OH_MY_TEAM_SECRETS_PASSPHRASE_FILE` 可解锁（`source: "file"`）；文件内短于 8 字符时 locked 并给出原因。
- AES-256-GCM：`encryptVault` 输出 `version: 2, encrypted: true`；正确 passphrase 可还原 payload；JSON 信封不含明文值。
- 错误 passphrase、篡改 tag/ciphertext 抛 `VaultPassphraseError`；不支持的 KDF 或信封版本抛 `VaultFormatError`。
- vault 文件权限 `0600`，secrets 目录 `0700`（后者由 `vault-crypto.test.ts:80` 覆盖）。

源码依据：`packages/opencode/src/vault-crypto.ts:101-153`、`vault-store.ts:160-187`、`state.ts:44-52`。

### B2. form answered/cancelled、list 不含 value、shell 注入与 redaction — PASS

独立 POC 覆盖：

- fake form answered：`vault.request` 保存成功；返回值、metadata、`JSON.stringify(result)` 均不含 answer 明文；form payload 含 `metadata.oh-my-team = {vault:true,name}` 与单字段 `value`。
- 磁盘 `vault.json` 为加密信封，不含明文值；`loadVault` 可解出原值；文件 `0600`。
- `vault.list` 仅返回 name/purpose/时间，不含 value。
- `vault.shell` 将值注入 `OH_MY_TEAM_SECRET_<NAME>`；stdout/stderr 中的精确值被替换为 `[secret:<NAME>]`，退出码正常。
- cancelled form：返回 `cancelled`，不写 vault；pending + 100ms timeout：返回 `timeout ... nothing was saved`，不写 vault；host 无 `ctx.session.form`：返回明确错误，不写 vault。
- 非法 secret 名（`bad-name`）被拒；`vault.remove` 删除后 `listSecrets` 为空。

源码依据：`packages/opencode/src/vault-tools.ts:229-310`（request/form/save）、`:318-335`（list）、`:405-428`（shell/redact）、`vault-store.ts:264-286`（env 注入与精确替换）。

### B3. worker/Chief 权限 — PASS

- `vault.request`、`vault.remove`：仅 Chief；worker 调用抛 `only available to the Chief`。
- `vault.list`、`vault.shell`、`vault.status`：worker 可用（POC 以 worker 身份执行成功）。
- 非团队成员：`callerRole` 返回空 → 抛 `only available to team agents`（源码路径）。
- `vault.shell` 的 `cwd` 被限制在项目根内：传 `/tmp` 抛 `path escapes project root`。

## 真实 OpenCode form POC（2.5.1 desktop service）

目的：验证 host 的真实 form 生命周期与隐私，而非 fake ctx。使用 OpenCode service 的认证 HTTP API（`~/.config/opencode/service.json`，Basic `opencode:<password>`），在临时目录创建独立 session，不触碰团队角色 session。

步骤与结果：

1. `POST /api/session`（临时目录）→ `ses_d97fb06...`。
2. `POST /api/session/{id}/form`，payload 与 `vault.request` 一致（`title: "Secret request: POC_TOKEN"`、`metadata.oh-my-team`、单 `value` 字段）→ `frm_26804f98...`，state `pending`。
3. `POST /api/session/{id}/form/{formID}/reply`，answer 为 29 字符随机 `POC-SECRET-...` → HTTP 204。
4. `GET /api/session/{id}/form/{formID}` → `answered`，form state 内保存 answer（host 侧预期行为）。
5. `GET /api/session/{id}/message`：回复前后均为 `{"data":[],"cursor":...}`，**不含 answer**。
6. `GET /api/session/{id}` 与 `GET /api/form?location[directory]=...`：均不含 answer。
7. 删除临时 session、临时目录；无残留。

结论：**真实 host 的 form answer 不会进入 session user messages**；`vault.request` 的工具返回值也只包含 metadata（单测已证）。因此“模型/会话记录看不到 secret 值”在工具与 transcript 层成立。

限制：`vault.request` 本身是 Chief-only，本次未由 Chief 在真实团队 session 中触发；host form API 与 `ctx.session.form.create/get` 是同一实现，且工具 wrapper 已由独立 fake-ctx POC 覆盖。桌面 UI 的人工填写路径未点击验证（API reply 等价于 UI 提交）。

## 残余风险与未验证项

### 残余风险（设计边界，非本批回归）

1. **`vault.shell` 会把 passphrase 传给子进程，且 redaction 只做精确值替换。**
   独立 POC 证明：worker 用 `vault.shell` 执行 `printf "%s" "$OH_MY_TEAM_SECRETS_PASSPHRASE"` 可拿到 passphrase（未被 redaction，因为只匹配 secret value）；把 secret 值 `base64` 后输出也不会被替换。`runVaultShell` 使用 `{...process.env, ...secretEnvironment}`（`vault-tools.ts:164`），因此 passphrase、provider key 等宿主 env 对 worker shell 可见。
   影响：vault 是“避免明文进入聊天/记忆/skill”的数据卫生层，**不是对恶意 worker shell 的保密边界**。若要作为边界，需要从子进程 env 移除 passphrase/provider key，并限制 worker 的任意 shell/进程读取能力；这属于设计决策。
2. **form answer 在 host 侧可读。** 真实 API 的 `GET /form/{id}` 在 answered 后返回 answer；任何持有 service password 或能读 OpenCode DB 的本机进程都可读取。session messages 不含 answer，但“本机同用户进程”不 protected。与团队记忆中的“worker 与用户同权，不是安全边界”一致。
3. **form timeout 不取消 pending form。** `vault.request` 超时返回 “nothing was saved”，但 host form 仍 pending；用户之后提交不会写入 vault，只会留下过期 UI。低风险，建议超时时 `form.cancel`（需 host API 支持）。
4. **`vault.shell` 超时只 kill shell 进程本身。** 若命令派生子进程，子进程可能继续运行；`cwd` 与输出 redaction 不受影响。低风险。

### 未验证

- Windows/Linux 路径、symlink、文件权限语义。
- 真实桌面 UI 的人工 form 填写/取消交互（仅验证 API reply 与 fake ctx cancelled）。
- 系统 keychain/secret manager 集成；当前仅 env 与 passphrase file。
- 多进程/多设备共享同一 vault 的并发写；单进程内已有 vault lock。
- 大 vault（接近 8 MiB）、大量 topic（接近 40/48K）下的性能。
- 真实 Chief session 中调用 `vault.request` 的端到端流程（权限与 wrapper 已分别验证）。

## 最终结论

- 本批 A1-A4、B1-B3 功能与权限均按预期工作，未发现可复现的功能缺陷。
- 基线 `92 files / 425 tests` 两次全绿，typecheck/lint/skills/prompts 全通过。
- 真实 OpenCode form POC 通过：answer 不进入 session messages。
- 上述残余风险为既有权衡/低风险项，建议由 Chief 决定是否转为后续修复或仅文档化。
