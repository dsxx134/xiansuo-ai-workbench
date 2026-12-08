import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'update_draft_item',
  title: 'Edit an unconfirmed output card',
  description: 'Revise one card inside an unconfirmed step output (preserving the original AI draft for comparison). Cannot modify already confirmed steps.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id.'),
    revision: z.number().int().nonnegative().describe('Current task revision from get_task.'),
    step_id: z.string().min(1).max(80).describe('Unconfirmed step id.'),
    item_id: z.string().min(1).max(80).describe('Card item id from get_task outputs.'),
    body: z.string().min(1).max(60000).describe('Updated plain-text card body.'),
    title: z.string().min(1).max(300).optional().describe('Optional updated card title.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'update_draft_item', (caller, api) =>
      api.agentUpdateDraftItem(caller, {
        taskId: input.task_id,
        revision: input.revision,
        stepId: input.step_id,
        itemId: input.item_id,
        body: input.body,
        ...(input.title ? { title: input.title } : {}),
      }),
    ),
});
