import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_sops',
  title: 'List SOPs',
  description: 'List the owner\'s business SOPs (standard procedures) with status: trial or fixed.',
  inputSchema: {},
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_sops', (caller, api) => api.agentListSops(caller)),
});
