import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'claim_task_understanding',
  title: 'Claim task understanding',
  description: 'Claim the understanding stage of a confirming task so this external agent can analyze the request, match an SOP, and return context for submit_task_understanding.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id from list_tasks or get_task.'),
    revision: z.number().int().nonnegative().describe('Current task revision from get_task.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'claim_task_understanding', (caller, api) =>
      api.agentClaimUnderstanding(caller, { taskId: input.task_id, revision: input.revision }),
    ),
});
