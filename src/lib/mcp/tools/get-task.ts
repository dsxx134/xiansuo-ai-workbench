import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'get_task',
  title: 'Get a task',
  description: 'Read one task: the request, its SOP steps and progress, and the outputs produced so far.',
  inputSchema: { id: z.string().uuid().describe('Task id from list_tasks.') },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'get_task', (caller, api) => api.agentGetTask(caller, input.id)),
});
