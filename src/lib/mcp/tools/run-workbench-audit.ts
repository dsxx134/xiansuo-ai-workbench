import { defineTool } from '@lovable.dev/mcp-js';
import { withCaller } from '../run';

export default defineTool({
  name: 'run_workbench_audit',
  title: 'Run read-only 4-board workbench governance audit',
  description:
    'Scan all four boards (SOP, Skill, Knowledge/Preferences, Tasks) read-only and report misrouted SOP tunings, single-step SOPs that belong in Skill, instance-bound SOP names, broken skill references, knowledge version chains (newer vs superseded old drafts), parallel duplicate folders, root stray files, orphan task metadata, and stale task leases. Never mutates or deletes anything.',
  inputSchema: {},
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (_input, ctx) => withCaller(ctx, 'run_workbench_audit', (caller, api) => api.agentRunWorkbenchAudit(caller)),
});
