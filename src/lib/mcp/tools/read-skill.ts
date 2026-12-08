import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'read_skill',
  title: 'Read a skill instruction',
  description: 'Read the full instruction content of a saved skill (by id) or a local-edition skill folder (by dir and name).',
  inputSchema: {
    id: z.string().uuid().optional().describe('Saved skill id from list_skills.'),
    dir: z.string().max(300).optional().describe('Local skill directory path from list_skills (local edition only).'),
    name: z.string().max(120).optional().describe('Local skill folder name inside dir (local edition only).'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'read_skill', (caller, api) =>
      api.agentReadSkill(caller, {
        ...(input.id ? { id: input.id } : {}),
        ...(input.dir ? { dir: input.dir } : {}),
        ...(input.name ? { name: input.name } : {}),
      }),
    ),
});
