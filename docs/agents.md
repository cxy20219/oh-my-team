# Agents

oh-my-team uses two agent layers.

## Chief

- Project-level primary agent registered by the plugin.
- Only registered after `team-init` writes `.oh-my-team/project.json`; it is not
  a global agent and does not appear in uninitialized projects.
- Management identity: plans, spawns, follows up, unblocks, verifies.
- Uses the full prompt in `.oh-my-team/agents/chief/prompt.md`; does not inherit
  the build system prompt.
- Uses the plugin's default permission set.
- Does not use subagents.

## Worker role agents

Worker agents do not borrow the OpenCode build system prompt. Their full system
prompt is assembled from three files under `.oh-my-team/agents/`:

```text
base.md                 shared worker base: working style, delivery, communication
team-rules.md           shared team collaboration rules
<role>/prompt.md        role responsibilities, deliverables, boundaries
```

The assembled prompt is set with `ctx.agent.transform` when the role agent is
registered. Role changes therefore apply on plugin setup or the next agent
refresh, without generating `.opencode` files.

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

Every role has a Markdown prompt next to its memory and skills:

```text
<project>/.oh-my-team/agents/<role>/prompt.md
```

The file is created from the role template on first use. The full worker system
prompt is `base.md` + `team-rules.md` + `<role>/prompt.md`; it is set on the
agent at registration, not appended per request.

`team_spawn` with `instructions` writes the override to this file, so the role
keeps its own prompt across restarts. Delete the file to regenerate it from the
template. Edit `base.md` or `team-rules.md` to change all worker agents at once.

For comparison, the original OpenCode build/general definitions are recorded in
[harness/res/opencode-build-general-prompts.md](../harness/res/opencode-build-general-prompts.md).
They are no longer the worker base.

## Memory language

Memory entries are written in the language the user used in the conversation.
Maintenance and tidy must not translate entries or force another language. On
first initialization, team memory gets one baseline project entry in the
initiating session's language; later Chief reviews add team-level facts.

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
