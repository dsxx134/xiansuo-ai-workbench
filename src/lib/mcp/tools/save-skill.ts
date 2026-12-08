import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'save_skill',
  title: 'Create or update a saved skill',
  description: 'Create or update an account-saved skill text specification (never touches local filesystem skill directories).',
  inputSchema: {
    id: z.string().uuid().optional().describe('Existing saved skill id to update; omit to create a new saved skill.'),
    name: z.string().max(120).default('').describe('Skill name (auto-extracted from frontmatter if omitted).'),
    content: z.string().min(1).max(262144).describe('Full skill Markdown/text instruction.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'save_skill', (caller, api) =>
      api.agentSaveSkill(caller, {
        ...(input.id ? { id: input.id } : {}),
        name: input.name,
        content: input.content,
      }),
    ),
});
