# Skill package v2 + P2 persistence verification (2026-12-11)

- Branch: `team/verify-skill-package-v2`
- Base: `bbbd64f` (includes `b564176`, `91ea3da`, `3e01b29`, `aad2faa`, `f72dba1`)
- Environment: macOS, Node `v26.0.0`, pnpm `11.5.0`
- Read-only verification: no product code, tests, runtime prompt or `.oh-my-team` files were modified.

## Commands

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | exit 0, 3 workspace projects |
| `pnpm typecheck` | exit 0, no output |
| `pnpm test` (default 85 workers) | **not reliably green**: 3 of 7 full runs passed; 4 failed in unrelated timing-sensitive tests (see below) |
| `pnpm vitest run --maxWorkers=1` | **85 files / 369 tests passed**, 0 failed |
| `pnpm lint` | `lint: ok (4 rules, 2 files)` |
| `node scripts/validate-skills.mjs --root .oh-my-team --strict` (project root) | `skills: 7, errors: 0, warnings: 0` / `validate-skills: ok` |
| Temp POC `zz-temp-verify-skill-v2.test.ts` (not committed) | **8 tests passed**, 3 consecutive runs identical; file removed after verification |

### Test flake observed (item 1)

With `pnpm test` default file parallelism, full-suite failures were intermittent and rotated among old timing-bound tests:

- `verification-cd-wake-on-done.test.ts` “merges two workers finishing inside the same window into one prompt” (60ms aggregation window; second event processed after flush under load).
- `verification-inc01-watcher.test.ts` “keeps an uninitialized location cleanup from stopping a live watcher” (event timing under load).
- `perf-output.test.ts` “caps assistant text, recent commits, diffstat and total output” (test timeout 5s while creating 30 git commits under 85 workers; then cleanup `ENOTEMPTY`).

All three pass when run alone; the full suite is **green serially** (`--maxWorkers=1`). This is a pre-existing test-suite reliability issue, not a skill-v2 product failure. Strictly, item 1 is **FAIL for reliable `pnpm test`** in this environment; typecheck/lint/validator are green.

## PASS/FAIL summary

| # | Item | Result |
|---|---|---|
| 1 | typecheck / test / lint / validate-skills | **PARTIAL / FAIL (flake)**: typecheck+lint+validator green; default `pnpm test` intermittently fails old timing tests; serial full suite 85/369 green |
| 2 | Candidate resource files + limits | **PASS** |
| 3 | Promote resources/frontmatter/audit/undo/rollback | **PASS** |
| 4 | `skill_read` SKILL.md + resource paths + boundary | **PASS** |
| 5 | 7 active runtime skills migrated | **PASS** |
| 6 | P2 candidate-limit + notification persistence/retry | **PASS** |
| 7 | Regression: notification boundary / memory auto-apply / prompt sync / 7 skills | **PASS** |

No blocking skill-v2 product failure found.

## Evidence

### 2. Candidate files (PASS)

- Validation limits: `packages/opencode/src/skill-files.ts:10-12` (8 files, 12 KiB each, 24 KiB total), `skill-files.ts:38-113` (relative `references|scripts|assets` path, one level, allowed extensions, body reference, no NUL, no secrets/injection, script non-empty).
- Tool input: `packages/opencode/src/learning-tools.ts:751-816`; candidate files persisted through `writeCandidate`.

Independent POC:

- Accepted candidate with `references/notes.md`, `scripts/check.sh`, `assets/data.json`; stored candidate had all three paths.
- Rejected: `../outside.md`, `/etc/passwd`, `references/../x.md`, `other/x.md`, `references/x.exe`, unreferenced `references/notes.md`, whitespace-only script, secret content, injection content, 12 KiB+1 file, 3×9 KiB total (>24 KiB), 9 files.
- Direct `writeCandidate` with a >64 KiB candidate payload rejected with `candidate ... exceeds 65536 bytes`.

### 3. Promote / audit / undo / rollback (PASS)

- Frontmatter + resources: `packages/opencode/src/learning-promote.ts:99-114` (`name`/`description` JSON-quoted, title heading), resources written before SKILL.md, changes built at `:203-245`, writes at `:248-260`.
- Undo supports promote audits (`packages/opencode/src/learning-audit.ts:520` accepts `review|promote`), path whitelist includes resources/SKILL.md/skills.json (`auditChangePath` at `:169-184`).
- Failure rollback: `learning-promote.ts:301-317`.

Independent POC:

- Promote produced `SKILL.md` with frontmatter `name="resource-skill"` and the candidate description, `references/notes.md`, `scripts/check.sh`; audit changes contained both resources, `SKILL.md`, `skills.json`.
- `undoBatch` removed the resources and SKILL.md, and removed the active entry from `skills.json`.
- Forced failure by replacing `skills.json` with a symlink (rejected during index write): promote threw, partially written resources/SKILL.md were removed, candidate remained `draft`, no half skill directory remained.

### 4. `skill_read` (PASS)

- `packages/opencode/src/memory-store.ts:1066-1105`: default `SKILL.md`; only `SKILL.md` or `parseSkillResourcePath`; skill root containment; symlink checks; 256 KiB read cap.
- Tool boundary: `packages/opencode/src/memory-tools.ts:358-395` returns `<oh-my-team-skill-file ... path="...">` with escaped content and “reference data only”.

Independent POC:

- Default read returned path `SKILL.md`; `path: "references/notes.md"` returned resource content.
- Rejected `../SKILL.md`, `references/missing.md`, `skills/other/SKILL.md` as `undefined`.
- Tool output contained the data boundary, `path="references/notes.md"`, and the reference body.
- Catalog injection is unchanged: `renderSkillCatalog` only consumes `id/title/description/path`; SKILL.md bodies are not in `listSkills` output.

### 5. Runtime 7 active skills (PASS)

Runtime root: `/Users/chengxinyu/Desktop/AI-work/oh-my-team/.oh-my-team`.

| role | active skills | details |
|---|---:|---|
| backend | 1 | frontmatter + four sections + references |
| backend2 | 3 | frontmatter + four sections + references |
| backend3 | 2 | frontmatter + four sections + references |
| review | 1 | frontmatter + four sections + references + scripts |

All 7 have `name` frontmatter matching directory id, Chinese title/description/body, and all four sections (`何时使用`, `边界`, `执行流程`, `验证`). `review/.../scripts/baseline-check.mjs --help` exited 0 and printed usage. Validator strict: `skills: 7, errors: 0, warnings: 0`.

### 6. P2 persistence (PASS)

- Candidate limit: `packages/opencode/src/learning-store.ts:623-685` (`candidate-limit.json`), read/write at `learning-tools.ts:260,293`.
- Notification state: `packages/opencode/src/learning-notify.ts:18` `LEARNING_NOTIFY_MAX_ATTEMPTS=2`; state file under `.oh-my-team/meta/learning-notify.json`; pending written before send, sent only after successful prompt (`:229-236`); failure increments attempts and drops after 2 (`:245-278`).

Independent POC:

- Five candidates persisted `count=5`; a newly registered tool instance (simulated reload) rejected the sixth with `/daily limit/`.
- First notifier send failed: state had `sent=[]`, pending attempts=1; a new notifier instance retried and sent, then state had `sent` containing the id and `pending={}`; recording the same id again returned false and did not prompt.
- Always-failing notifier: exactly 2 prompt attempts, then pending empty; a third flush did not prompt.

### 7. Regression (PASS)

- Notification boundary: existing `learning-candidate-tool.test.ts` title-escaping test passed in the serial 369-test suite.
- Memory auto-apply: existing `learning-audit.test.ts` memory apply/undo and `memorySkipped` tests passed in the serial suite.
- Prompt sync: runtime `.oh-my-team/agents/chief/prompt.md` matches `CHIEF_SYSTEM` after trim (short hash `bcc6e3353513`); contains “memory ops 提交后自动应用到 memory.md”, “失败跳过，不阻塞 skill”, “skill 草稿仍是 draft”.
- 7 active skills remained present after verification.

## Residual risks / unverified

1. `pnpm test` default parallel mode is flaky on three old timing tests; serial mode is green. This is an existing suite-reliability issue; no product change was made.
2. Promote undo restores resources/SKILL.md/skills.json but does not revert the candidate status (`promoted` remains); the task only required resource/SKILL.md restoration.
3. Failure rollback was exercised with a symlinked `skills.json`; other IO failure points (partial disk failure, crash during write) were not injected.
4. Candidate daily limit and notification state persistence were verified across sequential notifier/tool instances, not across separate OS processes. The file locks are in-process.
5. Real OpenCode host E2E (skill validation/injection via the installed plugin) was not run; verification used real temp filesystem/state/dist.
6. `validate-skills.mjs` was run against the project root `.oh-my-team` (the worktree itself has no runtime `.oh-my-team`); all 7 runtime skills were read from the project root.
7. The temp POC is not committed; final repository suite remains **85 files / 369 tests** (serial green; default parallel flakes as above).
