import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'find_knowledge_duplicates',
  title: 'Find duplicate knowledge base files',
  description: 'Scan the knowledge base for exact or similar duplicate files (read-only).',
  inputSchema: {
    ids: z.array(z.string().uuid()).max(50).optional().describe('Optional file ids to focus duplicate matching around.'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'find_knowledge_duplicates', (caller, api) => api.agentFindKnowledgeDuplicates(caller, input.ids)),
});
