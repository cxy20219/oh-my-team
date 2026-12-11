# team_* 管理工具的信任边界与已知风险

2026-12-11 双会话只读审查（基线 `ecd2d0d`）确认的信任边界问题。SEC-01 与 P1-1..P1-4 已修复并合并 master；以下条目保留为回归检查点，新增路径/写入/工具授权逻辑时仍应逐条对照。详细证据见文末报告。

修复状态（批次 1）：`13e98c3`（SEC-01）、`12a2160`（P1-2）、`520a2aa`（P1-1）、`5cf6610`（P1-4）、`0ff4adf`（P1-3），验证 `2d96bba`。批次 A（信任边界）：`96f8cf4`（SEC-02）、`4de186d`（SEC-03）、`0d4baee`（SEC-05）、`73e88c0`（P2-1）、`89ea9e0`（P2-5），验证 `648dbe3`。批次 B：`80cbeda`（SEC-06）、`95a555c`（P2-6/SEC-09）、`dffdd11`（SEC-10）、`43e76ea`（SEC-07），验证 `9c5df35`。批次 C：`f1ed79f`（P2-2）、`5549501`（P2-3）；P2-4：`8b1298d`（Chief ID 项目隔离/迁移/别名）；批次 D：`0ea7a2d`、`e5819a1`、`59ad87a`（worker 完成自动唤醒 Chief，纯插件事件），验证 `74777f3`。INC-01/INC-02：`527feb8`（Chief ID 保留名回退）、`a293358`（watcher 引用计数共享），验证 `effe69a`（64 files / 256 tests）。SEC-04/08 按用户决策不改；剩余部分 P3、多进程/Windows/真实 host 未验证。

## 结论

1. **role 路径穿越（P0，已修复 `13e98c3`）**：`team_spawn` 不校验 role 的 `.`/`..`；`worktreePath` 会把 `role: ".."` 解析为 `.oh-my-team`，随后 spawn 对“存在但无 `.git`”的目录执行递归删除。任何新增的 worktree/cleanup 路径都必须锚定 `worktrees/` 的直接子目录，并显式拒绝空串、`.`、`..`、绝对路径和符号链接。
2. **state 写入非单一通道（P1，已修复 `12a2160`）**：只有事件 hook 走 `state-queue`/`updateTeamState`；`team_*` 工具、`markSession`、跨设备 bootstrap 直接整文件写 `state.json`，长操作后回写旧快照会覆盖并发事件更新。新增写路径应走锁内 mutator（重读 + 打补丁），不要“读全量 → 长操作 → 写全量”。
3. **管理工具无调用者校验（P1，已修复 `96f8cf4`）**：`team_*` 由 `ctx.tool.transform` 全局注册；worker agent 权限基线为 `*: allow`，且 `team_verify`/`team_permission`/`team_spawn`/`team_cleanup` 没有 Chief 角色校验。worker 可能执行任意 shell、自行批准权限或覆盖其他角色 prompt。不要把“worker 看不到管理工具”作为安全前提；修复方向是工具级授权 + 权限 deny 双保险。
4. **路径检查是 lexical 的（P2，已修复 `0d4baee`）**：`assertProjectLocal` 只做 resolve/relative，`.oh-my-team` 或 `agents/<role>` 为符号链接时可写到项目外。安全写入应基于 realpath 检查最近存在父目录，并对 leaf 用 `lstat` 拒绝 symlink。
5. **模型可控文本无硬上限（P2，已修复 `43e76ea`）**：`team_mark` 的 `current`/`blocker`、记忆条目（含 pinned）没有长度上限，却会被注入为系统指令；单次调用可把每个会话的指令撑到数百 KB。新增 schema 时应同时加 `maxLength`/`maxItems`。

## 完成唤醒（批次 D）

worker 进入 `review`/`blocked` 时，插件在 2 秒窗口内聚合事件，并向发起 spawn 的 Chief 会话发送一条通知；每个 session 每次状态只通知一次，`wakeOnDone=false` 可关闭，Chief 自身事件不触发。实现走插件事件链（`watchEvents → WakeNotifier → ctx.session.prompt`），不依赖 automation/cron。修改后需 build + install + reload 才在当前 OpenCode 生效。

## 边界

- P0/P1 的机制有代码路径或 POC 支撑；SEC-02/SEC-06 的真实 host 行为、Windows 符号链接、断电一致性仍未动态验证。
- 修复任一问题后同步更新本页和对应报告，并补回归测试；不要只改文档不改代码。
- 审查报告：`harness/res/audit-stability-2026-12.md`、`harness/res/audit-security-performance-2026-12.md`。
