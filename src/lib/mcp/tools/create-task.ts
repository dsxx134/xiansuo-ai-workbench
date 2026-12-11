import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { DATETIME_RE, HORIZONS, PRIORITIES } from '../../task-tree';
import { withCaller } from '../run';

export default defineTool({
  name: 'create_task',
  title: 'Create a task for the owner to confirm',
  description: 'Add a new task to the owner\'s task list (optionally linking a parent_id and hourly start_at/due_date). Task titles are automatically normalized to the unified naming contract (MM-DD｜主题 for daily tasks, MM-DD周｜主题 for weekly tasks, clean title without relative dates like 今天/本周). Hourly timeboxing rule: atomic execution tasks MUST use paired YYYY-MM-DDTHH:00 start_at & due_date within 1-2h (max 3h); never assign blanket all-day 09:00-23:00 or 09:00-18:00 to a single atomic task (split into morning 09-12 / afternoon 14-18 / evening 19-23 blocks or L2 children under an L1 parent). It does not start: the owner must open the workbench, confirm the understanding and the SOP/Skill, and approve each step there.',
  inputSchema: {
    request: z.string().min(1).max(20000).describe('What should be done, in plain language, as the owner would say it.'),
    title: z.string().min(1).max(80).optional().describe('Optional concise title following MM-DD｜主题 (dated), MM-DD周｜主题 (weekly), or clean topic (long-term). Relative time words are auto-converted.'),
    parent_id: z.string().uuid().optional().describe('Optional parent task UUID (L1 parent) validated against ownership, cycle, and max depth.'),
    start_at: z.string().regex(DATETIME_RE).optional().describe('Optional scheduled start date/time. Prefer exact hour YYYY-MM-DDTHH:00 (within 09:00-23:00 active window; pair with due_date within 1-3h for atomic tasks).'),
    due_date: z.string().regex(DATETIME_RE).optional().describe('Optional scheduled due date/time. Prefer exact hour YYYY-MM-DDTHH:00 (within 1-3h after start_at for atomic tasks; never blanket 09:00-23:00 on atomic cards).'),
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
