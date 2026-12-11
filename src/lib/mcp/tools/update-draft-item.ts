import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { ITEM_IMAGE_LIMIT, itemImageSchema } from '@/lib/workbench-engine';
import { withCaller } from '../run';

export default defineTool({
  name: 'update_draft_item',
  title: 'Edit an unconfirmed output card',
  description: 'Revise one card (body, title, and/or attached compressed images) inside an unconfirmed step output (preserving the original AI draft for comparison). Cannot modify already confirmed steps.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id.'),
    revision: z.number().int().nonnegative().describe('Current task revision from get_task.'),
    step_id: z.string().min(1).max(80).describe('Unconfirmed step id.'),
    item_id: z.string().min(1).max(80).describe('Card item id from get_task outputs.'),
    body: z.string().min(1).max(60000).describe('Updated plain-text card body.'),
    title: z.string().min(1).max(300).optional().describe('Optional updated card title.'),
    images: z
      .array(itemImageSchema)
      .max(ITEM_IMAGE_LIMIT)
      .optional()
      .describe('Optional replacement image list for this card (compressed data:image/...;base64,..., <= 110000 chars each, max 9; empty array clears images).'),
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
        ...(input.images !== undefined ? { images: input.images } : {}),
      }),
    ),
});
