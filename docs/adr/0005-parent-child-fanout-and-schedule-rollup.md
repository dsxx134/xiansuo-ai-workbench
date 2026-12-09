# ADR 0005: 两层父子任务扇出派发与今日待开工状态联动

- **Status**: Accepted (2026-12-09)
- **Context**: In real weekly workflows such as short-video production, a single batch planning effort produces multiple discrete deliverables (e.g., 4–5 weekly topics with publish dates), each requiring its own serial multi-step production SOP (reference lookup → script rewrite with Skill → voiceover → avatar/shoot → B-roll → edit & publish). Previously, `parentId` existed only as a display-layer layout field (`task-tree.ts`), leaving `workbench-engine.ts` blind to parent-child flow, forcing manual subtask splitting, and causing today's unstarted scheduled tasks to be overlooked inside weekly buckets.

## Decision

1. **Two-Tier Execution Backbone (`L1 批次母任务 → L2 单件子任务 → SOP / Skill 分层执行`)**:
   - Standardize complex batch-to-deliverable workflows into two task tiers: L1 runs a batch/strategy **业务 SOP** (1 input → N structured cards), and each L2 handles one deliverable—binding a multi-step **业务 SOP** when the deliverable spans multiple stages/tools (e.g., 6-step short-video production), or directly executing via **1–N reusable Skills** (`sopSource: 'skill'`) when the task is a single-capability deliverable (e.g., client self-intro, sales pitch review, quote lock) without forcing creation of a fake single-task SOP.
   - Generalized naming & multi-Skill extraction: AI-proposed SOP names must strip one-off dates, person names, and round numbers; individual steps support attaching 1–N Skills (backward-compatible with legacy single `skill`) and proposing 0/1/multiple reusable Skills for owner approval.
   - Serial steps sharing one deliverable context (e.g., script → voiceover → B-roll → edit) stay as steps inside an L2 task rather than splitting into L3 child cards.
2. **Declarative Step-Level Fan-Out (`子任务扇出`, Human-Confirmed, Zero Schema Migration)**:
   - A **业务 SOP** step may declare optional fan-out metadata (`fanOut`: target child SOP or target Skills, title/schedule field mapping, and default inheritance of project/priority) stored inside existing step JSON and layout metadata without adding SQL tables.
   - When the owner confirms that L1 step, each selected structured output card spawns a pending-confirmation **单件子任务（L2）** linked via `parentId`, pre-seeded with the card's body, source material refs, editable extracted schedule date (parsed strictly from card title prefix or explicit publish-date label, never arbitrary historical dates in body), and target child SOP or Skill(s).
   - Fan-out never bypasses human confirmation or auto-starts model execution; batch-confirm inside L1 only starts L2 tasks that have no pending questions or risky first steps, leaving incomplete ones highlighted for individual input.
3. **Today-Due Surfacing & Parent-Child Rollup (`今日待开工提醒`)**:
   - Any task scheduled for today or overdue that has not actually started execution (`stage === 'confirm'`, or explicitly set to `backlog`/`todo`, excluding terminal tasks) surfaces in a compact collapsible single-line capsule on Home and a collapsible bar at the top of Task List, preventing collision with auto-promoted `in_progress` display status.
   - Once any L2 child enters active progress, its L1 parent derives/reflects active status; once all L2 children reach terminal states, the workbench prompts the owner to either continue remaining L1 steps (e.g., wrap-up/retro) or confirm closing L1 rather than auto-completing it silently.

## Considered Options

- **Monolithic single task for all N deliverables (N × 6 steps in one card)**: Rejected because context bloats across unrelated deliverables, one stalled item blocks the batch, and per-item scheduling is impossible.
- **Auto-starting fanned-out L2 tasks immediately upon L1 confirmation**: Rejected because it violates the workbench's human confirmation and spend-control boundaries.
- **Splitting serial single-deliverable steps into L3 child task cards**: Rejected because serial production steps share one tight script/asset context and belong inside one L2 SOP's step flow.

## Consequences

- `parentId` evolves from pure display grouping into a lightweight cross-task workflow link while preserving backwards compatibility with existing non-hierarchical tasks.
- External MCP agents gain explicit read/create support for `parentId` and schedule metadata so automated triage/fan-out stays lossless across local, cloud, and agent surfaces.
