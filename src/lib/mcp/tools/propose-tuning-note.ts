import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';

export default defineTool({
  name: 'propose_tuning_note',
  title: 'Propose a pending tuning note',
  description: 'Submit a pending tuning suggestion (for preference, sop, knowledge, or skill). Always created as pending for the owner to review and adopt in the workbench.',
  inputSchema: {
    rule: z.string().min(2).max(600).describe('Concrete actionable rule written in owner voice.'),
    target: z.enum(['preference', 'sop', 'knowledge', 'skill']).default('preference').describe('Where this note belongs.'),
    category: z.string().max(40).default('其他').describe('Preference category label.'),
    rationale: z.string().max(600).default('').describe('Why this rule is proposed.'),
    said: z.string().max(2000).default('').describe('Original owner quote if applicable.'),
    task_id: z.string().uuid().optional().describe('Related task id if triggered from a task.'),
    playbook_id: z.string().uuid().optional().describe('Related SOP id when target is sop.'),
    step_title: z.string().max(120).default('').describe('Related SOP step title.'),
    target_ref: z.string().max(200).default('').describe('Existing Skill/SOP name or id, knowledge folder name, or "new:<name>" to propose creating a new incremental Skill or SOP.'),
    signal: z.enum(['positive', 'negative']).default('negative').describe('Use "positive" when owner praises or confirms a strong benchmark pattern to preserve; "negative" for corrections/pitfalls.'),
    exemplar_ref: z.string().max(160).default('').describe('Optional benchmark exemplar reference id (e.g. "task:<id>" or "knowledge:<id>").'),
    exemplar_snippet: z.string().max(800).default('').describe('Representative benchmark excerpt (<= 800 chars) when signal="positive".'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'propose_tuning_note', (caller, api) =>
      api.agentProposeTuning(caller, {
        rule: input.rule,
        target: input.target,
        category: input.category,
        rationale: input.rationale,
        said: input.said,
        ...(input.task_id ? { task_id: input.task_id } : {}),
        ...(input.playbook_id ? { playbook_id: input.playbook_id } : {}),
        step_title: input.step_title,
        target_ref: input.target_ref,
        signal: input.signal,
        exemplar_ref: input.exemplar_ref,
        exemplar_snippet: input.exemplar_snippet,
      }),
    ),
});
