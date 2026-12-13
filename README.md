# oh-my-team

OpenCode team orchestration plugin: a project-scoped Chief plans, spawns, verifies, and merges top-level role sessions.

Status: **1.0.1**. OpenCode Desktop / `@opencode/plugin` **2.5.1**.

English | [中文](README.zh-CN.md)

## Features

- **Project-scoped Chief** — `/team-init` creates `.oh-my-team/`, registers a Chief agent, and binds role sessions. Uninitialized projects get no Chief.
- **Role agents** — `arch`, `backend`, `frontend`, `test`, `docs`, `review`, plus project roles; agents are generated at runtime as `team-<hash>-<role>`, with no `.opencode/agents` files.
- **Work-driven collaboration** — one tracked Work per concrete task, with goal, background, acceptance, boundaries and bound attachments; queue when a worker is busy.
- **Team tools** — plan, spawn, work delegation/ask/answer/accept/cancel, status, verify, merge, cleanup, doctor, permission/form handling.
- **Project-local worktrees** — `.oh-my-team/worktrees/<role>`; sessions are retained after cleanup.
- **Event-driven state** — state updates are appended as deltas; session compaction rebuilds one full baseline.
- **Automatic return** — a finished Work returns its result to the caller; blocked work asks back. Duplicate host events do not close a newly started Work.
- **Memory and skills** — team/agent memory with snapshot + delta injection, topic recall, role-scoped skill packages, learning candidates with audit/undo.
- **Secret-safe workflow** — native OpenCode Secrets, write-only values, user-only deletion; the legacy vault is opt-in.
- **Cache-friendly prompts** — normal turns append changes; full prompts and snapshots are rebuilt at compaction.
- **Bound attachments** — a Work owns its attachments; only the current user message is considered, and `attachments` / `attachmentNames` bind files per task. The worker never sees a previous round’s files.

## Install

From a release checkout:

```sh
git clone --branch v1.0.1 https://github.com/cxy20219/oh-my-team.git
cd oh-my-team
pnpm install
pnpm build
pnpm install:opencode
```

Add the printed entry to `~/.config/opencode/opencode.jsonc`:

```jsonc
{ "plugins": ["file:///Users/<you>/.config/opencode/oh-my-team-plugin"] }
```

Then reload:

```sh
opencode reload
```

npm publishing is not part of the default release workflow; use the GitHub release checkout above.

## Usage

1. In the project root, run `/team-init`. This creates `.oh-my-team/` and switches the current session to Chief. It does not spend a model turn.
2. Tell the Chief the goal, acceptance criteria, and any non-goals. The Chief calls `team_plan` to validate and save the plan.
3. The Chief calls `team_spawn` to create role agents, worktrees, and top-level sessions. It does not send a task.
4. For each concrete task, the Chief calls `work_delegate` with `goal`, `background`, `acceptance`, optional `boundaries`, and the task’s own `attachments` / `attachmentNames`. Use `when: "queue"` if the worker is busy.
5. Track with `team_status` / `work_status`; answer a blocked Work with `work_answer`, accept a reviewed Work with `work_accept`, then run `team_verify`, `team_merge`, and `team_cleanup` as needed.

Only the current project is managed. Workers are top-level sessions; do not create nested team sessions. Pushing to a remote is never implicit.

## Tools

### Work

| Tool | Purpose |
|---|---|
| `work_delegate` | Create one Work for a role with goal, background, acceptance, boundaries, and its own attachments |
| `work_ask` | Worker asks the caller a blocking question; the Work waits |
| `work_answer` | Caller answers a waiting Work and resumes it |
| `work_accept` | Caller/Chief accepts a reviewed Work and closes it |
| `work_cancel` | Caller/Chief cancels a Work |
| `work_note` | One-way note on a Work; never wakes anyone |
| `work_status` | Work board, or one Work’s full state/result |

Work lifecycle notes:

- Terminal Works are archived to `.oh-my-team/works-archive.jsonl`; `work_status` falls back to the archive and marks the result `archived (read-only)`.
- Completion/failure notices use a cross-instance file queue (`.oh-my-team/work-notices.json`) aggregated for 2.5s per caller (`OH_MY_TEAM_WORK_NOTICE_MS`, 0–30000; `0` sends immediately); `work_ask` / `work_answer` stay immediate.
- Non-Chief contexts do not expose management tools (`work_delegate` / `work_accept` / `work_cancel` / `work_answer`, `team_plan` / `team_spawn` / `team_verify` / `team_merge` / `team_cleanup`).
- When the optional `sharp` package is installed, large image attachments are downscaled before materialization.
- `team_verify` only accepts Works in `running`, `waiting_input`, or `review`; it writes a note and does not change Work status.

### Team

| Tool | Purpose |
|---|---|
| `team_plan` | Validate and save goal, acceptance, workstreams, agent mappings, boundaries |
| `team_spawn` | Create/reuse worktrees, agents, and sessions; no task text |
| `team_status` | Session/live lines plus the Work board |
| `team_verify` | Run acceptance commands in role worktrees; optional `workId` binds one Work (writes a note, does not change Work status). Work content is untrusted data |
| `team_merge` | Merge role branches with clean/commit/test checks |
| `team_cleanup` | Move sessions to root and remove worktrees; sessions stay |
| `team_agents` | List role templates and current assignments |
| `team_doctor` | Check scope, state, worktrees, agents, sessions |
| `team_permission` / `team_form` | Answer worker permission requests and forms |

## Long-running work and return

- Run commands expected to exceed about two minutes in the background, write a log, and poll it with short calls.
- Before expensive verification, check `team_status` / `work_status` for existing results; keep one owner for the full suite.
- Foreground `sleep` over ten seconds is rejected. End the turn and let the Work result return.
- A finished Work returns to its caller automatically; a blocked worker calls `work_ask` and waits for `work_answer`.

## Memory and skills

Each role has project-local state:

```text
.oh-my-team/agents/<role>/
├── prompt.md
├── memory.md
├── skills.json
└── skills/<skill-id>/SKILL.md
```

Limits: team memory 8000 characters, agent memory 1000, Chief memory 3000.
Memory is injected as a snapshot at session start and append-only deltas afterwards; compaction rebuilds one snapshot. Topic recall is injected per user message and cleared at compaction.

Memory tools: `memory.usage`, `memory.remember`, `memory.forget`, `memory.recall`, `memory.apply`, `memory.tidy`, `memory.undo`, `memory.skill_list`, `memory.skill_read`.

Skills are role-scoped, not native OpenCode skills. Only the current role's catalog is injected; bodies and resources load on demand. A skill uses `SKILL.md` frontmatter plus when-to-use, boundaries, workflow, and verification sections. Validate with:

```sh
pnpm skills:validate --strict
```

## Secrets

Native OpenCode Secrets are the default. Enable `experimental.env_secrets`, then use **Settings › Secrets**, `/secret NAME`, or the `request_secret` tool. Values are write-only; the model sees names and status only. Team agents call `secret_list` before asking; `request_secret` always uses machine-local `global` scope. Deletion is user-only.

The legacy vault is opt-in (`OH_MY_TEAM_VAULT=1`) for offline use; it stores encrypted secrets inside the project and is not the default. See [docs/install.md](docs/install.md) for setup details.

## Learning and cross-device

Workers can submit skill drafts with `learning.candidate`; the Chief reviews with `learning.candidates` and uses `learning.promote` / `learning.reject` (skill updates are audited and undoable). Memory candidates are applied with `learning.apply_memory`. Reviews and promotions are recorded in audit batches.

Skill lifecycle: similarity is advisory (normalized title equal or field-max Jaccard ≥0.55). Promote lists similar active skills instead of hard-blocking; if they are the same skill use `learning_merge_skills`, otherwise retry with `confirmSimilar:"<suggested-id>"`. `learning_merge_skills` copies the source SKILL.md body into the target's `references/merged-<source>.md`, migrates all `references/`, `scripts/`, and `assets/` files with a `merged-<source>-` prefix (scripts keep executable bits), appends a “Merged from” section listing every migrated path, archives the source under `archive/skills/`, removes it from `skills.json`, and logs the file list in `curator.jsonl`. The weekly curator auto-archives stale/failing/harmful skills; duplicate skills (≥0.7) only produce `suggest-merge` advice for the Chief, without moving files. Archived skills remain recoverable on disk.

Portable project intent (plan, team memory, role memory/skills/learning) is separate from device-local runtime (state, snapshots, queue, worktrees). Sessions are device-local; on a new device the plugin recreates missing role sessions at the project root. See [docs/cross-device.md](docs/cross-device.md).

## Project state

```text
<project>/.oh-my-team/
├── plan.json
├── state.json
├── SESSION_STATE.md
└── worktrees/<role>
```

`.oh-my-team/` is git-ignored; worktrees are added to `.git/info/exclude`. `SESSION_STATE.md` is always the full table; session instructions receive compact views or deltas.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm lint
pnpm audit:docs
pnpm validate:resources
pnpm verify:plugin
pnpm prompts:check
pnpm skills:validate --strict
```

Runtime prompts are generated in `.oh-my-team/agents/` and tracked by `.prompt-sync.json`. Use `pnpm prompts:sync` after changing defaults; `pnpm prompts:check` verifies drift. Custom prompts are preserved.

Packages: `@oh-my-team/core` (plan/state/role/worktree primitives) and `@oh-my-team/opencode` (plugin adapter).

## Docs

- [Architecture](docs/architecture.md)
- [Agent roles](docs/agents.md)
- [Install in OpenCode](docs/install.md)
- [Cross-device use](docs/cross-device.md)
- [Final plan](docs/plans/final-plan-v2.md)
- [Work collaboration v1](docs/plans/work-collaboration-v1.md)
- [Cleanup inventory](docs/audits/p0-inventory.md)
- [Full index](docs/INDEX.md)

## License

Apache License 2.0. See [LICENSE](LICENSE).
