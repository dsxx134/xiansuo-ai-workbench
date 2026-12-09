import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'submit_step_output',
  title: 'Submit output for a claimed step',
  description: 'Submit structured deliverables for a step claimed with claim_task_step. Validated by the shared workbench validator; never confirms risky/owner-approval steps.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id.'),
    revision: z.number().int().nonnegative().describe('Task revision returned by claim_task_step.'),
    step_id: z.string().min(1).max(80).describe('Claimed step id.'),
    title: z.string().min(1).max(300).describe('Output title.'),
    summary: z.string().max(1000).default('').describe('Brief 1-3 sentence summary and shared rules.'),
    items: z
      .array(
        z.object({
          title: z.string().min(1).max(300),
          body: z.string().min(1).max(60000),
          materialIds: z.array(z.string().uuid()).max(20).optional(),
        }),
      )
      .min(1)
      .max(40)
      .describe('One card per deliverable object; each must have non-empty body.'),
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
      }),
    ),
});
