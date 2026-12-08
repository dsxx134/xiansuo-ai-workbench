import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'read_knowledge_file',
  title: 'Read a knowledge file',
  description: 'Read the full text of one knowledge-base file.',
  inputSchema: { id: z.string().uuid().describe('File id from list_knowledge or search_knowledge.') },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'read_knowledge_file', (caller, api) => api.agentReadKnowledge(caller, input.id)),
});
