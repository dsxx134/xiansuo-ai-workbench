import { defineTool } from '@lovable.dev/mcp-js';
import { withCaller } from '../run';
import { workbenchDeltaInputFields } from '../../workbench-delta';

export default defineTool({
  name: 'sync_workbench_delta',
  title: 'Sync incremental business knowledge, tuning notes, and task updates in one call',
  description:
    'Preferred single-call writeback tool whenever the owner gives incremental business facts, style/rule corrections, exemplary patterns, or task status/schedule/context updates. Batch-applies knowledge_updates (create/append/replace), tuning_notes (always pending for owner confirmation), and task_updates (create/attach/update including workflow_status), and returns a ready-to-paste 工作台同步回执.',
  inputSchema: workbenchDeltaInputFields,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'sync_workbench_delta', (caller, api) => api.agentSyncWorkbenchDelta(caller, input)),
});
