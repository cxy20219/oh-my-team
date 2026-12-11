# P0 文档/资源审计清单

- 审计基线：master `4eb9f37`（当前 worktree `team/p0-inventory`），审计日期 2026-12-11
- 设计输入：主工作区 `docs/plans/final-plan-v2.md`（**未提交/未跟踪**；§7 清理规则、§6 职责映射、§20 已决决策）
- 范围：根 README/package/tsconfig/vitest、`docs/**`、`harness/**`、`scripts/**`、`.github/workflows/**`、`.oh-my-team/agents/**` 的 prompt/base/team-rules（不含 memory/learning 运行数据）
- 方法：文件枚举、行数/代码块统计、相对链接检查、引用/入链检查、`package.json` scripts 对照、代码常量与运行时 prompt 对照；只读
- 当前基线：`pnpm typecheck` exit 0；`pnpm test` 64 files / 256 tests 全部通过（4.18s）。本次未修改产品代码/测试，仅新增本清单

## 汇总统计

| 建议 | 条目数 | 条目 |
|---|---:|---|
| 删除 | 5 | 过时兼容记录、被替代的重复方案、harness 总览、损坏的 prompt 导出、空占位 |
| 归档 | 9 | 一次性审查报告、历史设计/迁移、已实现的设计稿、一次性任务角色 |
| 转脚本 | 6 | package scripts 补齐、安装/验证/发布/跨设备流程、缺失的审计/索引脚本 |
| 转测试或 lint | 5 | CI 检查、live-test 文档/脚本、经验边界、信任边界回归 |
| 保留（短 ADR/运行时/配置） | 11 | README 短入口、架构/Agent 边界、当前方案、脚本、运行时 prompt、配置 |
| **合计** | **36** | 覆盖约 5,000 行（含主工作区未提交的 final-plan） |

> “归档”是删除前的低风险动作：移出常驻索引/`harness/res`，保留证据；真正删除需按 §7 的“未引用/过时/重复”再确认。表中每条只给一个主动作，可组合执行（如“归档 + 转测试”在理由中注明）。

## 清单

| # | 路径 | 类型 | 证据 | 建议 | 理由 |
|---|---|---|---|---|---|
| A01 | `README.md` | 根入口 | 219 行；23 行“Published package (planned)”与 `docs/install.md:3`“not published”矛盾；26 行 `opencode plugin add` 当前不可用；93 行 `team_agents` 仍写“generated agent files”，与 `docs/agents.md:45` 矛盾；188 行兼容性仍写 OpenCode `2.3.2`；109-115 复述 memory 限制；206-214 链接包含本清单将归档/删除的 docs | **保留短入口** | README 应只做 20-40 行入口：为什么/安装一条命令/链接；工具表、角色表、memory 细节由 `scripts/docs-index.mjs` 生成或移到代码测试；删除过时兼容/发布/生成文件描述 |
| A02 | `package.json` | 配置/脚本 | 22 行；scripts 仅 build/typecheck/test/test:live/install；无 `lint`、`validate-resources`、`docs-index`、`audit-dead-text`；`docs/release.md` 的 `pnpm --filter pack/publish` 未脚本化；`.github/workflows/ci.yml:17-19` 只跑 typecheck/test | **转脚本** | 补 `lint`、`validate:resources`、`docs:index`、`audit:dead-text`、`verify:plugin`；文档中的可执行步骤只保留 npm script 名称 |
| A03 | `tsconfig.json` / `tsconfig.base.json` / `vitest.config.mts` | 配置 | 8/20/13 行；无文档内容；`vitest.config.mts` 排除 dist/.oh-my-team | **保留** | 类型/测试配置是 L0 事实来源，不应写进文档；保持 |
| A04 | `.github/workflows/ci.yml` | CI/自动检查 | 19 行；只 checkout/install/typecheck/test；无 lint、docs 死链/未引用/超长/命令校验；final-plan §10 要求 validate-resources/audit-dead-text | **转测试或 lint** | 把 §7 的文档清理规则变成 CI gate；否则文档删除/新增无自动约束 |
| A05 | `.github/workflows/release.yml` | CI/发布 | 31 行；已包含 install/typecheck/test/build/publish；`docs/release.md` 重复同一组命令 | **保留** | 发布事实来源应是 workflow；release 文档只留一行指向 workflow 或删除 |
| A06 | `docs/architecture.md` | 架构 ADR | 66 行；26 行 `harness/**` 已计划删除；32-41 复述 `ctx.*` 集成代码；58 行指向 `compatibility.md`；60-64 “Next” 已过时（worktree strategy 已实现、project-family resolver 依 compatibility 已不需要） | **保留短 ADR** | 只留“core 无 OpenCode 依赖 / 两部分边界 / 所有者”约 10 行；删除代码清单、Next、harness/compatibility 链接 |
| A07 | `docs/agents.md` | Agent 指南 | 122 行；62-69 角色表镜像 `packages/core/src/roles.ts`；45-57 runtime registration、67-73 prompt 拼装、88-121 `team_spawn` 参数均复述代码；76 行链接 `harness/res/opencode-build-general-prompts.md`（将删除）；`docs/plans/self-improve-p1-design.md:830` 仍写 `docs/AGENTS.md`（大小写/根索引已移除） | **保留短 ADR** | 保留“运行时注册、无 `.opencode/agents`、prompt 三段拼装”的 10 行判断；角色表由 docs-index 从 `DEFAULT_ROLE_TEMPLATES` 生成；删除 spawn schema 示例 |
| A08 | `docs/compatibility.md` | 历史/兼容 | 92 行；3 行测试环境 OpenCode `2.3.2`；11/56-78 明确记录早期 `.opencode/agents` 文件方案与 build-prompt 继承，和当前 runtime transform/全文 prompt 相反；探针命令未脚本化；被 README:208、architecture:58 引用 | **删除** | 纯历史探针，已被当前实现/测试替代；保留只会误导。可把“server-wide transform、entry key 约束、canonical root”三条转为测试注释/短 ADR，原文删除 |
| A09 | `docs/cross-device.md` | 操作指南/边界 | 283 行；13-47 文件布局镜像 `memoryPaths`；111-136 bootstrap 流程复述 `cross-device.ts`；138-... validation 规则；189-207 手工复制 checklist；240-242 仍称“插件不拒绝 conflict markers”，但 `memory-store.ts` 已拒绝；被 README、self-improve-v1、p1-design、audit 报告引用 | **转脚本** | bootstrap 可由 `tests/cross-device` 覆盖；手工复制 checklist 转 `scripts/verify-cross-device.mjs`（检查 portable 列表、queue 不同步、projectID 一致）；文档只留“hand-off、portable/device-local 原则、运行脚本”≤10 行 |
| A10 | `docs/install.md` | 安装指南 | 79 行/16 fences；3 行“not published”与 README:23“planned”、release workflow 矛盾；18 行树直接显示 `@opencode/plugin -> <repo>`，与 3 行“self-contained”矛盾；30-34/61-77 多条手动命令，无 `verify-plugin.mjs` | **转脚本** | 保留 `pnpm install:opencode` 一行；配置修改/reload/plugin list/api/run/日志检查迁到 `scripts/verify-plugin.mjs` 或 README 一条命令；修正“self-contained”与 symlink 事实 |
| A11 | `docs/live-test.md` | 测试指南 | 50 行；17/40 行断言“generated agent file exists”，当前设计不生成 `.opencode/agents`；`scripts/live-test.mjs:243-244` 仍在模型 e2e 断言该文件；命令 `pnpm test:live` 已在 package scripts | **转测试** | 文档删除，测试脚本修正为检查运行时 Agent/`team_agents`，并把 smoke 的输出/断言写进测试；live 结果由 CI/脚本输出，不在文档复述 |
| A12 | `docs/migration.md` | 历史/迁移 | 46 行；3-4 行旧 `.opencode-team.json` 状态；30-35 行旧 `.opencode-team/worktrees`/`chief.md`/skill；一次性迁移；README:211 引用 | **归档** | 已完成迁移的 one-off 说明，不应常驻入口；归档到 `docs/archive`，工具帮助只保留 `team_migrate` 的 short usage/测试 |
| A13 | `docs/release.md` | 发布指南 | 30 行；5-16 行命令与 `release.yml` 重复；20-28 行 publish/npm login 手动；没有 `scripts/release`；文档版本与 workflow 双源 | **转脚本** | 发布流程由 `scripts/verify-plugin.mjs` + release workflow 承担；文档只留一行“tag 触发 workflow”，删除手工命令 |
| A14 | `docs/plans/memory-v1.md` | 历史设计 | 107 行；memory limits/维护决策已落到 `MEMORY_LIMITS`、`memory-maintenance`、测试；README:210 引用；P1 后被 self-improve 方案/实现替代 | **归档** | 已实现的设计记录，保留为历史；入口改为当前 `final-plan-v2` 的 L1 决策，不常驻 README |
| A15 | `docs/plans/self-improve-v1.md` | 历史设计 | 130 行；32 行“learning 纳入 portable”已被 `cross-device` 细化；被 harness/exp、harness.md、p1-design、audit-incremental 引用；P1 设计与 final-plan 已取代 | **归档** | 旧决策记录；归档后仅保留“P1 已实现/边界”短 ADR，避免与新方案冲突 |
| A16 | `docs/plans/self-improve-final.md` | 历史方案 | 103 行；无任何 Markdown 引用（链接检查唯一 UNREF）；内容早于主工作区 `final-plan-v2.md`（215 行）且高度重叠 | **删除** | 被 `final-plan-v2` 取代且完全未引用；直接删除或先归档，不能双份常驻 |
| A17 | `docs/plans/self-improve-p1-design.md` | 设计稿 | **1083 行、42 个代码 fence**；大量 schema/字段/API/测试计划复述实现；830 行引用 `docs/AGENTS.md`（根索引已移除）；只被 `harness/exp/self-improve-p1.md` 与 `harness/harness.md` 引用 | **归档** | 超出“文档”预算，属于实现设计/一次性记录；归档并把“锁顺序、candidate 隔离、长度上限、host 边界”转为短 ADR + 现有/新增测试。不要常驻入口 |
| A18 | `docs/plans/final-plan-v2.md` | 当前方案 | 215 行/6 fences；位于主工作区但 `git status` 显示 `??`（未提交）；当前 worktree 无此文件；无仓库 Markdown 引用；§6/§7/§20 是本次审计依据 | **保留短 ADR** | 当前决策记录应提交并成为唯一方案入口；建议压缩到“原则 + 阶段 + 已决决策 + 链接脚本/测试”，把长篇架构图/细节交给代码/ADR；README 增加唯一链接 |
| H01 | `harness/harness.md` | 旧总览/索引 | 37 行；3 行总览、7-23 硬约束与 README/docs 重复；9 行“自包含副本”与 install symlink 事实不符；27-35 行手工索引全部 harness 文件/报告；被 self-improve-final、audit-stability 引用 | **删除** | final-plan §6 明确 `harness/harness.md` 由 README/自动索引替代；删除前先把唯一约束（best-effort/503、worktree 占位、model 继承）转测试/README 短判断 |
| H02 | `harness/flow/install-plugin-and-verify.md` | 操作流程 | 74 行；14-55 行命令/配置/reload/api/run/grep 全流程；无 `verify-plugin.mjs`；含手工 N 目录、配置编辑；只被 harness.md 引用 | **转脚本** | 迁移为 `scripts/verify-plugin.mjs` + package script；验证项（plugin list、/api/agent/chief、role reply、日志无 503）由脚本断言；文档删除或只留一行命令 |
| H03 | `harness/exp/plugin-activation-request-failures.md` | 事故记录 | 55 行；3-33 行一次性 503/插件路径事故；35-46 行仍提到早期 `.opencode/agents` 文件；50-54 行验证步骤；被 harness.md、audit-stability 引用 | **归档** | import 失败无法在 setup 捕获的教训可转 README FAQ/测试；事故细节归档；删除过时的“agent file written”描述 |
| H04 | `harness/exp/self-improve-p1.md` | 实现边界 | 27 行；已实现/未实现列表与 p1-design 重复；只被 harness.md 引用；关键约束（worker 同权、锁进程内、host 未验证）应保留 | **转测试** | 把“candidate 不注入、worker 默认拒绝、锁顺序、secret/长度”写成测试；保留 ≤10 行风险 ADR；原文归档 |
| H05 | `harness/exp/team-tool-trust-boundaries.md` | 安全经验 | 24 行；大量 commit hash/修复批次；SEC-01..07 已修；剩余 SEC-04/08 接受、P3/多进程未验证；被 harness.md、audit-incremental 引用 | **转测试** | 已修项不应靠文档防回归；把路径/授权/长度/符号链接/state 信任转回归测试；保留 10 行“未修/接受风险”ADR（owner/lastVerified） |
| H06 | `harness/res/audit-stability-2026-12.md` | 一次性审查 | 197 行；2026-12-11 稳定性审查；被 harness.md、exp/team、audit-incremental 引用；一次性历史 | **归档** | §7 明确审查报告归档、不进常驻索引；保留证据，移出 `harness/res` 常驻入口；已修项以测试为准 |
| H07 | `harness/res/audit-security-performance-2026-12.md` | 一次性审查 | 587 行；安全/性能审查；被 harness.md、exp/team、audit-incremental 引用；含已修/接受/未验证 | **归档** | 同上；只保留未修/接受项短 ADR，完整报告归档 |
| H08 | `harness/res/audit-incremental-2026-12.md` | 一次性审查 | 554 行；增量审查；被 harness.md、p1-design 引用；SELF-01..04 已进入设计/实现 | **归档** | 同上；SELF 结论已被 p1-design/tests/ADR 吸收，报告不常驻 |
| H09 | `harness/res/opencode-build-general-prompts.md` | 外部资源 | 121 行；30 行后可读性很差，是二进制/字符串提取噪声（`d*d-d=...`）；docs/agents.md:76、harness.md:35 引用；当前无使用 | **删除** | 不是可复用规范，内容损坏；删除并在 docs/agents 移除链接；若需 build 提示词，应由脚本从当前 host 重新生成并校验 |
| H10 | `harness/res/.gitkeep` / `harness/tool/.gitkeep` | 空占位 | 各 1 行空文件；harness 计划删除 | **删除** | 无内容/无引用；目录移除时一并删除 |
| S01 | `scripts/install-opencode.mjs` | 脚本 | 169 行；`package.json:14` `install:opencode` 调用；有 install-script 测试；被 README/docs/harness 多处引用 | **保留** | 安装事实来源；doc 只给一行；继续维护 staging/marker/目标校验 |
| S02 | `scripts/live-test.mjs` | 测试脚本 | 263 行；`package.json:12-13` test:live/test:live:model；`243-244` 仍断言 `.opencode/agents/<agent>.md`，与当前 runtime transform 不符；smoke 依赖 probe 先创建 project.json（加载顺序） | **转测试** | 修正为检查运行时 Agent/team_agents/工具行为；把 smoke 失败纳入脚本输出；文档 A11 删除；live 可选/费用测试保留在 package script |
| S03 | `scripts/verify-plugin.mjs`、`validate-resources.mjs`、`docs-index.mjs`、`audit-dead-text.mjs`、`learning-report.mjs`、`curate.mjs` | 缺失脚本/自动检查 | final-plan §10 明确列出；当前 `scripts/` 只有 install/live；CI 无这些 gate；文档命令/死链/长度/引用无检查 | **转脚本** | P0 的核心：先把 §7 规则机械化，再删文档；至少实现 validate-resources + docs-index + audit-dead-text + verify-plugin，learning-report/curate 属 P2 可后置 |
| R01 | `.oh-my-team/agents/base.md` | 运行时 prompt | 24 行/451 字符；与 `packages/opencode/src/prompts.ts:10-33` 的 `BASE_PROMPT` 内容一致；runtime 用户可编辑；不是仓库文件 | **保留** | 运行时事实来源是 `prompts.ts` 默认值，文件是持久化副本；保留但增加 drift 检查/生成说明，不纳入 docs 索引 |
| R02 | `.oh-my-team/agents/team-rules.md` | 运行时 prompt | 9 行/249 字符；与 `prompts.ts:36-45` 的 `TEAM_RULES` 一致；runtime | **保留** | 同 R01；不要把这些文本再复制进 docs/README |
| R03 | `.oh-my-team/agents/chief/prompt.md` | 运行时 prompt | 55 行；20 行“不写 AGENTS.md 和 harness/**；收尾调用 harness-evolver”；42 行“复盘并沉淀到 harness/”；与 final-plan 移除 harness/根索引冲突；另含 team_* 管理规则 | **保留（必须更新）** | Chief prompt 是实际系统指令；删除 harness-evolver/AGENTS 两处死指令，改为“按团队记忆/技能与最终方案复盘”；保留团队边界/验收/沟通短判断 |
| R04 | `.oh-my-team/agents/{arch,backend,review,test}/prompt.md` | 运行时 prompt | 15/13/13/14 行；与 `DEFAULT_ROLE_TEMPLATES` 的 `# 角色：title + instructions` 逐字一致（本地 diff 无差异）；runtime 可编辑 | **保留** | 角色文件是用户可编辑的持久副本；默认值应由 `roles.ts` 生成/测试漂移；文档 A07 只保留生成说明 |
| R05 | `.oh-my-team/agents/{backend2,backend3}/prompt.md` | 一次性任务角色 | 各 1 行；含“P2-4”“批次 D”一次性任务描述；当前 state 中 backend2/backend3 已 done；不属于 repo | **归档** | 任务角色完成后的短 prompt 属于一次性运行数据；确认无会话/无回归后归档或删除，避免污染角色列表；不写入 docs/索引 |

## 重点死链/自动检查缺口

当前 Markdown 链接检查（相对路径）**没有死链**，因为 `harness/` 仍存在；一旦按 H01-H10 删除/归档，会立即出现以下链接：

| 引用方 | 目标 | 处理 |
|---|---|---|
| `README.md:208` | `docs/compatibility.md` | 删除链接/归档后更新 README |
| `README.md:210` | `docs/plans/memory-v1.md` | 改为当前 `final-plan-v2` 或归档链接 |
| `README.md:211` | `docs/migration.md` | 归档后移除入口 |
| `README.md:214` | `docs/live-test.md` | 删除文档，`pnpm test:live` 作为入口 |
| `docs/agents.md:76` | `harness/res/opencode-build-general-prompts.md` | 删除该链接 |
| `docs/architecture.md:26`、`:58` | `harness/**`、`compatibility.md` | 删除/改短 ADR |
| `harness/harness.md:27-35` | 所有 harness flow/exp/res | H01 删除时整页移除 |
| `harness/exp/self-improve-p1.md:3` | `docs/plans/self-improve-p1-design.md`、`self-improve-v1.md` | 归档后改指向当前 ADR/tests |
| `harness/exp/team-tool-trust-boundaries.md:23` | 两个 audit 报告 | 归档后保留归档路径或删除链接 |
| `docs/plans/self-improve-p1-design.md:830` | `docs/AGENTS.md` | 根 AGENTS 已移除；改为 `docs/agents.md` 或删除 |

自动检查缺口（P0 的“该转测试/lint”清单）：

1. **无 lint**：`package.json` 没有 `lint`，CI 没有 lint；类型/测试之外没有风格/死代码检查。
2. **无文档资源校验**：没有 `validate-resources.mjs`/`audit-dead-text.mjs`；死链、未引用、超长、代码复述、未脚本化命令只能人工。
3. **无文档索引生成**：README `Docs` 段和 harness 索引手工维护，已出现多条将失效链接。
4. **无命令存在性校验**：README/release/install/flow 中的 `pnpm ...` 没有对照 `package.json` scripts；`opencode plugin add` 是未发布命令。
5. **无文档长度/ADR 校验**：`self-improve-p1-design.md` 1083 行仍可进入仓库；没有 ≤10 行 ADR/≤4K skill 的检查。
6. **无报告归档策略**：`harness/res` 的 3 份 1.3K 行报告仍在常驻索引；没有 archive/未引用检测。
7. **live 断言错误未被测试抓住**：`scripts/live-test.mjs:243-244` 是错误断言但 CI 不跑 live；`docs/live-test.md` 复制同一错误。
8. **运行时 prompt 漂移无检查**：`base.md`/`team-rules.md`/角色 prompt 与 `prompts.ts`/`roles.ts` 逐字重复；用户修改后无 diff/生成测试。

## 建议执行顺序（P0）

1. **先补自动检查，不先删文档**：实现 `scripts/validate-resources.mjs`、`docs-index.mjs`、`audit-dead-text.mjs`、`verify-plugin.mjs`，加 `lint` 与 CI 步骤；否则删除后无人能发现新死链/未脚本化命令。
2. **修正事实性错误**：README（install/2.3.2/team_agents/memory 表）、docs/install（self-contained/symlink）、docs/live-test + scripts/live-test（生成 agent 文件断言）、docs/cross-device（conflict markers）、docs/agents（harness 链接）、chief prompt（harness-evolver/AGENTS）。这些错误会直接误导用户/Agent。
3. **迁移可执行流程**：`verify-plugin`/release/跨设备 checklist 进 scripts；`docs/install`、`docs/release`、`harness/flow`、`docs/cross-device` 只留一行命令或短原则。
4. **归档一次性材料**：3 份 audit 报告、migration、memory-v1、self-improve-v1、p1-design、plugin-activation incident、一次性 role prompts；移入 `docs/archive` 或仓库外归档，并从 README/harness 索引移除。
5. **删除已替代/损坏项**：compatibility、self-improve-final、harness 总览、garbled build/general prompts、空 `.gitkeep`；删除前改完所有入链。
6. **最后移除 harness 目录与根索引残留**：确认 `grep -R harness` 仅剩归档说明/历史记录后删除；用 `docs-index` 生成 README 短索引；将当前 `final-plan-v2` 提交并作为唯一方案入口。

## 最值得先处理的 5 项

1. **R03 + A01 的过时系统指令**：Chief prompt 仍让模型调用已移除的 harness-evolver/AGENTS，直接影响模型行为和 token；README 仍写发布/2.3.2/生成文件。先改这两处。
2. **A11 + S02 live-test 假断言**：`scripts/live-test.mjs:243-244` 与 `docs/live-test.md:17/40` 仍检查不存在的 `.opencode/agents` 文件；会让 `test:live:model` 在正确实现后失败。
3. **H01/H02 + H09/H10 harness 遗留**：总览、安装 flow、garbled prompt 导出、空占位仍占据入口；需要先迁脚本/短 ADR，再删除。
4. **A02/A04/S03 自动检查缺口**：没有 lint、validate-resources、docs-index、audit-dead-text、verify-plugin；不补这些，后续文档清理无法回归验证。
5. **A17 + H06-H08 超长/一次性材料**：1083 行设计稿 + 1,300+ 行审查报告仍常驻；归档并把关键约束转测试/短 ADR，是降 token 和防过时的最大收益项。
