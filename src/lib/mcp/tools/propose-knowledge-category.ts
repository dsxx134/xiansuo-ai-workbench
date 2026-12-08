import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'propose_knowledge_category',
  title: 'Propose knowledge base category changes',
  description: 'Write proposed_category suggestions for knowledge base files. Does NOT change confirmed categories until the owner settles the proposal in the workbench.',
  inputSchema: {
    changes: z
      .array(
        z.object({
          id: z.string().uuid().describe('Knowledge file id.'),
          category: z.string().min(1).max(130).describe('Proposed folder category path.'),
        }),
      )
      .min(1)
      .max(100)
      .describe('List of proposed folder assignments.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'propose_knowledge_category', (caller, api) => api.agentProposeKnowledgeCategory(caller, input.changes)),
});
