# Changelog

## 1.0.7

- Change: `merge_skills` merges the whole skill, not just SKILL.md. It moves
  `references/`, `scripts/`, and `assets/` files into the target skill as
  `merged-<from>-<name>` (collision suffixes, script mode preserved), lists each
  migrated path in the target SKILL.md, archives the source, writes
  `skills.json` last, and rolls back on failure.
- Change: lexical similarity is advisory only. Promote lists similar skills and
  waits for the model's decision: call `merge_skills`, or retry with
  `confirmSimilar: "<id>"` after judging them different. Curator records
  `suggest-merge` for duplicates instead of archiving them automatically.

## 1.0.6

- Fix: skill similarity is scored per field (title, description, combined, and
  keywords when both sides have them) and takes the maximum, so extra keywords
  no longer dilute a near-duplicate below the threshold. The promote threshold
  is 0.55; curator still archives at 0.7.
- Fix: the learning tools no longer collide with team/memory tool ids:
  `merge` → `merge_skills`, `apply` → `apply_memory`. Duplicate `promote` /
  `reject` registrations were removed, and a regression test asserts every
  registered tool id is unique.

## 1.0.5

Memory and skill lifecycle follow-up.

- Change: memory overflow no longer deletes entries first. Resident entries are
  deduplicated, then the oldest unpinned ones move into `earlier`/`earlier-N`
  topics (40 topics, 16K each, 48K total); only when topics are full are they
  archived to `retired.jsonl`. Pinned entries never move.
- Fix: a memory apply that can make room now succeeds instead of being skipped
  as "memory exceeds its limit". A pinned-only overflow enqueues a tidy and
  reports the reason.
- Add: `learning.merge({ role, from, into })` moves the source skill body into
  `into/references/merged-<from>.md`, links it from the target skill, archives
  the source under `archive/skills/`, and updates `skills.json` last (with
  rollback on failure).
- Add: promote refuses a new skill that is too similar to an active one
  (normalized title equality or token Jaccard ≥ 0.6), pointing at
  `learning.merge`.
- Add: curator archives near-duplicate skills (Jaccard ≥ 0.7 or equal
  normalized title) as `duplicate-of:<id>`.
- Fix: promote requires the skill body sections 何时使用 / 边界 / 执行流程 /
  验证 (English aliases accepted), so new skills pass `skills:validate
  --strict`.

## 1.0.4

- Fix: Work completion/failure notices are batched through a project-local file
  queue (`.oh-my-team/work-notices.json`) under the works lock, so multiple
  plugin instances drain once and send one merged message. The window stays
  `OH_MY_TEAM_WORK_NOTICE_MS` (default 2500 ms, 0 = immediate). Ask/answer
  notices remain immediate. Leftover notices are flushed on the next setup.

## 1.0.3

Follow-up hardening from the v1.0.2 optimization list.

- Add: corrupt `works.json` is quarantined to `works.json.corrupt-<stamp>` and
  replaced by an empty state; invalid Work entries are dropped with a warning.
- Add: terminal Works beyond `OH_MY_TEAM_ARCHIVE_KEEP` (default 200) are moved
  to `works-archive.jsonl`; their attachment directories are removed.
  `work_status` can still read archived Works (marked read-only).
- Add: completion/failure notices are batched per caller within
  `OH_MY_TEAM_WORK_NOTICE_MS` (default 2500 ms, 0 = immediate); ask/answer stay
  immediate.
- Fix: concurrent finish/fail handling for one session reuses the in-flight
  call; the latest assistant text comes from the session snapshot first.
- Fix: notifications, queue pumps and delegation validate the target session's
  project, directory and top-level status; invalid targets are rejected or
  skipped instead of steered into.
- Fix: non-Chief requests no longer see manager tools (`work_delegate`,
  `work_accept`, `work_cancel`, `work_answer`, `team_plan`, `team_spawn`,
  `team_verify`, `team_merge`, `team_cleanup`).
- Fix: `team_verify({ workId })` only applies to running/waiting/review Works.
- Change: `.env.example`/`.env.sample`/`.env.template` are allowed as
  attachments; `.env*`, `*.pem`, `*.key`, `secrets.*`, `.secrets*`, `id_rsa`
  and `id_ed25519` are refused.
- Add: optional image downscaling through a dynamically loaded `sharp`
  (skipped when unavailable); `OH_MY_TEAM_IMAGE_MAX_EDGE` (default 1568, 0
  disables).
- Fix: recursive directory removals retry on transient `ENOTEMPTY`-class
  errors.

## 1.0.2

Security and stability hardening from the v1.0.1 multi-angle review.

- Fix: the works lock is now ownership-tokened. Release deletes only the
  holder's lock, and stale locks are taken over atomically via rename, so two
  plugin instances can no longer double-write `works.json`.
- Fix: each role runs at most one running/waiting Work. Concurrent delegate or
  queue claim can no longer start two Works on the same worker.
- Fix: attachment guards run before reading. File size is stat-ed first, data
  URIs are size-estimated before decode, more than 8 sources are rejected before
  any directory is written, and `.env`/`.env.*` sources are refused.
- Fix: `work_status` reads no longer take the exclusive works lock; atomic
  rename keeps reads consistent.
- Fix: Work-derived text (result, question, answer, notes, board goals) is
  escaped and wrapped in `<oh-my-team-work trust="data">` before it reaches a
  model context.
- Fix: `work_ask` checks its transition result, so a stale question is neither
  written nor announced. `work_accept`/`work_cancel` pump a queued Work once
  the worker is idle.
- Fix: Work directory cleanup verifies project containment and symlinks before
  recursive removal.
- Add: `team_verify({ workId })` verifies the Work's assignee and appends the
  result as a note without changing Work status.
- Fix: one Work detail renderer with bounded notes/result. The Work envelope
  clips its trailing goal anchor and caps total size.
- Fix: the Work board lists only queued/running/waiting/review as active and
  keeps terminal rows bounded.
- Remove: unused `parentId`/`followUpTo`/`deliverTo` fields and dead helpers;
  add limits for question, answer, note, and requestId.

## 1.0.1

- Fix: cancelling a Work no longer injects a "cancelled" message into the
  worker's next turn; the next Work cannot be mistaken for the cancelled one.
- Fix: queued Work starts only when the worker session is actually idle; the
  next `session.idle` retries the pump instead of steering into a busy turn.
- Work transitions still use the cross-instance file lock added in 1.0.0.

## 1.0.0

Breaking: work-driven collaboration replaces the session-dispatch API.

- Add project-local Works (`works.json` + `works/<id>/attachments/`) with goal,
  background, acceptance, boundaries, bound attachments, status, result, queue,
  and request-id deduplication.
- Add `work_delegate`, `work_ask`, `work_answer`, `work_accept`,
  `work_cancel`, `work_note`, `work_status`; `work_delegate` is Chief-only.
- Remove `team_send`, `team_collect`, `team_mark`, `team_publish`,
  `team_report`, and `team_migrate`.
- `team_spawn` now only creates role agents, worktrees and sessions; it no
  longer sends a task. `team_status` includes a Work board.
- Work results return to the caller automatically; blocked workers `work_ask`;
  duplicate host events cannot close a newly started Work.
- Attachments are explicit per Work: only the current user message is
  considered, materialized with sha256 into the Work directory, with size and
  path checks.
- Remove the old wake notifier, `notifiedAt` / `notifiedStatus` /
  `lastActivityAt`, and the session-status wake heuristics.
- Work accept records helpful skill outcomes; failed Work records harmful.

## 0.1.17

- Attachment dispatch is task-bound: auto-forward uses only the latest user
  message; older files require explicit `files` or `attachmentNames`.
  `team_send` / `team_spawn` accept per-task `attachmentNames`; spawn warns when
  several unbound sessions would receive the same files. Tool results list the
  forwarded files and warn when an attachment task text is too short.
- Chief prompt: work-order discipline (goal, background/conclusion, current
  attachments, acceptance, boundaries), split multi-task messages, and never
  reuse a previous round's attachments. Worker prompt: handle only the current
  task and attachments; report missing or mismatched files instead of guessing.

## 0.1.16

- Attachment forwarding no longer copies the user's original request or the
  Chief's previous assistant text. The worker gets a compact file header only;
  `team_send` / `team_spawn` descriptions and the Chief prompt require a short
  background, confirmed conclusion, and task in the task text.

## 0.1.15

- Attachment forwarding now carries a short context header: the original user
  request, the Chief's last analysis/decision, and the forwarded file list.
  Applies to `team_send` / `team_spawn` only when files are sent; context is
  bounded and credential-looking text is omitted.

## 0.1.14

- Bound append-only state history: after 20 state deltas or 8000 characters,
  fold the deltas into the full state baseline. Long sessions no longer
  accumulate unchecked state context between host compactions.

## 0.1.13

- Learning: a manual review no longer consumes the once-per-day daily review
  slot; audits record the manual or daily trigger accurately, so an early
  manual review cannot block the day's automatic own-memory review.
- Chief prompt: write own memory for lasting user preferences and management
  decisions, and team memory for cross-role facts.

## 0.1.12

- Do not log a `memory pending rejected` warning when there is no pending
  memory write; the warning fired on every context hook.
- Use a UUID temporary filename in prompt sync so concurrent setup syncs cannot
  race on the same temp file.

## 0.1.11

- Completion fallback ignores a stale previous-run outcome while the host
  reports the session busy, so a continued worker is not marked review early.
- Skill promotion avoids a duplicate top-level heading when the candidate body
  already starts with one.

## 0.1.10

- Learning: promoting an `update` skill candidate now replaces the active
  skill body and index entry instead of failing with "already active"; the
  change is audited and undoable.
- Prompt cache: state deltas use a key after the recall entry, so appending a
  delta no longer shifts recall out of the cached prefix; cleanup still removes
  the older delta prefix.
- Prompt sync skips rewriting an unchanged manifest.

## 0.1.9

- Prompt context: normal turns append state and skills deltas instead of
  rewriting full blocks; `session.compaction.ended` rebuilds full team, agent,
  skills and state snapshots, drops every delta and recall, and does so even
  when the host still reports the session busy.
- Wake: a worker that resumes after its review notification reopens the wake
  episode, so the next real completion notifies the Chief again; duplicate
  idle/succeeded events for one completion still collapse.

## 0.1.8

- Fix `skills:validate` for a fresh checkout: a missing `.oh-my-team` root means
  there is nothing to validate and no longer fails. A root that exists without
  `agents/` still fails. The v0.1.7 release workflow failed on this gate, so
  neither v0.1.6 nor v0.1.7 has a published release.

## 0.1.7

- Fix `prompts:check` in a fresh checkout: runtime prompts absent from the
  repository are expected and no longer fail the check. The v0.1.6 release
  workflow failed on this gate, so v0.1.6 has no published release.

## 0.1.6

- Fix: subscribe to the compaction, tool, step and text events the handler
  already used, so compaction prompt refresh, live tool status and completion
  fallback actually run.
- Fix: remove a stale policy delta once the agent prompt contains the section,
  and publish the delta after agent registration.
- Fix: migrate runtime prompts only when they match the recorded default hash,
  write them atomically, and reject symlinked prompt/worktree targets.
- Fix: do not treat an old final answer followed by a new user message as
  completion; update recovered sessions by session id.
- Fix: block `sudo`/shell/interpreter sleeps and `--request=DELETE` variants.
- Test: flush log writes before removing test projects; run serial tests with
  valid vitest flags in CI/release and add `prompts:check` plus
  `skills:validate --strict` gates.
- Remove unused exports and parameters.

## 0.1.5

- Apply compaction prompt refresh and policy deltas by role for every agent,
  including the Chief; a non-manager chief session uses the chief policy.

## 0.1.4

- On session compaction, refresh the full agent system prompt from the current
  runtime prompt and remove the append-only policy delta; normal turns keep the
  cache-friendly delta. Skip the delta when the agent prompt already contains
  the policy.

## 0.1.3

- Update active sessions with a small append-only policy instruction for
  wait/delegate/sleep rules; no new session is required. Unchanged versions
  skip the write to preserve the prompt-cache prefix.

## 0.1.2

- Show the running tool and its age in `team_status` / `team_collect`; warn in
  `team_doctor` when a tool runs for more than five minutes.
- Auto-mark a worker `review` when its final message completes without a host
  `session.idle` / outcome event.
- Recover sessions whose worktree directory disappeared: move them back to the
  project root and leave a placeholder for old event locations.
- Sync managed runtime prompts through `.prompt-sync.json`; unmodified defaults
  update, customized prompts are preserved.
- Chief prompt: end the turn for wake instead of sleeping; delegate
  implementation/debug/test work to role agents.
- Block foreground `sleep` over ten seconds for team shell calls.
- Run tests serially in CI/release to avoid timing flakes.

## 0.1.1

- Secret deletion is user-only: remove `vault_remove`, and reject obvious shell
  delete commands against the secret API.
- Add `secret_list` so agents check existing secret names before prompting.
- Show the running tool and its age in `team_status` / `team_collect`; warn in
  `team_doctor` when a tool runs for more than five minutes.
- Auto-mark a worker `review` when its final message completes without a host
  `session.idle` / outcome event, then notify the Chief once.
- General long-task and verification prompt rules: background long commands,
  reuse existing results, and keep one owner for expensive checks.
- Release workflow creates a GitHub Release; npm publishing is optional until an
  npm token is configured.
- CI retries flaky tests once.

## 0.1.0

First public release.

### Team orchestration

- `chief` primary agent and project-level role agents (arch, backend, frontend, test, docs, review).
- `/team-init` creates project state and binds role sessions.
- Tools: plan, spawn, status, collect, report, verify, send, mark, publish, merge, cleanup, permission, form, agents, migrate, doctor.
- Project-local worktrees under `.oh-my-team/worktrees/`; event-driven state updates with serialized writes; attachment forwarding; legacy import.

### Memory and skills

- Own/team/Chief memory with snapshots and deltas; soft archive instead of hard delete.
- Topic-tagged team memory, BM25 recall with Chinese 2-gram and English stemming; automatic recall on new user messages.
- Project-local role skills, skill packages with references/scripts, learning candidate review/promote/reject, audit and undo.
- Daily review, prompt sync/check, memory compaction, usage and curator tooling.

### Secrets

- Native OpenCode Secrets (`experimental.env_secrets`) are the default: masked write-only input, machine-local global scope, available to every team agent.
- Shell commands receive secrets automatically; tool output is scrubbed.
- Legacy project vault is opt-in only (`OH_MY_TEAM_VAULT=1`).

### Security and stability

- v3 security fixes for pending memory, symlink/link boundaries, learning apply scope, candidate/audit output boundaries, secret patterns, and promote lock/hash.
- Chief-only team memory maintenance; workers can read and contribute team facts.
- Project-scope checks for sessions, worktrees, forms, and permissions.

### Performance

- Stable state instructions and memory snapshot keys; no timestamp churn.
- Bounded tool output, git caching for collect/report, usage rotation, 15s wake, and git concurrency limits.
- Removed `team_wait`; worker completion uses wake events.

### Compatibility

- OpenCode 2.5.1 / `@opencode/plugin` 2.5.1; Node.js >= 22.
