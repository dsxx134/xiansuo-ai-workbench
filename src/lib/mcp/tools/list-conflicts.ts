import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_knowledge_conflicts',
  title: 'List conflicts between knowledge files',
  description: 'List places where two of the owner\'s knowledge files say different things about the same fact (read-only): the two files, the exact quote from each, and whether the owner has already decided which one is right. Open conflicts are undecided: do not pick a side yourself, ask the owner. Cannot settle, edit or delete anything.',
  inputSchema: { status: z.enum(['open', 'resolved', 'all']).optional().describe('open = not decided yet (default), resolved = the owner has decided, all = both.') },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_knowledge_conflicts', (caller, api) => api.agentListConflicts(caller, { status: input.status ?? 'open' })),
});
