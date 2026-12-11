# Architecture

## Goal

Keep team orchestration portable while making OpenCode a first-class host.

```text
packages/core       plan/state/worktree primitives, no OpenCode dependency
packages/opencode   OpenCode plugin adapter
```

Future hosts implement the same core operations:

- `packages/codex`
- `packages/dsh`
- `packages/cli`

## Ownership

| Path | Owner |
|---|---|
| `.oh-my-team/plan.json` | oh-my-team |
| `.oh-my-team/state.json` | oh-my-team |
| `.oh-my-team/SESSION_STATE.md` | oh-my-team |
| `.oh-my-team/worktrees/` | oh-my-team |
| `harness/**` (legacy) | user |

The plugin does not write project docs; durable project knowledge lives in agent memory and skills.

## OpenCode integration

- `ctx.agent.transform` registers `chief` and worker role agents at runtime.
- Worker agents use a full custom system prompt assembled from
  `.oh-my-team/agents/base.md`, `team-rules.md`, and `<role>/prompt.md`.
- `ctx.tool.transform` registers `team_*`.
- `ctx.command.transform` registers `/team-init` and other team commands.
- `ctx.session.instructions.entry.put` injects the short team state into sessions.
- `ctx.event.subscribe` updates state on execution/idle/permission/form events.
- `ctx.session.create/prompt/move/switchAgent/get` manages top-level sessions and
  assigns role agents.
- Worktrees are created with the core Git helper under `.oh-my-team/worktrees/`.

## Agent registration

Agents are registered only at runtime:

- `team-init` writes `.oh-my-team/project.json`, registers project-local Chief,
  and switches the current session to Chief without a model turn.
- Role agents are registered from `project.json` roles and team state.
- Worktree locations register the same role agents during their plugin setup.
- No `.opencode/agents` files are generated; all persistent prompts live under
  `.oh-my-team/agents/<role>/prompt.md`.

OpenCode does not scan `.oh-my-team/` for file-based agents, so Chief and role
agents exist only while the plugin is loaded. This is the cost of keeping all
project agent data in one directory.

See [compatibility.md](compatibility.md) for the earlier file-based probes.

## Next

- Custom OpenCode worktree strategy.
- Project-family resolver for worktree locations.
- Integration tests against a live OpenCode server.
- Codex/DSH adapters.
