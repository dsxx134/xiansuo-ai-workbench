import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'search_knowledge',
  title: 'Search the knowledge base',
  description: 'Search the owner\'s knowledge base (business materials, client files, archived outputs) by keyword; returns matching files with a snippet.',
  inputSchema: { query: z.string().min(2).max(60).describe('Keyword to look for in titles, paths and text.') },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'search_knowledge', (caller, api) => api.agentSearchKnowledge(caller, input.query)),
});
