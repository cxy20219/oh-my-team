# oh-my-team

OpenCode team orchestration plugin: a project-scoped Chief plans, spawns, verifies, and merges top-level role sessions.

Status: **0.1.12**. OpenCode Desktop / `@opencode/plugin` **2.5.1**.

English | [中文](README.zh-CN.md)

## Features

- **Project-scoped Chief** — `/team-init` creates `.oh-my-team/`, registers a Chief agent, and binds role sessions. Uninitialized projects get no Chief.
- **Role agents** — `arch`, `backend`, `frontend`, `test`, `docs`, `review`, plus project roles; agents are generated at runtime as `team-<hash>-<role>`, with no `.opencode/agents` files.
- **Team tools** — plan, spawn, send, status, collect, report, verify, mark, publish, merge, cleanup, doctor, permission/form handling.
- **Project-local worktrees** — `.oh-my-team/worktrees/<role>`; sessions are retained after cleanup.
- **Event-driven state** — state updates are appended as deltas; session compaction rebuilds one full baseline.
- **Wake on completion** — the Chief is woken when a worker finishes or blocks. A worker that resumes after a review reopens the episode; duplicate idle/succeeded events for the same completion collapse.
- **Memory and skills** — team/agent memory with snapshot + delta injection, topic recall, role-scoped skill packages, learning candidates with audit/undo.
- **Secret-safe workflow** — native OpenCode Secrets, write-only values, user-only deletion; the legacy vault is opt-in.
- **Cache-friendly prompts** — normal turns append changes; full prompts and snapshots are rebuilt at compaction.
- **Attachment forwarding** — files sent to a worker carry a short attachment header; auto-forward uses only the latest user message, and per-task `attachmentNames` bind files when one message has several tasks. The Chief writes the background, conclusion, and task in the text.

## Install

From a release checkout:

```sh
git clone --branch v0.1.12 https://github.com/cxy20219/oh-my-team.git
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
3. The Chief calls `team_spawn` to create role agents, worktrees, and top-level sessions. Workers implement in parallel.
4. Use `team_send` for follow-ups, `team_status` / `team_collect` for progress, and `team_verify` to run acceptance commands.
5. Finish with `team_merge` (merge role branches in order), `team_publish` (write `SESSION_STATE.md`), and `team_cleanup` (return sessions to the project root, remove worktrees).

Only the current project is managed. Workers are top-level sessions; do not create nested team sessions. Pushing to a remote is never implicit.

## Tools

| Tool | Purpose |
|---|---|
| `team_plan` | Validate and save goal, acceptance, workstreams, agent mappings, boundaries |
| `team_spawn` | Create/reuse worktrees, agents, and sessions; send prompts |
| `team_send` | Send a follow-up to one role |
| `team_status` | Compact status/live lines; `detail: "full"` returns the full table |
| `team_collect` | Latest assistant text and tool finishes per role |
| `team_report` | Final markdown report with commits, diffstat, blockers |
| `team_verify` | Run acceptance commands in role worktrees; mark review/blocked |
| `team_mark` | Update status, current task, blocker |
| `team_publish` | Write `.oh-my-team/SESSION_STATE.md` |
| `team_merge` | Merge role branches with clean/commit/test checks |
| `team_cleanup` | Move sessions to root and remove worktrees; sessions stay |
| `team_agents` | List role templates and current assignments |
| `team_migrate` | Import legacy `.opencode-team.json` state |
| `team_doctor` | Check scope, state, worktrees, agents, sessions |
| `team_permission` / `team_form` | Answer worker permission requests and forms |

## Long-running work and wake

- Run commands expected to exceed about two minutes in the background, write a log, and poll it with short calls.
- Before expensive verification, check `team_status` / `team_collect` for existing results; keep one owner for the full suite.
- Foreground `sleep` over ten seconds is rejected. End the turn and let wake resume you.
- A worker that pauses as `review` and then continues is reopened on its next activity event, so the final completion notifies the Chief again.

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

Workers can submit skill drafts with `learning.candidate`; the Chief reviews with `learning.candidates` and uses `learning.promote` / `learning.reject` (skill updates are audited and undoable). Memory candidates are applied with `learning.apply`. Reviews and promotions are recorded in audit batches.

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
