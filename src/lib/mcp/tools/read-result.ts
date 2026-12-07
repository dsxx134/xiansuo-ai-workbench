import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'read_result',
  title: 'Read a result',
  description: 'Read the full text of one result.',
  inputSchema: { id: z.string().uuid().describe('Result id from list_results.') },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'read_result', (caller, api) => api.agentReadResult(caller, input.id)),
});
