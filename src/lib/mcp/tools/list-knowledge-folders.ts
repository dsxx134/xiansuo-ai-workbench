import { defineTool } from '@lovable.dev/mcp-js';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_knowledge_folders',
  title: 'List knowledge base folders',
  description: 'List all knowledge base folder paths (preset, existing files, and empty custom folders).',
  inputSchema: {},
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (_input, ctx) => withCaller(ctx, 'list_knowledge_folders', (caller, api) => api.agentListKnowledgeFolders(caller)),
});
