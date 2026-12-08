import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_results',
  title: 'List results',
  description: 'List finished outputs (results), optionally only those of one task.',
  inputSchema: {
    task_id: z.string().uuid().optional().describe('Only results of this task.'),
    limit: z.number().int().min(1).max(50).default(20).describe('How many results to return.'),
    offset: z.number().int().min(0).default(0).describe('Pagination offset (default 0).'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_results', (caller, api) => api.agentListResults(caller, input.task_id, input.limit, input.offset)),
});
