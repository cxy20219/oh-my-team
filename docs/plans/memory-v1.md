# Memory v1 plan

## Goal

Give every project team agent a project-local memory and skills directory, give
the project a shared team memory, and keep context injection append-only so the
provider prefix cache stays warm.

## Decisions

- Team memory: all team agents, Chief and the user may write explicitly.
- Agent memory: the owning agent writes; Chief reads.
- Chief has its own project directory:
  `.oh-my-team/agents/chief/{memory.md,skills.json,skills/,archive/}`.
- Chief directory is created lazily on the first Chief chat in a project, never
  on plugin load and never from a build conversation.
- Limits: team 8000, Chief 3000, role agent 1000. Body text only; pinned counts.
- Tidy target: 85% of the limit.
- Maintenance: L1 mechanical archive, L2 idle review, L3 tidy.
- Maintenance runs through `experimental.generate.text` when available, with a
  queued session prompt as fallback.
- Automatic review writes the owner's agent memory; a Chief review also writes
  team memory for cross-role durable facts.
- Memory entries use the user's language. Maintenance must not translate or
  force a language; it preserves names, commands and paths as written.
- Agent skills stay project-local under the agent directory and are read through
  a role-checked tool. They are not registered in the global skill registry.
- v1 uses single Markdown memory files, not topics, vectors or automatic recall.

## Files

```text
<project>/.oh-my-team/
├── state.json
├── memory/
│   ├── team.md
│   ├── meta/
│   │   ├── journal.jsonl
│   │   ├── pending.json
│   │   ├── queue.json
│   │   ├── reviewed.json
│   │   ├── snapshots/<sessionID>.json
│   │   └── tidy/<scope>/<batch>.json
│   └── archive/team/
├── agents/
│   ├── chief/{memory.md,skills.json,skills/,archive/}
│   └── <role>/{memory.md,skills.json,skills/,archive/}
└── worktrees/<role>/
```

## Portability

Portable across devices: `project.json`, `plan.json`, `memory/team.md`,
`agents/<role>/memory.md`, `agents/<role>/skills.json`, and
`agents/<role>/skills/**` (including `chief`). Device-local: `state.json`,
`memory/meta/**`, `memory/archive/**`, agent `archive/` directories,
`worktrees/**`, and `runtime/device.json`.

Session IDs belong to each device's OpenCode database. A new device bootstraps
missing role sessions and gets a full memory snapshot because the snapshot cache
is not synced. See [cross-device.md](../cross-device.md).

## Entry format

```md
- text [id: a1b2; source: user; added: 2026-12-10; pinned: false]
```

## Context injection

- First team session request: append instruction entries for the team snapshot
  and the agent snapshot. On a device with no snapshot cache, this is always a
  full snapshot.
- Later changes: append a new instruction entry containing only a delta. Never
  rewrite an earlier memory entry.
- Entry keys are ordered and unique per session:
  `oh-my-team.memory.<seq>.team.snapshot`, `.delta`, etc.
- Snapshot metadata records the last injected team/agent revision and next seq.
- Compaction/new segment starts a fresh snapshot.
- Build, plan and general sessions are filtered out.

## Maintenance

- L1: on overflow, archive oldest unpinned entries immediately; queue overflow.
- L2: on `experimental.idle` with empty background, review new messages since
  the scope cursor in `reviewed.json`. Role reviews write the owner's memory;
  Chief reviews write both Chief memory and team memory.
- L3: overflow/daily/manual tidy; max 1/5 entries per pass; pinned untouched;
  soft archive; batch file for undo.
- Queue: priority team overflow > Chief overflow > agent overflow > review >
  tidy; one running per scope; retry/backoff; no cursor advance on failure.
- Team tidy/review is owned by Chief; agent review/tidy by the owner.
- After maintenance, increment revision and append a small delta entry.

## Isolation

All persistence is under the project `.oh-my-team/`. No global memory writes.
No other project sessions. `assertProjectLocal` and project-ID checks apply.

## Tests

- Core: parse/format, codepoint limits, pinned, ops, overflow, delta.
- Store: bootstrap, journal, pending recovery, memory writes, archives, skills.
- Plugin: Chief lazy bootstrap, snapshot/delta entries, build unaffected.
- Live: read memory into a real Chief session; verify append-only entries and
  project-local files.
