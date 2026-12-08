import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'get_task_chat',
  title: 'Get task chat history',
  description: 'Read the chat conversation messages inside one task (read-only).',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id from list_tasks.'),
    limit: z.number().int().min(1).max(100).default(50).describe('Max messages to return (default 50, max 100).'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'get_task_chat', (caller, api) => api.agentGetTaskChat(caller, input.task_id, input.limit)),
});
