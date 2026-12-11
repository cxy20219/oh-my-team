# v2 综合评估汇总（2026-12-11）

基线 `591f486` / plugin-43。三份原始报告：

- [安全与稳定性](./audit-v2-security-stability.md)
- [Token 与协作效率](./audit-v2-token-collaboration.md)
- [性能与资源](./audit-v2-performance.md)

## 结论

- 无 P0。
- **4 个 P1 全是安全/数据完整性问题**，均已有 POC；建议第一批修复。
- Token 与协作的最大问题是**全量 state 重复广播/回显**、**instruction 只增不减**、**逐 worker 唤醒**。
- 性能稳态热路径很轻（context hook 0.6–0.9ms）；最慢的是 `team_collect/report` 的串行 git 子进程（95–131ms）。

## 第一批：安全/数据完整性（P1）

| 编号 | 问题 | 证据 | 修复方向 |
|---|---|---|---|
| CUR-01 | curator 用未校验 `skills.json` id 做 rename；`../../src` 可把项目目录移走 | 临时项目 POC：`src/marker` 被移到 `.oh-my-team/src`；插件默认每周自动跑 | 用 `readSkillIndex` 校验；id 正则；`from/to` 必须 worktrees/ skills 直接子目录；lstat 拒绝 symlink |
| CUR-02 | 无 usage 记录 = 30 天未用；首次周检查归档所有无记录技能 | POC：新建技能首次周检查即 archive | 加 createdAt/promotedAt 宽限；无记录先跳过一轮 |
| DAILY-01 | `skipped-no-new` 仍写 `lastReviewDate=today`；当天后续新消息永不再复盘；失败当天不能重试 | POC：首个空 idle 后新消息返回 already-reviewed | 只有成功/确认真无内容才推进日期；失败清 dailyAttempts 或允许重试 |
| AUDIT-01 | `reconcileAudits/undoBatch` 信任 audit `change.path`；伪造 prepared audit 可覆盖 README | POC：下一次 review 覆盖 README | 路径 containment + hash 校验；只允许 learning 目录/项目内受控路径；签名或白名单 |

## 第二批：Token 与协作效率

| 问题 | 数据 | 改法 | 预计收益 |
|---|---|---|---|
| 全量 state 双写/回显 | Chief 历史 65.5K tokens：63 条 system 通知 + 81 个工具结果整表 | 紧凑 state（1,453→432 chars）；工具只回变化摘要；worker 只看 own row | 状态相关 token 降 70–97% |
| instruction 只追加不压缩 | Chief 55 条 29.8K chars；当前文件仅 3.7K/3.3K | 超阈值 `entry.remove` + 新 snapshot compaction | 每请求约 −5K tokens |
| 逐 worker 唤醒 | 13 次 wake → 约 5.3M cache read tokens | 15–30s 聚合或整轮聚合；wait 中抑制 wake；优先 queue | 唤醒轮次 13→约 3 |
| wait 旧快照 | 14 次 wait 中 6 次超时；看不到期间 blocked | 每轮重读 state；blocked 提前返回；缩短默认超时 | 减少空等 |
| spawn/send 固定 steer | busy 计算未使用；复用运行中 worker 会打断 | busy→queue，显式 interrupt 才 steer | 减少重做/重复汇报 |

## 第三批：性能与资源

| 问题 | 数据 | 改法 | 预计收益 |
|---|---|---|---|
| collect/report 串行 git | collect 6 roles 131ms（18 个 git），report 95–123ms（12 个） | 按角色并行 4–6；`(realpath, base, HEAD sha)` 短 TTL 缓存 | 降至 30–45ms / 20–35ms |
| skill outcome 写入 | succeeded 事件 2.27ms，其中 1.57ms 写 20 条 usage；10k usage 后 4.51ms | 无 read 时不写全部技能；批量 append；usage 轮转 | 事件 0.6–0.8ms，写盘 20→0–1 行 |
| session RPC 放量 | saveAndPublish 对 41 个会话 put；Chief 热路径 6 次 get | 只注入变化/活跃会话；缓存签名 | 真实 host 收益需补测 |

## 建议执行顺序

1. 安全 P1 ×4（CUR-01、AUDIT-01、CUR-02、DAILY-01）+ 回归测试。
2. Token：紧凑 state + 工具不回显 + instruction compaction + wake 聚合。
3. 协作：wait 重读 state/blocked 提前返回；spawn/send busy→queue。
4. 性能：collect/report git 并行/缓存；outcome/usage 收敛；session RPC 收敛。

## 未验证

- 真实 OpenCode 2.5.1 Desktop、多项目/多设备 E2E；worker shell/file 沙箱；event 作用域。
- token 数值为 chars/4 估算；性能为 mock Ctx 插件侧开销，非端到端。
- 多进程、Windows、断电、真实大仓库 diff。
