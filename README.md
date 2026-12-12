# oh-my-team

OpenCode team orchestration plugin: plan, spawn, manage, verify, and retain top-level sessions.

> Status: 0.1.5 (formal release). The plugin registers `chief`, project-level worker role
> agents, `team_*` tools, commands, project-local worktrees, event-driven state
> injection, and a plan → spawn → collect → merge → cleanup loop.

## Why a plugin

A skill can describe a workflow, but an OpenCode plugin can own it:

- register a `chief` primary agent automatically
- create project-level role agents on demand (`team-<hash>-backend`, `team-<hash>-frontend`, ...)
- add `team_*` tools
- subscribe to session events instead of relying on shell watchers
- inject team state into sessions through instruction entries
- create project-local worktrees under `.oh-my-team/worktrees/`
- install and update with OpenCode's plugin manager

## Install

From a release checkout:

```sh
git clone --branch v0.1.5 https://github.com/cxy20219/oh-my-team.git
cd oh-my-team
pnpm install
pnpm build
pnpm install:opencode
```

The installer prints the global `plugins` entry; add it to
`~/.config/opencode/opencode.jsonc` and reload with `opencode reload`.

npm publishing is not part of the default release workflow yet; add an
`NPM_TOKEN` and a publish step when you are ready.

The install script prints the global `plugins` entry; add it to
`~/.config/opencode/opencode.jsonc` and reload OpenCode. Then initialize a
project from its TUI:

```text
/team-init
```

This creates `.oh-my-team/`, writes the project-local Chief agent, and makes
Chief available in that project. Uninitialized projects do not get a Chief.

## Upgrading

Runtime prompts live in `.oh-my-team/agents/` and are synced by `.prompt-sync.json`.
On setup and after compaction the plugin updates a file only when it still
matches the recorded default hash; customized files are preserved and only
reported. After changing the bundled defaults, run `pnpm prompts:sync` and
`pnpm prompts:check`; do not delete customized prompt files to force an update.

## What it registers

### Command

`/team-init` — initialize the current project: create `.oh-my-team/`, register
the project-local Chief agent, create or reuse a local session for every
`project.json` role, and switch the current session to Chief. It runs without a
model turn. Projects that were not initialized do not get a Chief.

### Agent

`chief` — a primary team lead that plans, spawns, follows up, unblocks, and verifies. It is project-scoped and does not use subagents.

Worker role agents are registered at runtime from `project.json` roles and team
state; no `.opencode/agents` files are generated:

| role | default agent | title |
|---|---|---|
| `arch` | `team-<hash>-arch` | 架构设计 |
| `backend` | `team-<hash>-backend` | 后端开发 |
| `frontend` | `team-<hash>-frontend` | 前端开发 |
| `test` | `team-<hash>-test` | 功能测试 |
| `docs` | `team-<hash>-docs` | 文档维护 |
| `review` | `team-<hash>-review` | 代码审查 |

Worker agents use a fully custom system prompt assembled from
`.oh-my-team/agents/base.md`, `team-rules.md`, and `<role>/prompt.md`; they do
not inherit the build prompt. See [docs/agents.md](docs/agents.md).

### Tools

| Tool | Purpose |
|---|---|
| `team_plan` | Validate and save goal, acceptance, workstreams, agent mappings, boundaries, and duplicate roles |
| `team_spawn` | Create/reuse project-local worktrees and role agents, create/reuse top-level sessions, send prompts |
| `team_status` | Compact state/live lines by default; `detail: "full"` also returns and injects the full state table |
| `team_collect` | Read the latest assistant text and tool finishes per role |
| `team_report` | Build a final markdown report with live status, commits, diffstat, and blockers |
| `team_verify` | Run acceptance commands in role worktrees and mark review/blocked |
| `team_send` | Send a follow-up task to one role |
| `team_mark` | Update status/current/blocker |
| `team_publish` | Write `.oh-my-team/SESSION_STATE.md` |
| `team_merge` | Merge role branches in order with clean/commit/test checks |
| `team_cleanup` | Move sessions to the project root and remove worktrees; sessions are retained |
| `team_permission` | List or answer pending worker permission requests |
| `team_form` | List, answer, or cancel pending worker forms (when supported) |
| `team_agents` | List role templates, registered agents, and current assignments |
| `team_migrate` | Import legacy `.opencode-team.json` state without deleting it |
| `team_doctor` | Check project scope, state, worktrees, agents, and session project IDs |

## Long-running work

Workers should run commands expected to exceed about two minutes in the
background, write a log, and poll it with short calls instead of blocking the
model turn. Before expensive verification, check `team_status` /
`team_collect` for existing results and keep one owner for the full suite.

`team_status` and `team_collect` show the currently running tool and its age;
`team_doctor` warns when a tool has been running for more than five minutes. If
a worker's final message completes without a host `session.idle` / outcome
event, the plugin marks it `review` after a short debounce and wakes the Chief
once. Foreground `sleep` over ten seconds is rejected; end the turn and let
wake resume you instead.

Managed runtime prompts are recorded in
`.oh-my-team/agents/.prompt-sync.json`. On plugin load, unmodified defaults are
updated to the current prompt version; customized prompts are preserved. Active
sessions also receive a small versioned policy instruction, so the
wait/delegate/sleep rules apply on the next turn without recreating the session.
On compaction, the plugin refreshes the full agent prompt and removes the
delta; normal turns keep the delta for cache-friendly updates.

## Memory

Each project team agent has a project-local directory:

```text
.oh-my-team/agents/<role>/
├── prompt.md
├── memory.md
├── skills.json
└── skills/<skill-id>/SKILL.md
```

The team shares `.oh-my-team/memory/team.md` (8000 characters). Agent memory is
1000 characters; Chief memory is 3000 characters. `team-init` creates the Chief
directory and a baseline team memory entry.

Memory entries use the language the user used in the conversation. Maintenance
does not translate entries. Chief idle reviews write both Chief memory and
team-level facts into team memory.

Memory tools:

| Tool | Purpose |
|---|---|
| `memory_usage` | Usage, revisions, and maintenance queue |
| `memory_remember` | Append own or team memory |
| `memory_forget` | Remove an entry into the archive |
| `memory_recall` | Read current and archived entries |
| `memory_apply` | Apply structured maintenance ops |
| `memory_tidy` | Queue a tidy pass |
| `memory_undo` | Undo the latest tidy batch |
| `memory_skill_list` | List this agent's skills |
| `memory_skill_read` | Read this agent's skill |

Memory is injected as append-only instruction entries: a snapshot at session
start and deltas afterwards. Existing entries are never rewritten.

## Skills

The **技能 (Skills)** count in the OpenCode sidebar — for example `5` — counts
native OpenCode skills such as `opencode`, `report`, `browser`, `ego-browser`,
and `skill-curator`. It does not include oh-my-team skills.

oh-my-team skills are project-local and role-scoped:

```text
.oh-my-team/agents/<role>/skills.json
.oh-my-team/agents/<role>/skills/<skill-id>/SKILL.md
```

Only the current role's skills are injected, as an `<oh-my-team-skills>`
instruction block. Agents use the `memory.skill_list` and `memory.skill_read`
tools to discover and load a skill body; `memory.skill_read` accepts an optional
`path` for `references/`, `scripts/`, or `assets/` files. Each skill uses
`SKILL.md` frontmatter plus the four sections (when to use, boundaries, workflow,
verification); resources are loaded on demand and must be linked from the body.

Validate the project-local skill tree with:

```sh
pnpm skills:validate
pnpm skills:validate --strict   # treat warnings as failures
```

They are intentionally not registered as native OpenCode skills: role
isolation keeps a worker from seeing (and spending tokens on) another role's
skills, and on-demand injection keeps the prompt small. Bridging them into the
native skill registry is a separate product decision.

## Secrets

### Native OpenCode Secrets (recommended)

OpenCode can store write-only environment secrets and inject them into shell
commands. Enable the experimental feature once:

```json
{ "experimental": { "env_secrets": true } }
```

Then use either the desktop app's **Settings › Secrets** (or `/secret NAME` in
the composer), or the built-in `request_secret` tool. Both show a masked input;
the model only receives the secret name and status, never the value. Stored
values are write-only: Settings lists names and scope and allows rotation or
deletion, but cannot reveal the value; rotate the secret to replace it.
Deletion is user-only: agents have no delete tool and obvious shell delete
commands are rejected. All
team agents can call `secret_list` to check stored names/scopes (never values)
before asking for a secret; existing secrets are reused automatically.
`request_secret` always uses machine-local `global` scope. This policy covers
the tool call: manual Settings entries and the host secret API can still create
project-scoped secrets, so global-only is a team convention, not a security
boundary. Secrets are injected into shell commands and scrubbed from tool
output.

Plugin-created forms are **not** rendered by the desktop app's native secret
input. On desktop, use `request_secret` or Settings › Secrets instead of a
custom form.

### Encrypted vault (legacy, opt-in)

The vault remains available for offline or headless use where OpenCode's
secret store is not an option. Vault tools are disabled by default; set
`OH_MY_TEAM_VAULT=1` to register them. They store secrets inside the project,
so they are not the default for team agents. Secrets are encrypted at rest and
never returned to the model:

```text
.oh-my-team/secrets/vault.json   # 0600, AES-256-GCM
```

Set a passphrase before use, or unlock once per process with `vault_unlock`:

```sh
export OH_MY_TEAM_SECRETS_PASSPHRASE='at least 8 characters'
# or
export OH_MY_TEAM_SECRETS_PASSPHRASE_FILE="$HOME/.config/opencode/oh-my-team-vault-pass"
```

Vault tools (optional):

| Tool | Purpose |
|---|---|
| `vault_unlock` | Ask for the passphrase in a form; kept in memory only |
| `vault_request` | Chief-only form to enter a secret; returns metadata only |
| `vault_list` | List names/purpose/timestamps; never values |
| `vault_shell` | Run a command with `OH_MY_TEAM_SECRET_<NAME>`; output values are redacted |

Secret deletion is user-only: remove entries in **Settings → Secrets**. The
plugin does not register a delete tool, and agents should not delete stored
values.

Never ask the user to paste a key into chat. Prefer `request_secret`; when the
legacy vault is explicitly enabled, use `vault_shell` placeholders. Never print,
log, or store secret values in memory/skills.

## Learning (P1 manual)

Learning reviews turn conversations into durable memory and isolated skill
candidates. Memory ops are applied to `memory.md` during the review commit with
an audit snapshot; skill candidates stay draft until the Chief promotes or
rejects them. Workers can submit skill candidates directly with
`learning_candidate`.

| Tool | Purpose |
|---|---|
| `learning_review` | Review own (or Chief team) conversations; applies memory ops and writes candidates + audit |
| `learning_candidate` | Create a draft skill candidate from a worker task; Chief notification is batched |
| `learning_candidates` | Chief review entry: list draft candidates; `includeBody` returns data with a boundary |
| `learning_apply` | Apply a draft memory candidate to its role/team memory (Chief only) |
| `learning_promote` / `learning_reject` | Promote or reject a skill candidate (Chief only) |
| `learning_feedback` | Record helpful/harmful skill outcome (Chief only) |
| `learning_audit` | Read audit batches |
| `learning_undo` | Undo a committed review or promote batch after hash verification |

Default: only Chief can call `learning_review`; workers are denied unless
`learningManualWorkers=true` (development/debug, own scope only, 3/day and 60s
cooldown). `learning_review` accepts only `scope`, `force`, and `dryRun`, uses a
per-device message cursor, and does not run from the context hook.

## Cross-device

OpenCode sessions live in each device's local database and are not synced.
oh-my-team keeps portable project intent separate from device-local runtime:

- Portable: `.oh-my-team/project.json`, `.oh-my-team/plan.json`,
  `.oh-my-team/memory/team.md`,
  `.oh-my-team/agents/<role>/{memory.md,skills.json,skills/}`, and
  `.oh-my-team/agents/<role>/learning/{schedule.json,candidates/,audit/}`.
- Device-local: `state.json`, `memory/meta/`, snapshots, queue, worktrees,
  `runtime/device.json`, and `agents/<role>/learning/{queue.json,inject/}`.

The whole `.oh-my-team/` directory stays git-ignored; copy portable files
manually or with external sync. On the first Chief chat on a new device, the
plugin recreates missing role sessions at the project root, repairs stale or
foreign bindings, and injects full memory snapshots. It does not prompt agents
or create worktrees; `team_spawn` does that. See
[docs/cross-device.md](docs/cross-device.md).

## Project state

```text
<project>/.oh-my-team/
├── plan.json
├── state.json
├── SESSION_STATE.md
└── worktrees/<role>
```

- Only the current project is managed.
- Worktrees are project-local and added to `.git/info/exclude`.
- `SESSION_STATE.md` is injected into team sessions as an instruction entry.
- Sessions are retained after worktrees are cleaned; they are not deleted by default.

## Compatibility

- OpenCode Desktop `2.5.1` (CLI and server share the same build)
- `@opencode/plugin` `2.5.1` (pinned exactly)

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm lint
pnpm audit:docs
pnpm validate:resources
pnpm verify:plugin
```

Learning usage and curation:

```sh
pnpm learning:report
pnpm curate --dry-run   # default applies; --dry-run previews
```

Runtime agent prompts (git-ignored `.oh-my-team/agents/`):

```sh
pnpm prompts:sync    # build, then write base/team-rules/chief and existing role prompts
pnpm prompts:check   # build, compare only; exit 1 on drift
```

Custom roles keep their `prompt.md`; a missing custom prompt is mapped to the
longest matching standard role prefix (`backend2` → `backend`) or skipped.

## Packages

- `@oh-my-team/core` — platform-neutral plan, state, role, and worktree primitives.
- `@oh-my-team/opencode` — OpenCode plugin adapter.

## Docs

- [Architecture](docs/architecture.md)
- [Agent roles](docs/agents.md)
- [Cross-device use](docs/cross-device.md)
- [Install in OpenCode](docs/install.md)
- [Final plan](docs/plans/final-plan-v2.md)
- [Cleanup inventory](docs/audits/p0-inventory.md)
- [Full index](docs/INDEX.md)

## License

Apache License 2.0. See [LICENSE](LICENSE).
