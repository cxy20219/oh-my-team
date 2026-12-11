> 在执行任何操作前，必须先根据下方文件索引查阅获取足够上下文，确认信息充分后再行动；`harness/harness.md` 是必须查阅的项目总览。

# 文档索引，按需查阅

- [Harness 开发指南](harness/harness.md)：项目结构、硬约束、常用入口
- [安装并验证插件](harness/flow/install-plugin-and-verify.md)：构建、安装自包含副本、reload 和验证步骤
- [插件激活失败导致请求失败弹窗](harness/exp/plugin-activation-request-failures.md)：根因、修复和排查边界
- [team_* 信任边界与已知风险](harness/exp/team-tool-trust-boundaries.md)：路径穿越、state 写入、工具授权等审查结论
- [自改进 P1 已实现边界](harness/exp/self-improve-p1.md)：learning_review、candidate/audit、SELF-02 与后续阶段
- [自改进闭环方案](docs/plans/self-improve-v1.md)：每日复盘、技能草稿、数据布局与阶段
- [自改进 P1 设计](docs/plans/self-improve-p1-design.md)：schema、调度、权限、锁顺序与测试计划
- [增量审查报告（2026-12）](harness/res/audit-incremental-2026-12.md)：自改进前置风险、剩余性能项与新代码缺陷
- [稳定性审查报告（2026-12）](harness/res/audit-stability-2026-12.md)：P1/P2 问题、复现与测试缺口
- [安全与性能审查报告（2026-12）](harness/res/audit-security-performance-2026-12.md)：P0 路径穿越、权限边界与性能开销
- [OpenCode build/general 原始提示词](harness/res/opencode-build-general-prompts.md)：默认 harness 提示词和 Agent 定义
- [安装说明](docs/install.md)：插件安装目录、配置和模块缓存说明
- [Agent 说明](docs/AGENTS.md)：Chief、角色 Agent、生成文件和模型继承
- [跨设备同步](docs/cross-device.md)：项目身份、会话绑定和 portable 文件
