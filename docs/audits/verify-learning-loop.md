# Learning-loop / candidate / notification verification (2026-12-11)

- Branch: `team/verify-learning-loop`
- Base: `981d8ec` (includes `3991af5`, `b9113bc`)
- Environment: macOS, Node `v26.0.0`, pnpm `11.5.0`
- Read-only verification: no product code, test, runtime prompt or `.oh-my-team` file was modified.

## Commands

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | exit 0, 3 workspace projects, `Already up to date` |
| `pnpm typecheck` | exit 0, no output |
| `pnpm test` | **81 files / 335 tests passed, 0 failed** (5.33s) |
| `pnpm lint` | `lint: ok (4 rules, 2 files)` |
| Temp POC `zz-temp-verify-learning-loop.test.ts` (not committed) | **7 tests passed**, 3 consecutive runs identical; file removed after verification |

## PASS/FAIL summary

| # | Item | Result |
|---|---|---|
| 1 | typecheck/test/lint green | **PASS** |
| 2 | `learning.candidate` creation, validation, duplicate, daily limit, file isolation | **PASS** |
| 3 | candidate notifications (aggregation, steer, filtering, failure, daily review) | **PASS** |
| 4 | prompts (worker/Chief/rules/roles/learning/maintenance/skill_read) | **PASS** |
| 5 | runtime prompt sync with `dist` defaults | **PASS (note)** |
| 6 | no automation/cron/team_wait, no candidate body in notification | **PASS** |

No blocking defect found.

## Evidence

### 1. Commands

`pnpm test` final count: **81 files / 335 tests**, all green. The temporary independent POC was run three times (`7 passed` each) and then deleted.

### 2. `learning.candidate` (PASS)

Implementation:

- Tool registration: `packages/opencode/src/learning-tools.ts:737-815` (`name: "candidate"`).
- Candidate construction/validation: `learning-tools.ts:131-214` (evidence, field limits, secret/injection rejection, relative `file:` paths), `learning-tools.ts:224-300` (content-addressed id, `learning/candidates` write via `writeCandidate`, daily counter).
- Daily cap: `CANDIDATE_DAILY_LIMIT = 5` at `learning-tools.ts:52`, checked at `learning-tools.ts:257`.
- No skills write: `createSkillCandidate` only calls `ensureLearningWorkspace` / `readCandidate` / `writeCandidate` / notifier; no `skills.json` or `SKILL.md` write.

Independent POC results:

- Worker candidate → `learning_candidate: committed`, `status: draft`, `scope: agent:backend`; file exists at `.oh-my-team/agents/backend/learning/candidates/<id>.json`.
- Chief candidate → committed under `agents/chief/learning`, notification content `chief: skipped`.
- Snapshot of `agents/backend/skills.json` unchanged; `agents/backend/skills/` remained empty.
- Rejected cases (0 candidates written): short/long fields, empty/newline trigger, `msg:` evidence, bare/absolute/Windows-absolute/`..` file evidence, empty command evidence, secret body, injection description, unknown field, confidence < 0.5.
- Duplicate returned `metadata.duplicate=true`, same id, no extra notification.
- Five accepted candidates for backend; sixth distinct candidate rejected with `daily limit reached (5/day)`. The limit is per role: after backend hit 5, a Chief candidate still committed.
- `notified` in the tool response means “queued”, not “delivered”; see residual notes.

### 3. Notifications (PASS)

Implementation:

- Window default: `LEARNING_NOTIFY_WINDOW_MS = 2_000` (`packages/opencode/src/learning-notify.ts:5`), timer/aggregation at `learning-notify.ts:50-80,126-134`.
- Text only role/id/title: `learningNotificationText` (`learning-notify.ts:33-43`); candidate body/description never interpolated.
- Queue path: `learning-notify.ts:144-175`; Chief entries filtered at `learning-notify.ts:172`; no manager returns false at `169-171`; send failure logs and is swallowed at `91-106`.
- Skill-only selection in review: `learning-tools.ts:587-599` filters `candidate.kind === "skill"` and `saved.status === "draft"`.
- Candidate tool path: `learning-tools.ts:291-300` duplicate → no notification; committed → `notifyLearningCandidates`.

Independent POC results:

- Default (2s) window: two candidate calls → exactly one prompt containing both ids.
- Prompt: `delivery: "steer"`, `metadata: {"oh-my-team":{"learning":true}}`, contains candidate ids/titles, links `learning.candidates status=draft` / `learning.promote` / `learning.reject`; does **not** contain candidate body or `file:` evidence.
- Chief-scoped candidate: no prompt.
- No `managerSessionID`: no prompt.
- `session.prompt` throws: tool still returns `learning_candidate: committed`; candidate file remains; failure is logged (attempt observed).
- Review with only memory ops: no prompt. Daily review (`runDailyLearning`) with a skill candidate: committed and one prompt.

### 4. Prompts (PASS)

Static/runtime checks (dist modules), all true:

| Requirement | Evidence |
|---|---|
| `memory.recall`, `skill_list`, `skill_read` | `prompts.ts:24`; `chief-prompt.ts:24` |
| `[skill]` | `prompts.ts:26`; `learning-extract.ts:199` |
| `learning_candidate` | `prompts.ts:54` (TEAM_RULES); `chief-prompt.ts:28` |
| `learning.candidates`, promote/reject | `chief-prompt.ts:28` |
| 高风险先问用户 | `chief-prompt.ts:28` |
| language preservation | `prompts.ts:28`; `chief-prompt.ts:26` |
| every role template has 沉淀方向 | `packages/core/src/roles.ts:28,49,69,89,110,131` (6/6) |
| buildLearningPrompt quality / ≤5 memory / ≤2 skill / `[skill]` signal | `learning-extract.ts:194-199` |
| maintenance preserves `[skill]` | `memory-maintenance.ts:115` |
| `skill_read` is reference data | `memory-tools.ts:387-388` |

Worker prompt assembly is base + team-rules + role (`prompts.ts:106-112`), so the worker sees `learning_candidate` from TEAM_RULES even though BASE_PROMPT alone does not name that tool.

### 5. Runtime prompt sync (PASS, note)

Compared project runtime files under `/Users/chengxinyu/Desktop/AI-work/oh-my-team/.oh-my-team/agents/` with `packages/opencode/dist` defaults (trimmed exact match, short sha256):

| Runtime file | vs dist default | hash |
|---|---|---|
| `base.md` | MATCH | `25cc52c83af8` |
| `team-rules.md` | MATCH | `182a9bd5fb2d` |
| `chief/prompt.md` | MATCH (`CHIEF_SYSTEM`) | `b285abb3842f` |
| `arch/prompt.md` | MATCH (`defaultRolePrompt("arch")`) | `a6b5f2dbdd37` |
| `backend/prompt.md` | MATCH (`defaultRolePrompt("backend")`) | `80bb906ce631` |
| `review/prompt.md` | MATCH (`defaultRolePrompt("review")`) | `e43ab05f0958` |
| `test/prompt.md` | MATCH (`defaultRolePrompt("test")`) | `5ce9234fb7ab` |
| `backend2/prompt.md` | DIFF vs role default; MATCH `defaultRolePrompt("backend")` | `80bb906ce631` |
| `backend3/prompt.md` | DIFF vs role default; MATCH `defaultRolePrompt("backend")` | `80bb906ce631` |

`backend2`/`backend3` are custom roles whose runtime prompt currently uses the backend role body (they contain `沉淀方向` and reflect the current backend template). This is treated as a custom-prompt difference, not a stale sync failure. If exact `defaultRolePrompt(<custom-role>)` equality is required, this needs a product/Chief decision.

### 6. No automation/cron/team_wait; body excluded (PASS)

- Static grep: `packages/opencode/src/learning-notify.ts` has no `automation`, `cron`, or `team_wait`; `learning-tools.ts` only contains the word “automation” in an explanatory comment, no host automation usage.
- `learningNotificationText` references only `role`, `id`, `title`; no `.body` or `.description` (static check).
- All 335 tests pass; no `team_wait` tool file/registration exists (`name: "wait"` grep empty).

## Residual risks / notes

1. Candidate daily limit (`candidateDaily` in `learning-tools.ts:67`) and notification `sent` set (`learning-notify.ts:55`) are **in-process** memory. Reload/multiple plugin/server processes can bypass the 5/day cap or re-queue notifications; duplicate candidate files are still prevented by content-addressed ids.
2. `notified`/`chief: notified` means the notification was queued into the 2s window, not delivered. A send failure is logged and never retried; the candidate is retained (required).
3. The notifier map is keyed by project root and keeps the first `ctx` (`learning-notify.ts:137-158`). In a real multi-location server, later locations sharing the root use the first location's `ctx.session.prompt`; real host multi-location behavior was not tested.
4. Notification includes candidate title (not body). Title is validated against common injection patterns, but it is still model-controlled text shown to the Chief; no data-boundary wrapper is added around the notification text.
5. Real OpenCode server E2E (steer delivery, plugin reload, multi-location event/prompt behavior) was not run; verification used mock Ctx plus real temp filesystem/state and the dist defaults.
6. `backend2`/`backend3` runtime prompt differs from `defaultRolePrompt(role)` as documented above; confirm whether custom-role prompts are expected to be backend-template copies.
7. The temp POC (7 tests, 3 runs) is not part of the committed suite; final repository suite remains 81 files / 335 tests.
