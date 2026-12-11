# Learning apply / notification retry / stale candidates verification (2026-12-11)

- Branch: `team/verify-apply-retry`
- Base: `21466aa` (includes `0d487b7`, `cc7b7bd`, `5763feb`, `d5ddfdc`)
- Environment: macOS, Node `v26.0.0`, pnpm `11.5.0`
- Read-only verification: no product code, test, runtime prompt or `.oh-my-team` file was modified.

## Commands

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | exit 0, 3 workspace projects |
| `pnpm typecheck` | exit 0, no output |
| `pnpm test` run 1 | **86 files / 376 tests passed**, 0 failed |
| `pnpm test` run 2 | **86 files / 376 tests passed**, 0 failed |
| `pnpm lint` | `lint: ok (4 rules, 2 files)` |
| `node scripts/validate-skills.mjs --root .oh-my-team --strict` (project root) | `skills: 7, errors: 0, warnings: 0` / `validate-skills: ok` |
| `pnpm prompts:check` (project root) | `prompts: check ok (7 file(s), 2 preserved, 0 skipped)` |
| Temp POC `zz-temp-verify-apply-retry.test.ts` (not committed) | **7 tests passed**, 3 consecutive runs identical; file removed after verification |

## PASS/FAIL summary

| # | Item | Result |
|---|---|---|
| 1 | typecheck / test (2 runs) / lint / validate-skills / prompts:check | **PASS** |
| 2 | `learning.apply`: Chief apply, promoted/appliedAt, worker reject, unknown/overflow rollback, team scope | **PASS** |
| 3 | Notification automatic retry, retry cap, dispose cleanup, sent dedupe | **PASS** |
| 4 | Stale memory candidates cleanup / applied state visible | **PASS** |
| 5 | Regression: skill package v2, 7 active skills, notification boundary, memory auto-apply | **PASS** |

No blocking failure found.

## Evidence

### 1. Commands

Two consecutive default `pnpm test` runs passed with **86 files / 376 tests**. `validate-skills --strict` and `prompts:check` were run from the project root because the worktree itself has no runtime `.oh-my-team` directory.

### 2. `learning.apply` (PASS)

Implementation:

- Tool registration: `packages/opencode/src/learning-tools.ts:931-960` (`learning.apply`, Chief-only).
- Apply path: `learning-tools.ts:325-420`: candidate must be `kind=memory`, `status=draft`; validates target role directory; memory ops from candidate; project lock + memory mutation; candidate set `status:"promoted"`, `appliedAt`, `updatedAt` at `:384-389`; memory/candidate rollback on failure.
- `appliedAt` field/merge: `packages/opencode/src/learning-store.ts:132,732-734`.
- Shared memory op extraction: `packages/opencode/src/learning-audit.ts:324`.

Independent POC:

- Chief applied a backend memory `add` candidate: `learning_apply: committed scope=agent:backend revision=...`; backend memory contained the new fact; candidate file had `status: "promoted"` and a non-empty `appliedAt`.
- Worker call rejected with `/Chief/`; candidate remained `draft`.
- `scope: agent:ghost` rejected with `/unknown target role/`; memory unchanged.
- `remove` missing entry rejected with `/target not found/`; memory unchanged.
- Add of 1500 chars (agent limit) rejected with `/overflow/`; memory entries unchanged and candidate remained `draft`.
- Team-scope candidate applied to team memory (`scope=team`), candidate promoted.

### 3. Notification retry (PASS)

Implementation:

- Independent retry timer: `packages/opencode/src/learning-notify.ts:161,294-338`; failure `markFailed` returns next retry time and `scheduleRetry` arms a timer; `dispose` clears `retryTimer`.
- Success only marks sent: `learning-notify.ts:229-245`; retry cap `LEARNING_NOTIFY_MAX_ATTEMPTS=2` at `:18,245-278`.

Independent POC:

- First send fails, no new candidate/record is added: pending persisted with `attempts=1`; after `retryBaseMs` the notifier automatically called `session.prompt` again and succeeded; state then had `sent` containing the candidate and `pending={}`.
- Always-failing send: exactly 2 attempts, then `pending={}`; waiting longer did not produce a third attempt.
- `dispose()` after the first failed attempt cleared the retry timer; no second attempt occurred.
- A new notifier instance for an already-sent id returned `record=false` and `flush()` did not prompt again.

### 4. Stale memory candidates / applied state (PASS)

Runtime candidate scan under `.oh-my-team/agents/{arch,backend,backend2,backend3,chief,review}/learning/candidates`:

| role | memory candidate state | appliedAt |
|---|---|---|
| arch | rejected | — |
| backend | promoted | `2026-12-11T14:27:19.176Z` |
| backend2 | rejected | — |
| backend3 | promoted | `2026-12-11T14:27:19.184Z` |
| chief | promoted | `2026-12-11T14:27:19.189Z` |
| review | promoted | `2026-12-11T14:27:19.193Z` |

No `draft` remains in those six roles. The stale arch/backend2 candidates are `rejected`; promoted memory candidates have visible `appliedAt`, and their `add` texts are present in the corresponding runtime `memory.md` (checked for backend/backend3/chief; review candidate had no add op).

### 5. Regression (PASS)

- Skill package v2: full suite includes `skill-files`, `learning-promote`, `validate-skills`, resource/frontmatter tests; all 376 tests pass.
- 7 active skills still present: runtime `skills.json` counts `backend 1 / backend2 3 / backend3 2 / review 1`; strict validator reports 7/0 errors/0 warnings.
- Notification boundary: `learning-candidate-tool.test.ts` boundary escaping test passes in the 376-test suite.
- Memory auto-apply: `learning-audit.test.ts` apply/undo/`memorySkipped` tests pass in the 376-test suite.
- Prompt sync: `pnpm prompts:check` reports 7 files in sync, 2 custom prompts preserved.

## Residual risks / unverified

1. `learning.apply` applies memory directly without writing a learning audit batch; it is recoverable only through the pre-existing memory revision/journal/rollback, not through `learning.undo`. The task did not require an apply audit.
2. Apply overflow rollback restores memory entries via `writeMemory`, but may leave a maintenance overflow queue item and bump memory revision/journal (same pattern noted in the memory auto-apply audit).
3. Candidate target-role validation only checks that the role directory exists; a candidate whose `scope` disagrees with `role` is resolved by `scope` (tested behavior, but not a policy decision).
4. Notification retry timers and flush locks are in-process. Multi-process servers sharing one project can race on the persisted notification state; only sequential notifier instances were verified.
5. `dispose()` clears timers, but an already in-flight `session.prompt` cannot be cancelled; this was not fault-injected.
6. No real OpenCode server E2E (steer delivery, plugin reload) was run.
7. Stale candidate cleanup was verified as current runtime state; there is no automatic code path that archives/rejects stale memory candidates.
8. Temp POC is not committed; final suite remains **86 files / 376 tests**.
