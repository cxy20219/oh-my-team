# 安装并验证插件

## 适用

修改插件代码后，在本机让 OpenCode 加载新版并确认 Agent、工具和请求都正常。

## 前置

- 已 `pnpm install`。
- 知道全局配置 `~/.config/opencode/opencode.jsonc` 的 `plugins` 当前值。

## 步骤

1. 类型与测试：

   ```sh
   pnpm typecheck && pnpm test
   ```

2. 构建并安装到新的自包含目录（N 递增）：

   ```sh
   pnpm build
   OH_MY_TEAM_PLUGIN_DIR=~/.config/opencode/oh-my-team-plugin-N \
     node scripts/install-opencode.mjs --no-build
   ```

3. 把全局配置的 `plugins` 改为：

   ```jsonc
   "file:///Users/you/.config/opencode/oh-my-team-plugin-N"
   ```

4. 重新加载并验证：

   ```sh
   opencode reload
   opencode plugin list
   ```

   然后在项目 TUI 执行 `/team-init`，再验证：

   ```sh
   opencode api get /api/agent/chief
   opencode run --auto --agent team-<hash>-backend --model <provider>/<model> "Reply OK"
   ```

   Chief 只应出现在已初始化的项目；未初始化项目不应出现 `chief`。

5. 检查日志没有新的 `failed to load plugin` 或 503：

   ```sh
   grep -E "failed to load plugin|plugins did not finish activating" \
     ~/.local/share/opencode/log/opencode.log | tail
   ```

## 验证

- `opencode plugin list` 的 SOURCE 指向新目录。
- `/api/agent/chief` 返回 200，角色 Agent 能完成一次短回复。
- `opencode reload` 成功，不出现旧 worktree 路径的 `Directory not found`。

## 失败回退

- 插件加载失败：确认没有指向仓库的 `plugins` 路径或 `~/.config/opencode/plugins/oh-my-team`；
  换新目录重装后 reload。
- reload 报旧 worktree 不存在：恢复 `.oh-my-team/worktrees/<role>` 空占位目录。
- 仍失败：把全局配置改回上一个可用的插件目录并 reload，保留失败日志再排查。

## 最近验证

2026-12-10，`oh-my-team-plugin-19`：reload 成功，`plugin list` 正常，backend Agent 返回
`FINAL_AGENT_OK_2`，日志无新增激活失败。
