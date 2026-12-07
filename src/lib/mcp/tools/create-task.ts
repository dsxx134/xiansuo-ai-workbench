import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'create_task',
  title: 'Create a task for the owner to confirm',
  description: 'Add a new task to the owner\'s task list. It does not start: the owner must open the workbench, confirm the understanding and the SOP, and approve each step there.',
  inputSchema: { request: z.string().min(1).max(20000).describe('What should be done, in plain language, as the owner would say it.') },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'create_task', (caller, api) => api.agentCreateTask(caller, input.request)),
});
