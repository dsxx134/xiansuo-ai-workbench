import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { ITEM_IMAGE_LIMIT, itemImageSchema } from '@/lib/workbench-engine';
import { withCaller } from '../run';

export default defineTool({
  name: 'submit_step_output',
  title: 'Submit output for a claimed step',
  description: 'Submit structured deliverables (with optional compressed card images such as real screenshots or generated mindmaps) for a step claimed with claim_task_step. Validated by the shared workbench validator; never confirms risky/owner-approval steps.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id.'),
    revision: z.number().int().nonnegative().describe('Task revision returned by claim_task_step.'),
    step_id: z.string().min(1).max(80).describe('Claimed step id.'),
    title: z.string().min(1).max(300).describe('Output title.'),
    summary: z.string().max(1000).default('').describe('One concise sentence (<=60 chars preferred) stating what was delivered; avoid boilerplate disclaimers.'),
    items: z
      .array(
        z.object({
          title: z.string().min(1).max(300),
          body: z.string().min(1).max(60000),
          materialIds: z.array(z.string().uuid()).max(20).optional(),
          images: z
            .array(itemImageSchema)
            .max(ITEM_IMAGE_LIMIT)
            .optional()
            .describe('Optional compressed images to attach directly to this card (data:image/png|jpeg|webp|gif;base64,..., <= 110000 chars each, max 9).'),
        }),
      )
      .min(1)
      .max(40)
      .describe('One card per deliverable object; lead directly with usable deliverable body without boilerplate report shells or standalone all-pass compliance audit cards.'),
    questions: z.array(z.string().max(500)).max(20).default([]).describe('Up to 3 critical missing-fact questions for the owner.'),
    agent_name: z.string().max(120).optional().describe('Optional external agent name recorded in step calls.'),
    connector_calls: z
      .array(
        z.object({
          name: z.string().min(1).max(120),
          ok: z.boolean().default(true),
          chars: z.number().int().nonnegative().default(0),
        }),
      )
      .max(6)
      .default([])
      .describe('Optional read-only connector/tool invocations performed for this step.'),
    bypassed_paths: z
      .array(z.string().min(1).max(200))
      .max(8)
      .optional()
      .describe('Optional fallback paths or alternative capabilities used to bypass L1 tool/path obstacles during this step.'),
    self_check_rounds: z
      .number()
      .int()
      .min(0)
      .max(5)
      .optional()
      .describe('Optional number of internal self-check revision rounds completed against step acceptance criteria before submitting.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'submit_step_output', (caller, api) =>
      api.agentSubmitStepOutput(caller, {
        taskId: input.task_id,
        revision: input.revision,
        stepId: input.step_id,
        title: input.title,
        summary: input.summary,
        items: input.items,
        questions: input.questions,
        ...(input.agent_name ? { agentName: input.agent_name } : {}),
        ...(input.connector_calls.length ? { connectorCalls: input.connector_calls } : {}),
        ...(input.bypassed_paths !== undefined ? { bypassedPaths: input.bypassed_paths } : {}),
        ...(input.self_check_rounds !== undefined ? { selfCheckRounds: input.self_check_rounds } : {}),
      }),
    ),
});
