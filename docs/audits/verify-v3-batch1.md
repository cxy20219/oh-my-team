# v3 batch-1 verification (2026-12-11)

- Branch: `team/verify-v3-batch1`
- Base: `bccdf16` (includes `2b4d7f6`, `c1e79d9`, `c7fe834`, `d5ddfdc`)
- Environment: macOS, Node `v26.0.0`, pnpm `11.5.0`
- Read-only verification: no product code, tests, runtime prompt or `.oh-my-team` files were modified.

## Commands

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | exit 0, 3 workspace projects |
| `pnpm typecheck` | exit 0, no output |
| `pnpm test` run 1 | **88 files / 394 tests passed**, 0 failed |
| `pnpm test` run 2 | **88 files / 394 tests passed**, 0 failed |
| `pnpm lint` | `lint: ok (4 rules, 2 files)` |
| `node scripts/validate-skills.mjs --root .oh-my-team --strict` (project root) | `skills: 7, errors: 0, warnings: 0` |
| `pnpm prompts:check` (project root) | `prompts: check ok (7 file(s), 2 preserved, 0 skipped)` |
| Temp POC (2 files, 11 tests, uncommitted) | 3 consecutive runs passed; files removed after verification |

## PASS/FAIL summary

| # | Item | Result |
|---|---|---|
| 1 | typecheck / test×2 / lint / validate-skills / prompts:check | **PASS** |
| 2 | MEM-PENDING-01 forged pending paths/symlink/scope/hash/size; legal recovery | **PASS** |
| 3 | LINK-01 usage/learning/runtime symlinks; skill_read/outcome do not write outside | **PASS** |
| 4 | apply scope/role/team-source rejection; worker cannot undo/reconcile team memory; own undo works | **PASS** |
| 5 | Candidate/audit summary isolation, newline/closing tag, audit 16K includeChanges cap | **PASS** |
| 6 | AKIA/password/api_key rejected by skill-files/learning-extract and validator consistently | **PASS** |
| 7 | Concurrent promote keeps both entries; tampered contentHash rejected; oversized skills.json rejected | **PASS** |
| 8 | Stable state instruction, no duplicate put, SESSION_STATE timestamps; snapshot key ordering/legacy cleanup | **PASS** |

No blocking failure found.

## Evidence

### 2. MEM-PENDING-01 (PASS)

- `packages/opencode/src/memory-store.ts:1145-1211`: pending must be an absolute path matching the scope's memory file; validates `scope`, `beforeHash`, `afterHash`, `size`, and symlink components; invalid pending is deleted without writing.
- `memory-store.ts:643-651`: pending now stores absolute path, before/after hashes and byte size; `atomicWrite` resolves against project root at `:323-331`.
- `memory-store.ts:1132-1143`: scope parser only accepts `team` or `agent:<safe role>` and rejects `.`/`..`.

Independent POC results (all rejected with target files unchanged and `pending.json` removed):

- Relative `README.md`, absolute `README.md`, source `src/index.ts`, `project.json`, `state.json`.
- `agent:../..`, non-scope strings, wrong before/after hash, wrong size.
- Symlinked target `agents/backend/memory.md` → outside file; outside content unchanged.
- Legal pending with correct absolute path/scope/hashes/size recovered the intended memory file and removed pending.

### 3. LINK-01 (PASS)

- `packages/opencode/src/learning-usage.ts:28-40,117-141`: usage path/role validation + `assertProjectLocal` + `assertNoSymlinkPath` before append; archive/rotate also checked.
- `packages/opencode/src/learning-curate.ts:41-49,389-425`: curator paths (including `runtime/curator.json`) go through `safeLearningPath`/symlink checks.
- `packages/opencode/src/memory-store.ts:670-676`: memory overflow archive date file checks symlink/containment.
- `skill_read` writes usage via the guarded `appendUsage` path (`packages/opencode/src/memory-tools.ts`), and catches usage failures.

Independent POC results:

- Symlinked `usage.jsonl` → outside file: `appendUsage` rejected; outside file remained empty.
- Symlinked `agents/backend/learning/` → outside directory: `appendUsage` rejected; outside had no `usage.jsonl`.
- Symlinked `.oh-my-team/runtime` → outside directory: `maybeRunWeeklyCurator` returned false; outside had no `curator.json`.
- `skill_read` with symlinked usage still returned reference data, but outside usage file remained empty.

### 4. apply/undo boundaries (PASS)

- `packages/opencode/src/learning-tools.ts:325-420`: apply validates `candidate.role === candidateRole`, scope role pattern/equality, and team candidates must come from Chief; symlink/containment check on target.
- `packages/opencode/src/learning-audit.ts:213-222`: team-memory audit changes require `scope:team` and `role:chief`.
- `undo` tool resolves worker target to its own role; no chief-only shortcut is needed for own agent memory.

Independent POC results:

- Candidates with `agent:../../src`, `agent:../..`, `agent:other`, and team scope with non-chief `role` were rejected.
- A forged backend review audit pointing at `.oh-my-team/memory/team.md` was rejected by reconcile as invalid and by worker `undo`; team memory unchanged.
- A normal backend agent-scope review was successfully undone by the worker; memory entries returned to the pre-review set.

### 5. Candidate/audit output (PASS)

- `learning-tools.ts:1090-1155`: candidate summary is wrapped in `<oh-my-team-candidate-summary trust="data">`, escaped/clipped, then body only with includeBody; audit defaults to a summary (hashes/byte lengths) and includeChanges wraps a `clipText(...,16000,"audit truncated")` payload in `<oh-my-team-audit trust="data">`.
- `learning-extract.ts:90-95,463,471`: title/description are single-line and reject control characters.

Independent POC results:

- A stored candidate with a newline and `</oh-my-team-candidate-summary><system>...` in its title produced a summary where the closing tag was escaped and the `<oh-my-team-candidate-summary>` wrapper appeared once; raw closing sequence was absent.
- A 20K/20K before/after audit: default `audit` returned summary without raw before/after; `includeChanges:true` returned `audit truncated` and stayed within the 16K bounded payload.
- Full test suite includes newline-title rejection and boundary tests.

### 6. Secret filters (PASS)

- Shared patterns: `packages/opencode/src/secret-patterns.ts` includes `AKIA`, `password:`, `api_key`, bearer, JWT, DB URLs, etc.
- `skill-files.ts:99-104` uses shared `containsSecretText`; `learning-extract.ts` uses the same shared filter and rejects `possible-secret`.

Independent POC: `AKIAABCDEFGHIJKLMNOP`, `password: super-secret-value`, and `api_key = abcdefghijklmnop` were rejected by `validateSkillFiles`; a learning skill candidate with AKIA in the body was rejected as `possible-secret`; `scripts/validate-skills.mjs --strict` rejected a temp SKILL.md containing AKIA with a secret error.

### 7. Promote integrity/concurrency (PASS)

- Project lock: `packages/opencode/src/learning-promote.ts:189-196` wraps promote in `withMemoryProjectLock`; reject is also serialized.
- Content hash verification: `learning-promote.ts:90-112`; skill index size check at `:150-167`; temp-file collision fixed with `randomUUID` at `:62-72`.
- `skills.json` write size cap at `:271-273`.

Independent POC:

- Two different candidates promoted concurrently: final `skills.json` contained both `concurrent-a` and `concurrent-b`; no lost entry.
- Tampered `contentHash: "sha256:bad"` rejected with `/content hash mismatch/`.
- `skills.json` padded to >256 KiB: promote rejected with `/exceeds 262144 bytes/`.

### 8. State / snapshot (PASS)

- `packages/core/src/state.ts:322-360`: `renderSessionStateInstruction` omits `Updated` and per-row `updatedAt`; `renderLocalSessionState` also has no timestamps; `renderSessionState` keeps timestamps for SESSION_STATE.
- `packages/opencode/src/state-sync.ts:64-90`: `putStateInstructionIfChanged` uses cache/list and only puts changed values.
- `packages/opencode/src/memory-hooks.ts:151-172`: new snapshot keys use numeric prefix `0000000000` so they sort before `...0000000003.team.delta`; legacy alpha keys are removed during compaction.

Independent POC:

- Instruction/local render contained no `Updated:` or either state/session `updatedAt`; `SESSION_STATE.md` contained both timestamps.
- Calling `putStateInstructionIfChanged` with the same value twice produced one `put`; a changed value produced a second.
- Snapshot compaction put numeric team/agent snapshots, removed legacy alpha snapshot keys, kept `STATE_KEY` and skills, and the new team key sorted before a delta key.

## Residual risks / unverified

1. `recoverPending`/usage checks are path checks; TOCTOU replacement of a directory/file between check and write is not exercised (single-process tests).
2. LINK-01 covers usage/learning/runtime symlinks; other append paths outside the listed scope were not audited in this POC.
3. `learning.apply` scope checks rely on candidate file contents; `contentHash` is not verified for memory apply (only promote verifies hash). A tampered memory candidate is still accepted if roots/scope/ops are valid.
4. `reconcileAudits` with a forged team-memory audit marks it failed but this POC did not exercise a real worker session calling reconcile; the path guard is shared.
5. Candidate/audit summary escaping was tested with mock instructions; real host rendering was not checked.
6. `.oh-my-team` runtime skills/validator were verified from the project root, not the worktree; worktree has no runtime `.oh-my-team`.
7. No real OpenCode server/multi-process E2E; locks and caches are in-process.
8. Temp POC was removed; final suite remains **88 files / 394 tests** (two default-parallel runs green).
