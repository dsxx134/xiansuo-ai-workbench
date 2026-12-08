import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_knowledge_trash',
  title: 'List knowledge base recycle bin',
  description: 'List knowledge base files currently in the recycle bin (soft-deleted, recoverable).',
  inputSchema: {
    limit: z.number().int().min(1).max(100).default(50).describe('Max items to return (default 50, max 100).'),
    offset: z.number().int().min(0).default(0).describe('Pagination offset (default 0).'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_knowledge_trash', (caller, api) => api.agentListKnowledgeTrash(caller, input)),
});
