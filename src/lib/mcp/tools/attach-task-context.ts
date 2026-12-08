import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'attach_task_context',
  title: 'Attach materials or note to a running task',
  description: 'Attach existing knowledge-base files or a supplementary note to a running/waiting task.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id.'),
    revision: z.number().int().nonnegative().describe('Current task revision from get_task.'),
    material_ids: z.array(z.string().uuid()).max(100).default([]).describe('Knowledge/material ids to attach.'),
    note: z.string().max(2000).default('').describe('Supplementary note to attach.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'attach_task_context', (caller, api) =>
      api.agentAttachTaskContext(caller, {
        taskId: input.task_id,
        revision: input.revision,
        materialIds: input.material_ids,
        note: input.note,
      }),
    ),
});
