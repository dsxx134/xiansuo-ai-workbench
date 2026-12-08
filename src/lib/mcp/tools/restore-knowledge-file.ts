import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'restore_knowledge_file',
  title: 'Restore knowledge files from recycle bin',
  description: 'Restore one or more soft-deleted knowledge base files from the recycle bin back to active status.',
  inputSchema: {
    ids: z.array(z.string().uuid()).min(1).max(100).describe('Knowledge file ids from list_knowledge_trash to restore.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'restore_knowledge_file', (caller, api) => api.agentRestoreKnowledge(caller, input.ids)),
});
