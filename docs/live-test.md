# Live server test

`scripts/live-test.mjs` starts a private OpenCode server in a temporary git
repository and verifies the installed plugin.

## Smoke (no model)

```sh
pnpm test:live
```

Checks:

- the plugin loads from a local path
- `chief` is registered
- a project-level `team-<hash>-backend` agent is created
- the generated agent file exists
- the agent has `subagent` denied
- `ctx.location.project.canonical` resolves

## End-to-end (model)

```sh
pnpm test:live:model
```

Runs a real Chief session against a temporary repository:

```text
plan -> spawn -> wait -> verify -> merge -> cleanup -> report
```

The worker is asked to create and commit `e2e.txt`. The test then asserts:

- `e2e.txt` exists in the main checkout with content `E2E`
- the backend state is `done`
- the session is moved to the project root and retained
- the worktree is removed
- the merge commit exists
- the generated role agent file exists

Environment:

```sh
OH_MY_TEAM_MODEL=opencode-go/deepseek-v4.1-flash
OH_MY_TEAM_TIMEOUT=300000
```

`--keep` keeps the temporary repository and server log for debugging.
