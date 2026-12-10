# oh-my-team

OpenCode team orchestration plugin: plan, spawn, manage, verify, and retain top-level sessions.

> Status: early scaffold. The plugin registers `chief`, `team_*` tools, commands, project-local worktrees, and event-driven state injection. Merge/cleanup automation is next.

## Why a plugin

A skill can describe a workflow, but an OpenCode plugin can own it:

- register a `chief` primary agent automatically
- add `team_*` tools
- subscribe to session events instead of relying on shell watchers
- inject team state into sessions through instruction entries
- create project-local worktrees under `.oh-my-team/worktrees/`
- install and update with OpenCode's plugin manager

## Install

Published package (planned):

```sh
opencode plugin add @oh-my-team/opencode@latest
```

Local development:

```jsonc
// .opencode/opencode.jsonc
{
  "plugins": ["./.opencode/plugins/oh-my-team"]
}
```

## What it registers

### Agent

`chief` — a primary team lead that plans, spawns, follows up, unblocks, and verifies. It is project-scoped and does not use subagents.

### Tools

| Tool | Purpose |
|---|---|
| `team_plan` | Validate goal, acceptance, workstreams, boundaries, and duplicate roles |
| `team_spawn` | Create/reuse project-local worktrees and top-level sessions, send prompts |
| `team_status` | Read state and live session status; inject state into the current session |
| `team_send` | Send a follow-up task to one role |
| `team_mark` | Update status/current/blocker |
| `team_publish` | Write `.oh-my-team/SESSION_STATE.md` |
| `team_doctor` | Check project scope, state, worktrees, and session project IDs |

### Commands

- `/team-plan`
- `/team-status`

## Project state

```text
<project>/.oh-my-team/
├── state.json
├── SESSION_STATE.md
└── worktrees/<role>
```

- Only the current project is managed.
- Worktrees are project-local and added to `.git/info/exclude`.
- `SESSION_STATE.md` is injected into team sessions as an instruction entry.
- Sessions are retained after worktrees are cleaned; they are not deleted by default.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```

## Packages

- `@oh-my-team/core` — platform-neutral plan, state, and worktree primitives.
- `@oh-my-team/opencode` — OpenCode plugin adapter.

## License

Apache License 2.0. See [LICENSE](LICENSE).
