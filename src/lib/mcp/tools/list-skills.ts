import { defineTool } from '@lovable.dev/mcp-js';
import { withCaller } from '../run';

export default defineTool({
  name: 'list_skills',
  title: 'List skills',
  description: 'List the owner\'s skills (read-only): skills saved in the account, plus, in the local edition, the skill folders connected to the workbench. Returns names and descriptions only. Cannot run any skill script.',
  inputSchema: {},
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) => withCaller(ctx, 'list_skills', (caller, api) => api.agentListSkills(caller)),
});
