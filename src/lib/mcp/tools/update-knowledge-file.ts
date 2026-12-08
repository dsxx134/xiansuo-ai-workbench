import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'update_knowledge_file',
  title: 'Update a knowledge base file',
  description: 'Update the title, folder category, or text content of an existing active knowledge base file.',
  inputSchema: {
    id: z.string().uuid().describe('File id from list_knowledge or search_knowledge.'),
    title: z.string().min(1).max(120).optional().describe('Updated document title.'),
    content: z.string().min(1).max(40000).optional().describe('Updated document text content.'),
    category: z.string().max(130).optional().describe('Updated folder path.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'update_knowledge_file', (caller, api) =>
      api.agentUpdateKnowledge(caller, {
        id: input.id,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
      }),
    ),
});
