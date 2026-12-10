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
| `.oh-my-team/state.json` | oh-my-team |
| `.oh-my-team/SESSION_STATE.md` | oh-my-team |
| `.oh-my-team/worktrees/` | oh-my-team |
| `AGENTS.md` / `harness/**` | harness-evolver or user |

The plugin never writes `AGENTS.md` or `harness/**`.

## OpenCode integration

- `ctx.agent.transform` registers `chief`.
- `ctx.tool.transform` registers `team_*`.
- `ctx.command.transform` registers `/team-*`.
- `ctx.session.instructions.entry.put` injects the short team state into sessions.
- `ctx.event.subscribe` updates state on execution/idle/permission/form events.
- `ctx.session.create/prompt/move/get` manages top-level sessions.
- Worktrees are created with the core Git helper under `.oh-my-team/worktrees/`.

## Next

- Custom OpenCode worktree strategy.
- Merge/cleanup tools.
- Attachment forwarding helpers.
- Integration tests against a live OpenCode server.
- Codex/DSH adapters.
