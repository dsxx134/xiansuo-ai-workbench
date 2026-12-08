import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'delete_knowledge_file',
  title: 'Move knowledge files to recycle bin',
  description: 'Move one or more knowledge-base files to the owner\'s recycle bin (soft delete, recoverable by the owner in the workbench; never permanently destroys data or touches local disk files).',
  inputSchema: { ids: z.array(z.string().uuid()).min(1).max(100).describe('Knowledge file ids from list_knowledge or search_knowledge to move into the recycle bin.') },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'delete_knowledge_file', (caller, api) => api.agentTrashKnowledge(caller, input.ids)),
});