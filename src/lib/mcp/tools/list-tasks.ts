import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_tasks',
  title: 'List tasks',
  description: 'List the owner\'s tasks in the workbench, newest first, with status and what each one is waiting for.',
  inputSchema: {
    limit: z.number().int().min(1).max(50).default(20).describe('How many tasks to return.'),
    offset: z.number().int().min(0).default(0).describe('Pagination offset (default 0).'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_tasks', (caller, api) => api.agentListTasks(caller, { limit: input.limit, offset: input.offset })),
});
