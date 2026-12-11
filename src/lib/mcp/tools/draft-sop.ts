import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { skillRefSchema } from '../../skills';
import { EXECUTION_STYLES, stepFanOutSchema, stepToolBindingSchema } from '../../workbench-engine';
import { withCaller } from '../run';

const sopStepSchema = z.object({
  id: z.string().min(1).max(80).optional(),
  title: z.string().min(1).max(120),
  detail: z.string().max(2000),
  goal: z.string().max(400).optional(),
  acceptance: z.array(z.string().min(1).max(200)).max(8).optional(),
  executionStyle: z.enum(EXECUTION_STYLES).optional(),
  kind: z.enum(['work', 'publish', 'contact', 'spend']).default('work'),
  requiresConfirmation: z.boolean().default(false),
  pauseOnQuestion: z.boolean().default(false),
  needs: z.array(z.enum(['business', 'client', 'knowledge'])).max(3).default([]),
  ask: z.string().max(500).default(''),
  output: z.enum(['文档', '表格', '内容', '客户资料']).default('文档'),
  outputName: z.string().max(120).default(''),
  outputPath: z.string().max(130).default(''),
  skill: skillRefSchema.nullable().optional(),
  skills: z.array(skillRefSchema).max(6).optional(),
  tools: z.array(stepToolBindingSchema).max(6).optional(),
  fanOut: stepFanOutSchema.nullable().optional(),
});

export default defineTool({
  name: 'draft_sop',
  title: 'Draft a new SOP or new SOP version',
  description: 'Create a new trial SOP or publish a new trial version of an existing SOP. Never sets status to fixed: only the owner can fix an SOP after at least one clean real run.',
  inputSchema: {
    playbook_id: z.string().uuid().optional().describe('Existing SOP id when creating a new version; omit to create a new SOP.'),
    revision: z.number().int().nonnegative().optional().describe('Current SOP revision from get_sop (required when playbook_id is set).'),
    title: z.string().min(1).max(120).describe('SOP title.'),
    purpose: z.string().max(500).default('').describe('When to use this SOP.'),
    note: z.string().min(1).max(2000).describe('Change note explaining this draft or version.'),
    allow_similar: z.boolean().default(false).describe('Set true only if explicitly creating a separate SOP despite similar existing SOPs.'),
    steps: z.array(sopStepSchema).min(1).max(20).describe('1-20 ordered workflow steps.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'draft_sop', (caller, api) =>
      api.agentDraftSop(caller, {
        ...(input.playbook_id ? { playbook_id: input.playbook_id } : {}),
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        title: input.title,
        purpose: input.purpose,
        note: input.note,
        allow_similar: input.allow_similar,
        steps: input.steps,
      }),
    ),
});
