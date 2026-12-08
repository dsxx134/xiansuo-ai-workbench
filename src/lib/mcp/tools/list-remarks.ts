import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_owner_remarks',
  title: 'List what the owner said in tasks',
  description: 'List the owner\'s own words inside tasks (read-only), in order, with context: which task and step, which AI question it answered, which earlier remark it follows (parent_id forms a thread), and whether it has been sorted into a tuning note. Use it to see what the owner already answered before asking again, and to understand a tuning note\'s background. Cannot edit or delete anything.',
  inputSchema: {
    task_id: z.string().uuid().optional().describe('Only remarks from this task.'),
    kind: z.enum(['answer', 'supplement', 'redo', 'input', 'edit', 'chat']).optional().describe('answer = reply to an AI question, redo = redo instruction, supplement = extra note, input = material given before a step.'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_owner_remarks', (caller, api) => api.agentListRemarks(caller, { ...(input.task_id ? { taskId: input.task_id } : {}), ...(input.kind ? { kind: input.kind } : {}) })),
});
