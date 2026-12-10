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
| `.opencode/agents/team-*.md` | oh-my-team (generated role agents) |
| `AGENTS.md` / `harness/**` | harness-evolver or user |

The plugin never writes `AGENTS.md` or `harness/**`.

## OpenCode integration

- `ctx.agent.transform` registers `chief` and worker role agents.
- Worker agents keep an empty system prompt to inherit build's default prompt;
  role text is appended by `ctx.session.hook("context")`.
- `ctx.tool.transform` registers `team_*`.
- `ctx.command.transform` registers `/team-*`.
- `ctx.session.instructions.entry.put` injects the short team state into sessions.
- `ctx.event.subscribe` updates state on execution/idle/permission/form events.
- `ctx.session.create/prompt/move/switchAgent/get` manages top-level sessions and
  assigns role agents.
- Worktrees are created with the core Git helper under `.oh-my-team/worktrees/`.

## Agent files

Because agent transforms are server-wide while agent files are location-scoped,
role agents use both:

- `.opencode/agents/team-<project-hash>-<role>.md` for project-level persistence.
- A matching transform for immediate availability.
- Project-scoped IDs prevent collisions between open projects.

See [compatibility.md](compatibility.md) for the probes behind these decisions.

## Next

- Custom OpenCode worktree strategy.
- Project-family resolver for worktree locations.
- Integration tests against a live OpenCode server.
- Codex/DSH adapters.
