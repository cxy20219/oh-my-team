# Agents

oh-my-team uses two agent layers.

## Chief

- Project-level primary agent registered by the plugin.
- Only registered after `team-init` writes `.oh-my-team/project.json`; it is not
  a global agent and does not appear in uninitialized projects.
- Management identity: plans, spawns, follows up, unblocks, verifies.
- Replaces the default system prompt; keeps build permissions and request
  settings.
- Does not use subagents.

## Worker role agents

Worker agents inherit the default OpenCode build prompt. Their role text is
appended per request by a `context` hook, so they keep build's general coding
behavior instead of replacing it.

| role | agent ID | title | responsibility |
|---|---|---|---|
| `arch` | `team-<hash>-arch` | 架构设计 | interfaces, data models, ADRs |
| `backend` | `team-<hash>-backend` | 后端开发 | API, services, data layer |
| `frontend` | `team-<hash>-frontend` | 前端开发 | UI, state, interaction |
| `test` | `team-<hash>-test` | 功能测试 | plans, cases, automation, acceptance |
| `docs` | `team-<hash>-docs` | 文档维护 | README, API docs, changelog |
| `review` | `team-<hash>-review` | 代码审查 | read-only diff review |

`<hash>` is the first eight characters of the stable project ID. It keeps
agent IDs unique because `ctx.agent.transform` is server-wide.

## Runtime registration

The plugin does not generate `.opencode/agents/*.md` files. Chief and role
agents are registered at runtime with `ctx.agent.transform` when the project is
active:

- Chief is registered only after `team-init` creates `.oh-my-team/project.json`.
- Role agents are registered from `project.json` roles and team state.
- Worktree locations register the same role agents when their plugin setup runs.
- All persistent data stays under `.oh-my-team/`.

OpenCode does not scan `.oh-my-team/` for agent definitions, so there is no
file-based agent layer to keep in sync. The tradeoff is that the plugin must be
loaded for Chief and role agents to appear; if the plugin is disabled, only
OpenCode's built-in agents exist.

## Per-agent prompt

Every role also has a Markdown prompt next to its memory and skills:

```text
<project>/.oh-my-team/agents/<role>/prompt.md
```

The file is created from the role template on first use and is injected by the
role `context` hook. OpenCode's base harness prompt still applies; `prompt.md`
only adds the role responsibilities and team collaboration rules.

`team_spawn` with `instructions` writes the override to this file, so the role
keeps its own prompt across restarts. Delete the file to regenerate it from the
template.

The base prompts and definitions extracted from OpenCode are recorded in
[harness/res/opencode-build-general-prompts.md](../harness/res/opencode-build-general-prompts.md):
build uses the default primary harness prompt, general uses the default subagent
prompt, and neither defines a custom `system`.

## Assignment

`team_spawn` accepts an optional `agent` per session:

```json
{
  "base": "main",
  "sessions": [
    {
      "role": "backend",
      "title": "后端开发",
      "agent": "team-abc123-backend",
      "branch": "team/backend",
      "prompt": "Implement the API contract."
    }
  ]
}
```

- Omit `agent` to use `team-<hash>-<role>`.
- Reusing a role switches the existing session to the requested agent.
- A user-defined agent with the same ID is detected by its description and left
  unchanged.
- Agent definitions are retained after cleanup; only worktrees are removed.

## Model inheritance

A worker session inherits the Chief session's selected model when it is created.
This keeps provider/auth/region behavior consistent between Chief and workers.
Override it per role with `model: { providerID, id }` in `team_spawn`.

## Role overrides

`team_spawn` also accepts `title`, `instructions`, `hidden`, `color`, `model`,
and `permissions` per session. `instructions` overrides the default role brief
for that role while the plugin is running.
