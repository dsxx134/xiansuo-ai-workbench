import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'get_sop',
  title: 'Get an SOP',
  description: 'Read one SOP: its purpose and the steps of its current version.',
  inputSchema: { id: z.string().uuid().describe('SOP id from list_sops.') },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'get_sop', (caller, api) => api.agentGetSop(caller, input.id)),
});
