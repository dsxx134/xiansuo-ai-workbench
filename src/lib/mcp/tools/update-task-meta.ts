import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { DATETIME_RE, HORIZONS, PRIORITIES, WORKFLOW_STATUSES } from '../../task-tree';
import { withCaller } from '../run';

export default defineTool({
  name: 'update_task_meta',
  title: 'Update task board workflow status, schedule, or grouping',
  description:
    'Update non-destructive board tracking metadata on an existing task: title (auto-normalized to MM-DD｜主题 / MM-DD周｜主题 / clean long-term title), 7-state workflow_status (backlog/todo/in_progress/testing/review/done/canceled, or null to reset to auto), project, priority, horizon, parent_id, start_at, due_date (hourly timeboxing: atomic tasks use paired YYYY-MM-DDTHH:00 within 1-2h and <=3h max, staggered across 09-12 / 14-18 / 19-23 with no same-day overlap; L1 parents may span children), plus optional progress/delivery note. Automatically snapshots a restorable layout backup and never alters SOP execution state or confirms owner steps.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id from list_tasks.'),
    title: z.string().min(1).max(80).optional().describe('Optional updated task title (automatically normalized to the unified workbench naming contract: MM-DD｜主题 for dated tasks, MM-DD周｜主题 for weekly tasks, no relative dates or newlines).'),
    workflow_status: z
      .enum(WORKFLOW_STATUSES)
      .nullable()
      .optional()
      .describe('7-state board workflow status: backlog, todo, in_progress, testing, review, done, canceled, or null to restore auto-derived status.'),
    project: z.string().max(60).optional().describe('Optional project/category name.'),
    priority: z.enum(PRIORITIES).optional().describe('Optional priority: high, medium, or low.'),
    horizon: z.enum(HORIZONS).optional().describe('Optional horizon: short or long.'),
    parent_id: z.string().uuid().nullable().optional().describe('Optional parent task id, or null to detach.'),
    start_at: z.string().regex(DATETIME_RE).nullable().optional().describe('Optional start date/time (prefer exact hour YYYY-MM-DDTHH:00 within 09:00-23:00, paired with due_date within 1-3h for atomic tasks), or null to clear.'),
    due_date: z.string().regex(DATETIME_RE).nullable().optional().describe('Optional due date/time (prefer exact hour YYYY-MM-DDTHH:00 within 1-3h after start_at for atomic tasks; avoid blanket 09:00-23:00), or null to clear.'),
    note: z.string().max(2000).optional().describe('Optional brief progress or delivery note appended to the task context.'),
    material_ids: z.array(z.string().uuid()).max(20).optional().describe('Optional material ids to attach alongside the update.'),
    auto_activate: z
      .boolean()
      .optional()
      .describe('Optional scheduled auto-activation toggle (opt-in; only allows read-only/draft work steps at start_at and never bypasses owner confirmation or risky publish/contact/spend gates).'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'update_task_meta', async (caller, api) => {
      const { auto_activate, ...metaInput } = input;
      const res = await api.agentUpdateTaskMeta(caller, metaInput);
      if (auto_activate !== undefined) {
        const { setTaskAutoActivate } = await import('../../bridge.server');
        const autoRes = await setTaskAutoActivate(caller, {
          taskId: input.task_id,
          enabled: auto_activate,
        });
        return {
          ...res,
          auto_activate: autoRes.autoActivate.enabled,
          changed: res.changed || autoRes.changed,
        };
      }
      return res;
    }),
});
