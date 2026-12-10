# Migration from opencode-team

The skill version stores state in `.opencode-team.json` and generated markdown in
`.opencode-team/SESSION_STATE.md`. The plugin uses `.oh-my-team/`.

## Import

Ask the Chief to call `team_migrate`, or invoke the tool from Code Mode:

```js
await tools.migrate({})
```

Optional inputs:

```json
{ "source": ".opencode-team.json", "force": false }
```

- `source` defaults to `.opencode-team.json`, then `.opencode-team/state.json`.
- The old file is **never deleted**.
- Existing `.oh-my-team/state.json` is replaced only with `force: true`.
- Sessions keep their old `sessionID`, branch, directory, status, current task,
  and blocker.
- Old sessions have no `agent`; the next `team_spawn` for that role creates a
  project-level role agent and switches the session.

## What is not migrated

- Old `.opencode-team/worktrees/` directories are left in place. The new
  `team_spawn` uses `.oh-my-team/worktrees/<role>` and moves the reused session
  to the new worktree.
- Old attachments are not copied.
- Old `chief.md` and the `opencode-team` skill are not removed. Disable the old
  agent file to avoid two Chiefs with the same ID.

## After import

```js
await tools.doctor({})
await tools.agents({})
```

`team_doctor` reports the legacy files until they are removed manually. Remove
them only after you have verified the imported state.
