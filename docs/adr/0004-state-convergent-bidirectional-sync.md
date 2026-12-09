# ADR 0004: 跨端状态收敛同步与自动无感双向汇合

- **Status**: Accepted (2026-12-09) — extends ADR 0003 (`OAuth /api/sync` & telemetry unchanged; supersedes ADR 0003's Phase 1 append-only merge clause for cloud sync).
- **Context**: In active multi-client usage (Mac local workbench + Cloud web + Antigravity MCP + Windows client), ADR 0003's manual append-only snapshot import caused cross-client state drift: settled memories (`confirmed`/`adopted`/`dismissed`) stayed `pending` on cloud, SOP upgrades forked into duplicate copies or stayed on older versions, Skill/KB edits did not update in place, and deleted items resurrected on pull.

## Decision

1. **Cloud as Master Ledger, Local as Offline-Capable Replica (Zero Schema Migration)**:
   - Keep local offline-capable storage + cloud OAuth sync so open-source and packaged local installs stay fast and offline-ready while converging on the user's cloud account.
   - Reuse existing table columns (`id`, `updated_at`, `deleted_at`, `proposed_category`, `status`, `confirmed_at`, `current_version`, `revision`) and `workbench_settings.kb` JSONB (`conflicts`, `conflictMutedPairs`, `dupOk`, `taskMeta`, plus new `syncTombstones`) — zero SQL migrations required.
2. **State-Convergent Merge Engine (`mode: 'converge'` vs offline ZIP `mode: 'append_only'`)**:
   - **Stable Identity**: Preserve incoming UUID `id` on insert; for legacy records that diverged before this ADR, match once by natural key (`target + norm(rule)`, `norm(title)`, `norm(name)`, `kind + path/source/title`, task fingerprint) and converge in place.
   - **Monotonic State Lattices**:
     - Memories: `pending < confirmed < adopted`, and `dismissed` is exported and strictly outranks `pending` (terminal vs `pending`, timestamp tie-break vs `confirmed`/`adopted`). Never reverts a human-settled note back to `pending`.
     - Materials (KB): newer `updated_at` updates `title`/`category`/`content`/`alias`/`real_name`; settled `proposed_category = null` outranks stale proposals; `deleted_at` soft-delete/restore propagates by latest timestamp.
     - Conflicts & Dedupe: `open < resolved | ignored`; `conflictMutedPairs` and `dupOk` merge by set union.
     - Playbooks (SOP): merge `versions` chain by version number, advance `current_version` & `revision`, converge `trial < fixed` at equal version (higher version carries its own status per engine rule). Same-version conflicting steps append a new version instead of duplicating the SOP.
     - Skills: newer `updated_at` updates `description`/`content` in place.
     - Tasks & Schedule: higher `(revision, updated_at)` updates `state`, `project`, `priority`, `horizon`, plus merges `settings.kb.taskMeta`.
   - **True Concurrent Content Edit Protection**: When `syncSince` is known and BOTH sides modified content strictly after `syncSince` with different fingerprints, keep the newer content in place and insert the older snapshot as a labeled conflict copy (`（冲突副本）`) so no text is ever silently lost.
   - **Deletion Tombstones**: Cloud sync (`mode: 'converge'`) propagates `deleted_at` (materials → trash), `dismissed` (memories), and `syncTombstones` (playbooks, skills, tasks, hard-deleted memories/materials). Manual offline `.xiansuo.zip` import defaults to `mode: 'append_only'` (non-destructive).
3. **Automatic Bidirectional Sync (`Pull → Merge → Push`)**:
   - Enabled by default once Cloud OAuth is connected (toggleable in Settings, plus manual "立即同步").
   - Local writes debounce (~5 s) and run `Pull → Merge → Push`; background polls lightweight `GET /api/sync/watermark` every 60 s and pulls only when remote watermark changes.
   - Compact status pill in `AppShell` top bar (`🟢 云端已对齐` / `🔄 同步中` / `⚠️ 离线待同步`). Never auto-approves AI proposals; only propagates human-confirmed states and edits.

## Considered Options

- **Direct Cloud Proxy when logged in**: Rejected because open-source local users need offline capability, instant local folder scanning, and local Markdown mirror parity.
- **Last-write-wins without conflict copies**: Rejected because rare offline concurrent edits to long KB docs or Skills could silently drop text.
- **Keep append-only snapshot forever**: Tried in ADR 0003 Phase 1; dropped for cloud sync because it cannot propagate confirmations, version upgrades, or deletions.

## Consequences

- `WorkspaceBundle` remains backwards-compatible (`version: 1` with optional convergent fields `syncSince`, `trashedMaterials`, `tombstones`, `conflictMutedPairs`, `dupOk`, `taskMeta`, `revision`, `proposed_category`, `deleted_at`, `confirmed_at`).
- Existing diverged workspaces (Mac local + Cloud + Windows) converge cleanly on first sync with an inspectable diff summary.
