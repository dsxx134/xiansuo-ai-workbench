import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { BLOCKER_TIERS } from '@/lib/goal-loop-contract';
import { withCaller } from '../run';

export default defineTool({
  name: 'fail_task_work',
  title: 'Release claimed step or understanding on failure',
  description:
    'Mark a claimed understanding or step as failed and pause the task for genuine L3 true_blocker cases (risky human redlines, missing auth/login, or exhausted fallback paths). L1 path_blocked and L2 quality_gap reports are rejected so the agent bypasses or self-revises instead of pausing.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id.'),
    revision: z.number().int().nonnegative().describe('Current task revision.'),
    message: z.string().min(1).max(500).describe('Clear reason why the claimed work could not be completed.'),
    blocker_tier: z
      .enum(BLOCKER_TIERS)
      .optional()
      .describe(
        'Optional 3-tier blocker classification: path_blocked (L1, rejected so agent bypasses), quality_gap (L2, rejected so agent self-revises), or true_blocker (L3, pauses task for owner).',
      ),
    attempted_paths: z
      .array(z.string().min(1).max(200))
      .max(8)
      .optional()
      .describe('Optional fallback paths or capabilities already attempted before escalating a true blocker.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'fail_task_work', (caller, api) =>
      api.agentFailTaskWork(caller, {
        taskId: input.task_id,
        revision: input.revision,
        message: input.message,
        ...(input.blocker_tier !== undefined ? { blockerTier: input.blocker_tier } : {}),
        ...(input.attempted_paths !== undefined ? { attemptedPaths: input.attempted_paths } : {}),
      }),
    ),
});
