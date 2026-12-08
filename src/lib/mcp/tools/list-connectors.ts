import { defineTool } from '@lovable.dev/mcp-js';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_connectors',
  title: 'List connectors',
  description: 'List the command-line connectors the workbench knows (for example Feishu) and the actions each one opens, with their risk level. Read-only: this tool cannot run any connector action, and it returns no credentials or connection state.',
  inputSchema: {},
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_connectors', (caller, api) => api.agentListConnectors(caller)),
});
