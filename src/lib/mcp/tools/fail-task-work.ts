import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'fail_task_work',
  title: 'Release claimed step or understanding on failure',
  description: 'Mark a claimed understanding or step as failed and pause the task so the owner can review or retry in the workbench.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id.'),
    revision: z.number().int().nonnegative().describe('Current task revision.'),
    message: z.string().min(1).max(500).describe('Clear reason why the claimed work could not be completed.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'fail_task_work', (caller, api) =>
      api.agentFailTaskWork(caller, { taskId: input.task_id, revision: input.revision, message: input.message }),
    ),
});
