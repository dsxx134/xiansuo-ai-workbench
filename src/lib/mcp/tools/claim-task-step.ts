import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'claim_task_step',
  title: 'Claim next pending task step',
  description: 'Claim the next runnable AI work step of a running task and receive all materials, preferences, rulings, previous outputs, and the output contract needed to execute it.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id from list_tasks or get_task.'),
    revision: z.number().int().nonnegative().describe('Current task revision from get_task.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'claim_task_step', (caller, api) =>
      api.agentClaimStep(caller, { taskId: input.task_id, revision: input.revision }),
    ),
});
