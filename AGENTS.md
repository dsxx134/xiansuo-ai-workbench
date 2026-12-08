<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

## Workbench architecture
- SOP steps, not AI wording, are truth (`sop-match.ts`).
- Local mode trusts loopback only (`localRequestAllowed`).
- Layering: the base (understand → confirm → run steps → human decisions → results, plus reusable materials) knows no specific playbook; a playbook/SOP is data (`builtin-playbooks.ts` or owner tables). Never hard-code one scenario into the engine, routes or navigation — the owner wants many SOPs on one base.
- Preserve TanStack Start's pinned versions and file routes; imported source is adapted to this runtime rather than replacing its entry points.
- `workbench-engine.ts` owns pure task transitions over generic steps/outputs/decisions; server mutations apply them with revision checks so multiple views cannot silently overwrite progress.
- Browser-submitted actions use `userActionSchema`; AI-result actions (`claim`, `understood`, `output`, `fail`) are applied only by server AI routes, so output is never presented as AI work unless the model produced it.
- AI steps are claimed first; failures pause the task and are never auto-retried (no duplicate spend), except one format repair in `model-harness.ts`.
- All model calls go through `askJson` (`model.server.ts`); env `LLM_*` = owner's DeepSeek relay, preview too.
- Shell images: `public/`, no CDN.
- Store each task, result, material, workflow version, and event in owner-scoped Cloud tables; browser state is only transient UI state. Imports keep parsed text only, never file bytes.
- All private functions require generated Cloud auth middleware; streaming routes validate the caller separately and consume Gateway SDK streams exactly once.
- `mock/demo.ts` is the labeled sample; only `sample` tasks use it and their results are stored as samples.
- Keep workflow versions immutable (old step shapes parse with defaults); publish or rollback affects future tasks, and publish/contact/spend confirmation cannot be disabled by configuration.
- Mask client names at display time only (store `mask`).
- Use `useWebMCP` only in the page exposing the matching controls, share parameter-based mutations, and never expose approval or consequential actions through browser tools.
- GitHub updates: pull private repo on demand; push to a feature branch/PR only when the owner explicitly asks to push (never auto-sync, never push main directly).
- A SOP is drafted (pasted flow, finished task, or reference draft), reviewed step by step by the owner, trial-run, then fixed; only a version with a completed real run can be fixed (`cleanRuns`, enforced server-side) and any new version returns to trial. Built-in playbooks are unreviewed reference drafts, never presented as the owner's SOP.
- A step's `ask` makes the engine stop for human input before AI starts that step; `attach` adds materials or notes mid-task. Both are base capabilities, not SOP-specific code.
- Knowledge files (`kind = knowledge`) map one-to-one to paths in a local workspace folder; `knowledge.ts` owns the pure category/index rules and `local-workspace.ts` the browser file access. AI only writes `proposed_category`; categories change when the owner settles the proposal, and the only local write is `.xiansuo/knowledge-index.json`.
- The client receives only the opening text of knowledge files; full text stays server-side and is searched with `searchKnowledge`.
- Task grouping (project, priority, horizon) lives in columns outside task `state`/`revision`, with pure rules in `task-tree.ts`; reorganising never creates, deletes or edits tasks or results, so it cannot clash with execution progress.
- Every layout change goes through one server path that snapshots the previous layout first (backups are restorable); the client queues layout saves so rapid changes apply in order.
- Chat placement is per page, by owner decision: the task page is one flow with a floating dock (steps fold, decision card, chat box); SOP drafting chat lives in the SOP page (`SopChat`); the knowledge page has a right-side panel (`KnowledgeChat`, sheet on narrow screens). Never more than three columns. The assistant route only returns proposals; a proposal takes effect solely through a user-confirmed server function (knowledge proposals stay in `proposed_category`, SOP proposals become a new trial version).
- Chat history is one owner-scoped thread shared across boards so context carries over; results have no board of their own and are reached through their task.
- A real task starts only when it references the owner's own SOP with no unsaved step edits (`sopDirty`); only server `adoptSop` clears it, and it checks `similarSops` before creating — one reusable SOP per kind of work.
- Step output = `items` (one object, one card, one result row); `content` is derived; confirmed outputs are also filed to the step's `outputPath` in the knowledge base, best-effort.
- Per-step material picks stay in task state (`stepMaterials`), not the SOP; empty knowledge folders live in `settings.kb.folders`.
- Store: `panel` = right panel, `returnTo` = way back.
- Run mode = `AUTH_MODE` + `VITE_AUTH_MODE` (`cloud` | `wechat` | `local`); only `resolveCaller` decides the caller, and server functions use `requireUser`.
- Outside `cloud`, data goes through `selfhost-db.server.ts` (role switch per transaction keeps row-level isolation); add a query shape there and in its test before using it.
- Schema: every change goes in both `drizzle/migrations` (Cloud line) and `electron/sql` (self-host line, the only one `selfhost-migrate.mjs` runs; numbering differs, never rename applied files); `selfhost/schema.sql` only adds what plain PostgreSQL lacks.
- Logs: `log()`, one JSON line, no content or secrets; new events → `operations.md`.
- Machine addresses: memory only.
- Multi-table deletes: atomic owner-scoped SQL functions.
- `OutputItem.original` = AI draft before human edit.
- `held` output = gaps awaiting owner.
- New state/action → `engine-matrix.test.ts`; `regress.sh` gates releases.
- Production: private-repo commits via deploy scripts tracked in `scripts/deploy/` only (host paths, service names, domains and `VITE_PUBLIC_URL` live in host-local `env/build.env`, never in git).
- External agents: `/mcp` (`src/lib/mcp/`), `agentCaller`; tools never confirm (`ax-design.md`).
- **Unified supplement composer**: All user supplement / question-answering / single-card revise inputs reuse `src/components/workbench/SupplementComposer.tsx` so text, knowledge-base citations (`materialIds`), and compressed image attachments (`images`) stay consistent across task confirmation, decision boxes, and card edits.
- Tuning notes = `workbench_memories` rows with `target`/`task_id`/`said` (`tuning.ts`); AI writes `pending` only (`/api/tune`); owner applies.
- `back` reopens only the step right before the current one.
- Knowledge conflicts: pure rules in `knowledge-conflict.ts`, stored in `settings.kb.conflicts`; the model only points at two quotes, a conflict counts only if both quotes exist in the files, and which side wins is set only by the owner (`settleKnowledgeConflict`); each file is checked once per change, never auto-retried.
- Understanding picks an existing own SOP as-is (`keepOwn`); it never proposes a new version at that step.
- Source marks: `Understanding.refs` / `OutputItem.refs` hold only material ids the server actually sent to the model.
- Owner remarks, question gate, per-step tuning, drafts: see `src/lib/AGENTS.md`.
