# 插件激活失败导致大量请求失败弹窗

## 现象

桌面端连续弹出 “request failed”。日志出现大量 `failed to load plugin`，目标为
`~/.config/opencode/plugins/oh-my-team`，cause 类似
`Export named 'updateTeamState' not found in module packages/core/dist/index.js`；
相关请求返回 503 `Location plugins did not finish activating`。

## 根因

全局配置或 OpenCode 自动加载目录指向了开发仓库（常见为目录符号链接）。
仓库正在重建时，`dist` 处于半写入或 core/opencode 版本不一致状态，插件
import 失败。OpenCode 按 location 激活插件；插件激活失败会让该 location
的每个请求失败，UI 就表现为大量请求失败弹窗。

## 做法

1. `pnpm build` 后用 `node scripts/install-opencode.mjs` 安装自包含副本；全局
   `plugins` 指向副本（新目录更好，避免模块 URL 缓存），不指向仓库。
2. 删除 `~/.config/opencode/plugins/oh-my-team` 等自动加载的旧入口；安装脚本
   发现该路径会警告。
3. 插件 `setup` 中把 Chief、工具、hooks、角色 Agent 注册改为 `bestEffort`；
   单个注册失败只 `console.error`，不阻断插件激活。
4. 跨设备/首次 bootstrap 创建角色会话时，继承触发它的 Chief 会话 model；
   否则新建会话没有 model，首条消息会请求失败。

## 边界

- import 阶段的语法/导出错误无法在 `setup` 内捕获，只能靠自包含副本避免。
- 不要用开发仓库路径做长期安装；只在一次性调试时使用，调试后恢复副本路径。
- 排查时先看日志里的 `failed to load plugin` 目标路径和 cause，再看是否出现
  503，不要只看 UI 弹窗。

## 创建 Agent 时的 404 弹窗

- 现象：创建/刷新角色 Agent 时桌面端连续弹出失败提示，日志是短时间的
  `GET /api/agent` 404 `LocationNotFoundError`，不是插件激活失败。
- 根因：`opencode reload` 会短暂卸载并重建所有 location；桌面端收到
  `agent.updated` 后刷新 Agent 列表，落在重建窗口内就会 404。Agent 文件和
  会话实际创建成功。
- 放大因素：早期实现会在激活时写 `.opencode/agents/*.md`，且 build 权限分两批
  到达，导致同一批 Agent 文件被写两次，触发额外 watcher 和 `agent.updated`。
- 现行做法：不再生成 `.opencode/agents`，Chief 和角色 Agent 全部运行时注册；
  Agent 数据只在 `.oh-my-team/`。activation 不再产生 Agent 文件 watcher 事件。
- 必须 reload 时先关闭桌面端，或接受短暂弹窗；创建 Agent 不要依赖 reload。

## 验证

`opencode plugin list` 显示 `oh-my-team`；`opencode api get /api/agent/chief`
正常返回；日志无新的 `failed to load plugin`；`opencode run --agent team-...`
正常完成。插件诊断在 `.oh-my-team/logs/oh-my-team.log`，1 MiB 轮转，保留
`oh-my-team.log.1` 到 `.3`。日志应只出现一次 `plugin setup` 和实际变化的
`agent file written`，稳定后的 Chief 请求不应反复重写 Agent 文件。
