import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_knowledge',
  title: 'List knowledge base files',
  description: 'List the owner\'s knowledge base files (including uploaded source documents, product posters, business info, client files, and archived outputs) with ids, titles, folders, original source filenames, and character counts.',
  inputSchema: {
    folder: z.string().max(130).optional().describe('Optional folder/category filter.'),
    kind: z.enum(['knowledge', 'business', 'client']).optional().describe('Optional material kind filter: knowledge, business, or client.'),
    limit: z.number().int().min(1).max(100).default(50).describe('Max items to return (default 50, max 100).'),
    offset: z.number().int().min(0).default(0).describe('Pagination offset (default 0).'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_knowledge', (caller, api) => api.agentListKnowledge(caller, input)),
});
