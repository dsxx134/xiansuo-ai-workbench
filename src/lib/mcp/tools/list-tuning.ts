import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_tuning_notes',
  title: 'List tuning notes',
  description: 'List the owner\'s tuning notes and writing preferences (read-only): what the owner said while working on tasks, the rule it was distilled into, where it belongs (preference, sop, knowledge or skill) and whether the owner has confirmed it. Read this before proposing changes to an SOP or skill. Cannot confirm, edit or delete a note; only the owner can.',
  inputSchema: {
    status: z.enum(['pending', 'confirmed', 'adopted', 'dismissed']).optional().describe('Filter by status: pending = waiting for the owner, confirmed = in effect, adopted = written into its destination.'),
    target: z.enum(['preference', 'sop', 'knowledge', 'skill']).optional().describe('Filter by where the note belongs.'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_tuning_notes', (caller, api) => api.agentListTuning(caller, { ...(input.status ? { status: input.status } : {}), ...(input.target ? { target: input.target } : {}) })),
});
