import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'create_knowledge_file',
  title: 'Create a knowledge base text file',
  description: 'Create a new text document in the owner\'s knowledge base (also creates the folder entry if needed). Never touches local disk source files.',
  inputSchema: {
    title: z.string().min(1).max(120).describe('Document title.'),
    content: z.string().min(1).max(40000).describe('Document text content (max 40000 chars).'),
    kind: z.enum(['knowledge', 'business', 'client']).default('knowledge').describe('Material kind: knowledge (default), business (owner business info), or client (anonymized client case).'),
    category: z.string().max(130).default('').describe('Folder path such as "我的业务/产品" (up to 4 levels separated by /).'),
    source: z.string().max(200).optional().describe('Optional source label.'),
    path: z.string().max(300).optional().describe('Optional virtual file path.'),
    force_new: z.boolean().optional().describe('Set true only when intentionally creating a separate branch instead of updating an existing matching document.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'create_knowledge_file', (caller, api) =>
      api.agentCreateKnowledge(caller, {
        title: input.title,
        content: input.content,
        kind: input.kind,
        category: input.category,
        ...(input.source ? { source: input.source } : {}),
        ...(input.path ? { path: input.path } : {}),
        ...(input.force_new ? { force_new: true } : {}),
      }),
    ),
});
