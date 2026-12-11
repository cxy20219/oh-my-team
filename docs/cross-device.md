# Cross-device use

oh-my-team separates portable project intent from device-local runtime.
OpenCode sessions are stored in the local database on each device and are never
synced by the plugin. A second device gets new sessions that share the same
project identity and are rehydrated from portable memory.

This is a hand-off model: use one device at a time, sync files, then start a
Chief chat on the other device. It is not live multi-device collaboration.

## File layout

```text
<project>/.oh-my-team/                  # git-ignored as a whole
├── project.json                        # portable: stable project ID, base, roles
├── plan.json                           # portable: goal, acceptance, workstreams
├── memory/
│   ├── team.md                         # portable: shared team memory
│   ├── archive/                        # device-local: archived team entries
│   └── meta/                           # device-local: memory runtime
│       ├── journal.jsonl
│       ├── revisions.json
│       ├── pending.json
│       ├── queue.json
│       ├── reviewed.json
│       ├── tidy.json
│       ├── tidy/
│       └── snapshots/<sessionID>.json
├── agents/base.md                      # portable: shared worker base prompt
├── agents/team-rules.md                # portable: shared team rules
├── agents/<role>/                      # <role> includes chief
│   ├── memory.md                       # portable
│   ├── prompt.md                       # portable: per-agent role prompt
│   ├── skills.json                     # portable
│   ├── skills/<skill-id>/SKILL.md      # portable
│   ├── archive/                        # device-local
│   └── learning/                       # P1 self-improvement workspace
│       ├── schedule.json               # portable: daily marker + per-device cursor
│       ├── candidates/                 # portable: draft memory/skill candidates
│       ├── audit/                      # portable: review before/after snapshots
│       ├── queue.json                  # device-local: daily claim queue
│       └── inject/                     # device-local: P3 hint cache
├── state.json                          # device-local: role -> session bindings
├── SESSION_STATE.md                    # device-local: rendered from state.json
├── runtime/device.json                 # device-local: this device's ID
├── logs/oh-my-team.log                 # device-local: plugin diagnostics, 1 MiB rotation
└── worktrees/<role>/                   # device-local: Git worktrees
```

The portable set is exactly:

- `.oh-my-team/project.json`
- `.oh-my-team/plan.json`
- `.oh-my-team/memory/team.md`
- `.oh-my-team/agents/base.md`
- `.oh-my-team/agents/team-rules.md`
- `.oh-my-team/agents/<role>/memory.md`
- `.oh-my-team/agents/<role>/prompt.md`
- `.oh-my-team/agents/<role>/skills.json`
- `.oh-my-team/agents/<role>/skills/**`
- `.oh-my-team/agents/<role>/learning/schedule.json`
- `.oh-my-team/agents/<role>/learning/candidates/**`
- `.oh-my-team/agents/<role>/learning/audit/**`

`learning/queue.json` and `learning/inject/**` are device-local. Copying the
queue can leave stale claims; the plugin resets a queue whose `deviceID` does
not match this device.

Copy portable files only. Session bindings, memory metadata, snapshots, queues,
worktrees, and the device ID are local to each checkout and must not be copied.

Plugin diagnostics go to `.oh-my-team/logs/oh-my-team.log`. The active file
rotates at 1 MiB and keeps three backups (`oh-my-team.log.1` to `.3`). Logs are
device-local and never part of the portable set.

The whole `.oh-my-team/` directory is git-ignored. Never commit it; sync it by
copying files or with an external sync tool.

## Project identity

`project.json` is the cross-device anchor:

```json
{
  "version": 1,
  "projectID": "3f6c9a0d4b8e4c7d9a1b2c3d4e5f6071",
  "base": "main",
  "roles": {
    "backend": {
      "title": "后端开发",
      "agent": "team-3f6c9a0d-backend"
    }
  }
}
```

- `projectID` is stable. If the file exists, the plugin reuses it exactly.
- Role agent IDs are derived from `projectID` and the role name, not from the
  project path. Moving the checkout to a different absolute path on another
  device does not change the identity.
- A role may carry an explicit `agent`, `skills`, or `instructions`. A custom
  agent ID is preserved; legacy agent IDs generated from the checkout path are
  migrated to the stable projectID form.
- If `project.json` is missing or invalid, the plugin rebuilds it from local
  state and `agents/` directories when possible. It may derive `projectID` from
  `origin` or generate a random UUID, so a missing file can produce a new
  identity and new agent IDs. Always sync `project.json`.

## Bootstrap flow

Bootstrap runs on the first Chief chat in the project on a device, after the
portable files have been copied. Plugin load alone does not create sessions.

1. **Read identity.** Read `project.json`. If it is missing, rebuild it from
   local state and role directories. Create `runtime/device.json` if this device
   has no ID yet.
2. **Read roles.** Use the role definitions in `project.json`. Chief is the
   session that is already running; bootstrap creates the worker roles.
3. **Reconcile bindings.** For each role, compare the local binding in
   `state.json` with the sessions in this device's OpenCode database. Reuse a
   valid session; replace stale or foreign sessions. Create missing role
   sessions as top-level sessions at the project root, using the role title and
   agent ID from `project.json`.
4. **Persist locally.** Write the repaired role/session bindings to `state.json`
   and refresh `SESSION_STATE.md`. Nothing about sessions is written back to
   `project.json`.
5. **Inject memory.** Provide full team and agent memory snapshots as
   instruction entries for the sessions it owns. The local snapshot cache under
   `memory/meta/snapshots/` is empty on a new device, so this is a full snapshot,
   not a delta.
6. **Stop before work.** Do not prompt any agent and do not create worktrees.
   Worktrees are created lazily by `team_spawn`.

Bootstrap does not copy files, resume old conversations, delete sessions, or
start team work. After it finishes, the team is still idle until Chief prompts
the roles.

## Validation rules

| Case | Behavior |
|---|---|
| `project.json` is valid | Use `projectID` and roles as-is. |
| `project.json` is missing or invalid | Rebuild from local state and `agents/` if possible; a new `projectID` may be generated. Prefer restoring `project.json` from backup when identity matters. |
| Role has no `agent` | Derive the agent ID from `projectID` and the role name. |
| No local binding for a role | Create a top-level role session at the project root and write the binding locally. |
| Binding points to a session ID that is absent from the local database | Treat it as stale: discard the binding and create a replacement at the project root. |
| Session belongs to another project | Treat it as foreign: never prompt or reuse it; clear the binding and create a local replacement. |
| Binding points into a worktree that does not exist on this device | Treat it as stale: rebind to a project-root session. |
| Role memory or skills are missing | Initialize an empty workspace. Missing memory is not invented. |
| Valid local session exists | Reuse it; do not create a duplicate role session. |

Only the bound session for a role is managed by team tools. Other sessions are
left untouched.

## Manual sync checklist

Use this when moving a project to another device or alternating between devices.

### Before copying

- [ ] Let every session finish. Do not copy while a worker or memory maintenance
      is writing.
- [ ] Decide which device is the source of truth. If both devices changed
      memory or plan files, merge them first (see [Conflicts](#conflicts)).
- [ ] Make sure the target checkout has the same Git commit and branch. Code
      travels through Git, not through `.oh-my-team/`.
- [ ] Do not `git add .oh-my-team/`. The directory is git-ignored; keep it out of
      commits.

### Copy only these paths

```text
.oh-my-team/project.json
.oh-my-team/plan.json
.oh-my-team/memory/team.md
.oh-my-team/agents/base.md
.oh-my-team/agents/team-rules.md
.oh-my-team/agents/<role>/memory.md
.oh-my-team/agents/<role>/prompt.md
.oh-my-team/agents/<role>/skills.json
.oh-my-team/agents/<role>/skills/
.oh-my-team/agents/<role>/learning/schedule.json
.oh-my-team/agents/<role>/learning/candidates/
.oh-my-team/agents/<role>/learning/audit/
```

Repeat for every role directory, including `chief`, and preserve the directory
structure.

### Never copy these paths

```text
.oh-my-team/state.json
.oh-my-team/SESSION_STATE.md
.oh-my-team/runtime/
.oh-my-team/logs/
.oh-my-team/memory/meta/
.oh-my-team/memory/archive/
.oh-my-team/agents/<role>/archive/
.oh-my-team/agents/<role>/learning/queue.json
.oh-my-team/agents/<role>/learning/inject/
.oh-my-team/worktrees/
```

`state.json` contains session IDs that only exist on the source device.
OpenCode sessions and runtime agent registrations also stay behind; prompts and
memory travel through `.oh-my-team/agents/<role>/`.

### On the target device

- [ ] Copy the portable files before starting OpenCode, or at least before the
      first Chief chat.
- [ ] Start OpenCode at the project root.
- [ ] If this checkout has no `.oh-my-team/project.json` or Chief is not in the
      agent selector, run `/team-init` once. It initializes the project, creates
      or reuses a local session for each `project.json` role, and switches the
      current session to Chief.
- [ ] Open a Chief chat and send the first message. Memory hooks inject the
      portable memory and skills; no extra bootstrap prompt is needed.
- [ ] Run `team_status` or `team_doctor` to confirm the roles and bindings.
- [ ] Run `memory_usage` or `memory_recall` to confirm team and agent memory.
- [ ] Start work with `team_spawn`. Worktrees and role agents are created on
      demand; old worktree directories and session IDs are not reused.
- [ ] Keep `state.json`, `runtime/`, and `worktrees/` local from now on.

If you use an external sync tool, configure it to include only the portable set
and exclude everything else under `.oh-my-team/`. Pause sync while agents are
running, or the other device may pick up a half-written set of files.

## Conflicts

Bootstrap does not resolve file conflicts. It expects the portable files to be a
consistent snapshot.

- **Copy before Chief chat.** Copy the latest files to the target before starting
  the Chief chat. If you copy while the project is already open, reload OpenCode
  before the next Chief chat so the new files are loaded.
- **Memory is plain Markdown.** `memory/team.md` and `agents/<role>/memory.md`
  are line-oriented Markdown. Merge entries by hand, keep the `[id: ...]`
  metadata intact, and do not leave duplicate entries.
- **Conflict markers.** The plugin does not reject unresolved conflict markers
  today. Resolve `<<<<<<<`, `=======`, and `>>>>>>>` before the next Chief chat.
  Rejecting conflict-marker content in memory files is a planned hardening step.
- **`project.json`.** Keep exactly one `projectID`. If both devices changed
  roles, merge the `roles` object into the file that owns the identity; do not
  let a sync tool replace it with a different `projectID`.
- **Learning files.** `learning/schedule.json` merges per device: each device
  owns its `cursor.<deviceID>` section and the latest review fields win.
  Candidates are content-addressed (`cand-<hash>`); keep both when IDs differ,
  and merge evidence/confidence when they match. Audit batches are append-only.
  Never sync `learning/queue.json` or `learning/inject/**`.
- **Accidental runtime copy.** If `state.json` or other runtime files are copied
  anyway, bootstrap repairs role/session bindings. Other local artifacts (queue,
  snapshots, statuses, worktree paths) are not cleaned; remove the copied
  runtime files if behavior looks stale.

## Limitations

- **No session sync.** Transcripts, session IDs, permissions, pending forms,
  attachments, and in-flight prompts stay on the source device. A new device
  starts new conversations; only portable plan and memory content carries over.
- **No live collaboration.** There is no locking, automatic transport, or merge
  engine. Alternate devices; do not run the same team on both at once.
- **Full snapshots only.** Snapshot caches and revision deltas are local. A new
  device gets a full memory snapshot on first use; deltas are not replayed
  across devices.
- **Archive history stays behind.** Archived entries and tidy batches are not
  part of the portable set. Only active memory files travel; keep a separate
  backup if archived history matters.
- **Worktrees are local.** Absolute worktree paths, uncommitted changes, and
  local branches do not transfer. `team_spawn` creates new worktrees. Unmerged
  commits travel only through your normal Git remote workflow.
- **Bindings are repaired, not the whole runtime.** Bootstrap fixes stale or
  foreign session bindings. It does not clean queues, snapshots, statuses, or
  obsolete worktree directories.
- **No Git history for team files.** `.oh-my-team/` is git-ignored by design, so
  there is no git-based rollback or conflict tooling. Keep your own backup.
- **Identity depends on `project.json`.** Losing it can generate a new
  `projectID`, which changes derived agent IDs and breaks continuity.
- **Bootstrap does not start work.** It creates sessions and injects context;
  roles stay idle until Chief prompts them.
- **Conflict markers are not rejected yet.** Resolve them manually; automatic
  refusal is planned.
