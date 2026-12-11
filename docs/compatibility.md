# OpenCode compatibility notes

Tested on 2026-12-10 with OpenCode `2.3.2` and `@opencode/plugin 2.5.1`.
The plugin dependency is pinned to exactly `2.5.1`; upgrade it together with a
full probe run.

These notes record the assumptions verified before building the role-agent
system. They are intentionally concrete; re-run the probes when upgrading
OpenCode.

> Historical note: the current design does not use `.opencode/agents` files and
> does not inherit the build prompt. Worker agents use a full custom system
> prompt under `.oh-my-team/agents/`. The probes below explain why the earlier
> file-based approach worked, not the current layout.

## Probe setup

A temporary git repository loaded a local probe plugin from
`.opencode/plugins/probe/index.js`, registered a `team-probe` agent, and ran:

```sh
opencode run --standalone --auto \
  --agent team-probe \
  --model opencode-go/deepseek-v4.1-flash \
  "Reply with exactly PROBE_OK"
```

A second temporary project loaded a probe that queried the agent registry from
the same shared server.

## Results

| # | Question | Result | Consequence |
|---|---|---|---|
| 1 | Is `ctx.agent.transform` location-scoped? | **No.** Project A registered `team-probe`; project B saw it on the shared server. | Agent IDs must be project-scoped. We use `team-<project-hash>-<role>`. |
| 2 | Are `.opencode/agents/*.md` files location-scoped? | **Yes.** Project B's `team-file` was not visible from project A. | Project-level agent files are the persistence layer. |
| 3 | Does an agent with no `system` inherit the default build prompt? | **Yes.** The `context` hook saw an 11,442-character default system prompt containing `You are an AI agent running in OpenCode`. | Worker agents leave `system` empty and inherit build behavior. |
| 4 | Does `agent.instructions` set through `ctx.agent.transform` apply? | **No.** `agent.instructions` came back false, and the injected text was absent from the request system. | Do not rely on `agent.instructions`; inject role text with a `context` hook. |
| 5 | Does `ctx.session.hook("context")` append role text? | **Yes.** After registering the role hook, the request had 5 system parts and 13,695 characters, containing `后端开发` and `不创建子会话`. | Role instructions are applied per model request without replacing the build prompt. |
| 6 | Does `experimental.idle` fire with background work? | **Yes.** It fired once with `background: []` after a short run. | Use it to distinguish "really idle" from "idle between steps". |
| 7 | Do `permission.hook("evaluate")` and `context` hooks work in Promise plugins? | **Yes.** Both registered and fired. | Permission policy and role/state injection can be hook-based. |
| 8 | Can a `hidden: true` agent run a top-level session? | **Yes.** `opencode run --agent team-probe` worked. | Role agents can stay out of the agent picker. |
| 9 | What do `agent.get/list` return? | **`{ location, data }` wrappers.** `session.get/create` return the session object directly. | Use `.data` for agents; do not assume a bare array. |
| 10 | Does a newly written agent file appear immediately? | **Not through `ctx.agent.reload()` in the same setup.** A later client run picked it up. | Register a transform immediately, and keep the file for persistence. |
| 11 | Are instructions-entry keys constrained? | **Yes.** The pattern is `^[a-z0-9][a-z0-9._-]*$`; a slash is rejected. | `STATE_KEY` was changed from `oh-my-team/state` to `oh-my-team.state`. |
| 12 | Does a project-local worktree session run? | **Yes.** `.oh-my-team/worktrees/backend` was created, the session received `WORKER_OK`, and it reused the same session on a second spawn. | Project-local worktrees are usable; the shared server keeps workers alive. |

| 13 | Do file attachments preserve their source in session context? | **Yes.** `session.prompt({ files })` stores `data`, `mime`, `source`, and `name`; `session.context` returns them. | Auto-forward reads the latest user message with files. |
| 14 | Are `/var` and `/private/var` file URIs interchangeable? | **Not as strings.** macOS temp paths may appear with either prefix. | Compare `realpath` for the project root and attachment path. |
| 15 | Can state and markdown writes race? | **Yes.** Fixed temp names caused an `ENOENT` during spawn. | Use a unique temp name per atomic write. |
| 16 | What is `ctx.location.project.canonical` inside a linked worktree? | **The main project root.** `location.directory` is the worktree, but `project.canonical` is the canonical checkout. | `projectRoot(ctx)` and `readTeamState` work from a worktree plugin instance. No separate family resolver is needed for state. |

## Design decisions

1. **Hybrid agent registration**
   - Write `.opencode/agents/team-<project-hash>-<role>.md` for project-level persistence.
   - Register the same ID with `ctx.agent.transform` for immediate availability.
   - The file normally has frontmatter only; its body stays empty so the default
     build prompt is not replaced. A custom `build.system` is copied into the body.

2. **Role instructions use a context hook**
   - `registerRoleHook(ctx)` maps agent ID to role instructions and appends a
     system part on every request.
   - `agent.instructions` is not used.

3. **Build as template**
   - Copy `build.permissions`, `build.request`, `build.model` and `build.steps`.
   - Copy `build.system` only when it is non-empty (a user-customized build);
     otherwise leave `system` empty to inherit the default prompt.

4. **Project-scoped IDs**
   - Because transforms are server-wide, the ID includes a short hash of the
     canonical project root.
   - Files are still location-scoped and act as the durable definition.

5. **Immediate + durable**
   - Transform = immediate.
   - File = durable, visible in `.opencode/agents/`, excluded from git by
     default through `.git/info/exclude`.

## Remaining risks

- Worktree plugin instances resolve `project.canonical` to the main checkout,
  so state and role registration work. A worktree-only server still needs the
  main checkout to exist for canonical resolution.
- `experimental.idle`, `instructions.entry`, and `worktree.transform` are
  experimental APIs. Pin the OpenCode version in the README.
- A user-defined agent with the same ID is detected by the `[oh-my-team]`
  description prefix and left unchanged.
- `ctx.agent.transform` remains global for the lifetime of the server. Keep the
  project hash in the ID and hide role agents from normal listings.
