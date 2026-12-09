import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { DATETIME_RE, HORIZONS, PRIORITIES } from '../../task-tree';
import { withCaller } from '../run';

export default defineTool({
  name: 'create_task',
  title: 'Create a task for the owner to confirm',
  description: 'Add a new task to the owner\'s task list (optionally linking a parent_id and schedule start_at/due_date). It does not start: the owner must open the workbench, confirm the understanding and the SOP/Skill, and approve each step there.',
  inputSchema: {
    request: z.string().min(1).max(20000).describe('What should be done, in plain language, as the owner would say it.'),
    parent_id: z.string().uuid().optional().describe('Optional parent task UUID (L1 parent) validated against ownership, cycle, and max depth.'),
    start_at: z.string().regex(DATETIME_RE).optional().describe('Optional scheduled start date/time (YYYY-MM-DD or YYYY-MM-DDTHH:MM).'),
    due_date: z.string().regex(DATETIME_RE).optional().describe('Optional scheduled due date/time (YYYY-MM-DD or YYYY-MM-DDTHH:MM).'),
    project: z.string().max(40).optional().describe('Optional project name.'),
    priority: z.enum(PRIORITIES).optional().describe('Optional priority (high/medium/low).'),
    horizon: z.enum(HORIZONS).optional().describe('Optional horizon (short/long).'),
    fan_out_origin: z.object({
      source_task_id: z.string().uuid(),
      source_step_id: z.string().min(1).max(80),
      source_item_id: z.string().min(1).max(80),
    }).optional().describe('Optional L1→L2 fan-out provenance for idempotent deduplication across clients.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'create_task', (caller, api) => api.agentCreateTask(caller, input)),
});
