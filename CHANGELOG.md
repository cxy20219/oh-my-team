# Changelog

## 0.1.0

- `chief` primary agent with build-derived permissions.
- Project-level worker role agents: arch, backend, frontend, test, docs, review.
- Role instructions injected through a `context` hook; build default prompt is preserved.
- Tools: plan, spawn, status, wait, collect, send, mark, publish, merge, cleanup,
  permission, form, agents, migrate, doctor.
- Project-local worktrees under `.oh-my-team/worktrees/`.
- Event-driven state updates with serialized read-modify-write.
- Attachment forwarding from the Chief's latest user message.
- Legacy `.opencode-team.json` import.
- OpenCode 2.3.2 / `@opencode/plugin` 2.5.1 compatibility probes.
