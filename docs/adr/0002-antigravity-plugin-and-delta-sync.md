# 0002: Native Antigravity Plugin (`xiansuo-workbench`) + Single-Call `sync_workbench_delta`

We chose to raise external-agent incremental writeback compliance through two complementary layers rather than relying solely on static prompt instructions:

1. **Protocol layer (`sync_workbench_delta` + inline `deltas` on `post_workbench_reply`)**: Compress multi-step MCP calls (updating/creating knowledge files, proposing `pending` tuning/exemplar notes, creating or attaching context to tasks) into a single idempotent-friendly MCP call that returns a standardized `receipt_markdown` (`工作台同步回执`), while preserving all human-approval red lines (never confirming steps/understandings, fixing SOPs, settling conflicts, or overwriting skills).
2. **Client-native Antigravity plugin (`plugins/xiansuo-workbench/`)**: Package `rules/AGENTS.md`, `skills/xiansuo-workbench-commander/`, and a 4-hook lifecycle loop (`SessionStart` local snapshot injection -> `PreInvocation` turn-start recency reminder gated on incremental/workbench signals and quiet on pure coding -> `PostToolUse` turn-level write ledger -> `Stop` single-continuation enforcement when both tool write and `工作台同步回执` are missing), decoupled from the user's `mcp_config.json`.

## Considered Options

- **Add more text to static global `AGENTS.md` / `COLLAB_PROMPT`**: Rejected because static top-of-context rules suffer attention decay over long sessions (context rot / lost-in-the-middle) and lack deterministic turn-end verification.
- **Bundle `mcp_config.json` inside the Antigravity plugin**: Rejected because different environments (`work` prod, local `localhost:3300`, self-hosted domains) need user-owned endpoint URLs, and disabling the plugin should not remove manual MCP read/write access.
- **Synchronous LLM calls or network fetches inside Antigravity hooks**: Rejected because `hooks.json` handlers execute synchronously on the critical path; instead, `SessionStart` reads a local cached `agent-snapshot.json` written best-effort during `local` workbench operations and `PreInvocation`/`Stop` stay sub-50ms local checks.

## Consequences

- External agents connected via MCP (Claude Code, Codex, Antigravity CLI, or Sidecar) share the same low-friction `sync_workbench_delta` tool and explicit `工作台同步回执` convention.
- Antigravity users install one portable native plugin via `scripts/install-agy-plugin.mjs` that injects live local context at session start, avoids distracting pure-coding turns, and deterministically pulls back forgotten business incremental writebacks at `Stop` (at most once per turn via `continuationActive`).
