# 自改进 P1 的已实现边界

2026-12-11 实现并验证。设计见 `docs/plans/self-improve-p1-design.md`，方案见 `docs/plans/self-improve-v1.md`。实现入口：`packages/opencode/src/learning-*.ts`、`team-role.ts`。

## 已实现

- `learning_review` 手动工具：默认仅 Chief；worker 默认关闭，`learningManualWorkers=true` 时仅 own、每日 3 次/60s 冷却；参数仅 `scope/force/dryRun`。
- 全对话增量游标：per-device `sessionID+messageID`、当天窗口、每 session 200 条、全 agent 24k 字符；不在 context hook 热路径。
- candidate/audit：内容寻址、绑定 committed audit、prepared→committed→reconcile、按批 hash 校验 undo、跨项目/越界 session 过滤、损坏文件跳过。
- SELF-02 读路径加固：skills 只读 active、文件/条数/active 预算上限、catalog/role 属性转义 `<`/`>`、readSkill 256 KiB 截断。
- 锁顺序：项目锁 → scope 写锁；并发测试覆盖。
- 数据布局：`schedule/candidates/audit` portable；`queue.json` 设备本地；全部在 `.oh-my-team/agents/<role>/learning/`。

## 未实现（后续阶段）

- P2：自动每日触发（idle/context 调度接线）、candidate 自动晋升。
- P3：skill 评分、合并、淘汰、top-K 相关性注入。
- P4：团队 active skill、跨设备（多设备）协调、使用面板。

## 已知边界

- SELF-01：worker 与用户同权，可绕过工具权限直接写文件；candidate/audit 只经内部 API 写入，提高篡改成本但不是安全边界。
- 授权依赖 host 提供的 `context.agent` 与 state/session 归属；真实 host 未做端到端验证。
- 锁仍为进程内；多插件实例/多进程共享项目目录未覆盖。
- 缓存用 mtime 判失效，同毫秒外部修改可能短暂命中旧缓存。
- 学习/性能验证均为 mock Ctx + 真实临时文件/git，未跑真实 OpenCode server E2E。
