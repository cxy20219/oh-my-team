# 验证：OpenCode 桌面端原生 Secrets 与插件表单（2026-12-12）

## 结论

- 桌面端确实有原生掩码输入，但它只服务于 OpenCode 内置的 `request_secret` 工具
  （以及 `env_secret` 表单元数据），**不会**渲染插件自定义的 `vault_request` 表单。
- 该能力属于 `experimental.env_secrets`，默认关闭；未开启时
  `GET /api/experimental/secret` 返回 403。
- 开启后，`request_secret` 能完成“掩码输入 → 写入本机 Secrets →
  shell 自动注入”的闭环；模型只看到名称和状态，看不到值。

## 证据

1. 桌面端 bundle（`app.asar`）中：
   - 只有 `metadata.kind === "question" | "mcp-elicitation" | "websearch.provider"`
     的表单会进入通知/待处理队列；
   - 原生 secret 输入组件只注册给工具名 `request_secret`；
   - `secretRequest.pending()` 通过 `metadata.tool.id === 工具调用 ID` 查找表单。
2. CLI 内置工具 `request_secret`（`opencode.tool.env-secret`）：
   - 表单 `metadata.kind = "env-secret"`，并带 `tool: { messageID, id }`；
   - 写入后只返回 `{ name, status, scope }`。
3. 实测（本机 OpenCode v2.5.1，项目 `oh-my-team`）：
   - 早期未加策略时，`request_secret` 返回
     `OH_MY_TEAM_TEST_KEY is now set (project scope)`；
   - 加入 `execute.before` 强制策略后，不传 scope 调用返回
     `OH_MY_TEAM_SCOPE_TEST is now set (global scope)`，API 列表确认 `scope: "global"`；
   - `shell` 中两个测试变量都存在（只检查了存在与长度，未打印值）；
   - `DELETE /api/experimental/secret` 删除后，列表为空，shell 中不再注入。

## 限制

- 原生 Secrets 的静态加密实现未逐行验证；它保证写后不可读（API 不返回值），
  但不等同于 vault 的口令派生加密。
- `env_secrets` 是实验特性，升级后行为可能变化。
- 强制 `global` 只覆盖 `request_secret` 工具；手动 Settings 和宿主
  `/api/experimental/secret` 仍可创建 project scope，插件无法阻止任意 shell/API。
- 本次未用真实密钥测试 redaction；只验证了注入与删除。

## 决策

- 默认使用 OpenCode 原生 Secrets；`request_secret` 工具调用强制 `global`（本机存储，不写入项目）。
- 所有团队 agent 都可调用 `request_secret`；`execute.before` 始终把 scope 改为 `global`。手动 Settings/API 不受此 hook 约束。
- `vault_*` 默认不注册，仅在 `OH_MY_TEAM_VAULT=1` 时作为离线/无头场景的旧方案启用；`vault_remove` 已移除。
- 删除仅由用户在 Settings 手动执行；插件不注册删除工具，并在 shell 层拒绝明显的 secret delete 命令（best-effort）。
- 桌面端不要再依赖插件自定义表单收集密钥。
