# Memory auto-apply / Chinese slug fallback verification (2026-12-11)

- Branch: `team/verify-memory-autoapply`
- Base: `83c2511` (includes `2a3802e`; predecessor `da30ba8`)
- Environment: macOS, Node `v26.0.0`, pnpm `11.5.0`
- Read-only verification: no product code, test, runtime prompt or `.oh-my-team` file was modified.

## Commands

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | exit 0, `Already up to date` (3 workspace projects) |
| `pnpm typecheck` | exit 0, no output |
| `pnpm test` | **81 files / 343 tests passed, 0 failed** (7.44s) |
| `pnpm lint` | `lint: ok (4 rules, 2 files)` |
| Temp POC `zz-temp-verify-memory-autoapply.test.ts` (not committed) | **8 tests passed**, 3 consecutive runs identical; file removed after verification |

## PASS/FAIL summary

| # | Item | Result |
|---|---|---|
| 1 | typecheck/test/lint green | **PASS** |
| 2 | Pure-Chinese `learning.candidate` + daily-review `learning-extract` fallback | **PASS** |
| 3 | Agent-scope memory auto-apply (add/update/remove), audit hashes, undo restore | **PASS** |
| 4 | Team-scope applies team memory; agent scope only role memory | **PASS** |
| 5 | Memory invalid-target/overflow does not block skill; `memorySkipped=true`; memory restored | **PASS** |
| 6 | Notification boundary, daily-review notification, candidate limit, 7 active skills | **PASS** |
| 7 | Chief prompt auto-apply/skip/skill-draft text; runtime prompt matches dist | **PASS** |

No blocking failure found.

## Evidence

### 2. Pure Chinese title (PASS)

Implementation:

- Candidate tool fallback: `packages/opencode/src/learning-tools.ts:185-192` uses `skill-<sha256(title)[0..8]>` when the latin slug is shorter than 3.
- Extract fallback: `packages/opencode/src/learning-extract.ts:118-125` same hash fallback for skill titles.

Independent POC:

- `learning.candidate` with title `中文分页流程` returned `learning_candidate: committed`; persisted candidate `proposedSkillID` matched `^skill-[0-9a-f]{8}$`.
- `validateLearningOps` with a pure-Chinese skill title produced `rejected: []`, `skillOps: 1`, and a `skill-[0-9a-f]{8}` `proposedSkillID`.
- Existing focused tests `learning-extract.test.ts` (“falls back to a hash-based skill id…”) and `learning-candidate-tool.test.ts` (“creates a skill candidate for a pure Chinese title…”, “notifies after a successful learning review commit” with 中文复盘流程) also pass in the 343-test run.

### 3. Agent-scope memory auto-apply + audit/undo (PASS)

Implementation:

- Memory apply after review commit: `packages/opencode/src/learning-audit.ts:391-452` (scope selection, mutate, rollback on failure, memory audit change, `memorySkipped`).
- Memory change path validation: `learning-audit.ts:171-174` allows this role’s `memory.md` or team `memory.md` in review audits.
- Audit snapshot/hash: `learning-audit.ts:425-440`; undo restores via the normal `auditChangePaths` path.

Independent POC:

- Seeded backend memory with two entries; committed a memory candidate containing `add` + `update(id1)` + `remove(id2)`.
- `agents/backend/memory.md` then contained the new/updated facts and no longer contained the removed fact; `agents/team memory` stayed byte-identical.
- `audit.changes` contained `.oh-my-team/agents/backend/memory.md`; `beforeHash`/`afterHash` equaled `sha256(seeded before)` and `sha256(actual after)`, and `before`/`after` strings matched.
- `undoBatch` restored the exact original memory file, removed the candidate, and left two memory entries.

### 4. Team scope vs agent scope (PASS)

Independent POC:

- Team-scope review with a memory `add` changed only `.oh-my-team/memory/team.md`; backend `memory.md` stayed byte-identical; audit change path was `.oh-my-team/memory/team.md`; undo restored team.md.
- Agent-scope review (case 3) left team memory byte-identical; only `.oh-my-team/agents/backend/memory.md` changed.

### 5. Memory apply failure must not block skills (PASS)

Implementation:

- Failure path sets `memorySkipped` and restores the pre-review memory: `learning-audit.ts:442-452`; candidate/schedule/audit continue in the outer try (`learning-audit.ts:455-495`).
- Overflow is treated as failure even though `mutateMemory` archives: `learning-audit.ts:419-423`.

Independent POC results:

| Failure | Review | Skill candidate | Memory | Audit |
|---|---|---|---|---|
| `remove` missing entry | committed | written | byte-identical to before | `stats.memorySkipped: true` |
| memory add plus over-limit (1500 chars on agent limit) | committed | written | byte-identical to before | `stats.memorySkipped: true` |

Existing focused tests `learning-audit.test.ts` (“records memorySkipped when memory exceeds the limit without blocking skill candidates”, “records memorySkipped without blocking skill candidates”) also pass.

**Observation:** the overflow path calls `mutateMemory`, which may enqueue an `overflow` maintenance item before the failure is detected and memory is restored. The memory file is restored as required; a stale overflow queue item may remain for maintenance to process.

### 6. Notification / 7 skills regression (PASS)

Independent POC:

- Candidate with title containing `</oh-my-team-learning-candidates>` produced a notification where the title was escaped (`&lt;/oh-my-team-learning-candidates&gt;`), with exactly one opening `trust="untrusted"` wrapper and one closing tag; raw closing sequence absent.
- Candidate limit: five accepted, sixth rejected with `/daily limit/`, five candidates persisted.
- Daily review (`runDailyLearning`) with a skill candidate committed and produced exactly one prompt containing the candidate title.

Runtime skills (read from project root `.oh-my-team/agents/*/skills.json`, active/status missing counted as active):

`backend 1`, `backend2 3`, `backend3 2`, `review 1` → **total 7 active skills**. There is no separate runtime `backend1` directory; if the requirement expects a role literally named `backend1`, that directory is absent and needs naming confirmation. If “backend1” means “backend 1”, the runtime counts match.

### 7. Chief prompt and runtime sync (PASS)

- `packages/opencode/src/chief-prompt.ts:27` contains “memory ops 提交后自动应用到 memory.md（带 audit/undo）；失败跳过，不阻塞 skill”.
- `chief-prompt.ts:28` contains “skill 草稿仍是 draft… learning.candidates… promote… reject”.
- Runtime `/Users/chengxinyu/Desktop/AI-work/oh-my-team/.oh-my-team/agents/chief/prompt.md` exact-matches `CHIEF_SYSTEM` after trim; both sha256 short hashes `8fe641db9f0b`.
- Required semantic checks all true: auto-apply, audit/undo, “失败跳过，不阻塞 skill”, skill draft review.

## Residual risks / unverified

1. Memory auto-apply was verified through `commitReview` (the path used by `learning_review`) and the candidate tool; no real LLM-generated review was run end-to-end.
2. Overflow `memorySkipped` can leave an overflow maintenance queue item, as noted in item 5.
3. Memory rollback failure is only logged (`learning-audit.ts:444-447`); if restore itself fails, memory may diverge. No fault injection for rollback failure was run.
4. The 5/day candidate limit and notification dedupe sets are in-process; reload/multi-process can bypass them (already noted in the previous learning-loop audit).
5. Candidate title escaping was tested; real host rendering of the untrusted notification wrapper was not run.
6. `backend2`/`backend3` are custom roles; runtime prompt sync was verified for `chief` only in this task (previous audit documented their backend-template status).
7. No real OpenCode server E2E; verification used mock Ctx, real temp files/state, and dist defaults.
8. The temporary POC (8 tests, 3 runs) is not part of the committed suite; final repository suite remains **81 files / 343 tests**.
