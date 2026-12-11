import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { skillRefSchema } from '../../skills';
import { EXECUTION_STYLES } from '../../workbench-engine';
import { withCaller } from '../run';

const stepDraftSchema = z.object({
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
  skill_ids: z.array(z.string().uuid()).max(6).optional(),
});

export default defineTool({
  name: 'submit_task_understanding',
  title: 'Submit task understanding',
  description: 'Submit the structured understanding and SOP match for a task previously claimed via claim_task_understanding. The task remains in confirming status for the owner to approve.',
  inputSchema: {
    task_id: z.string().uuid().describe('Task id.'),
    revision: z.number().int().nonnegative().describe('Task revision returned by claim_task_understanding.'),
    title: z.string().min(1).max(40).describe('Short task title (<= 40 chars).'),
    goal: z.string().min(1).max(5000).describe('Clear goal summary in owner language.'),
    known: z.array(z.string().max(500)).max(30).describe('Facts already known from the request and materials.'),
    deliverables: z.array(z.string().max(500)).max(30).describe('Concrete deliverables to hand over.'),
    playbook: z.string().nullable().default(null).describe('Matched SOP id from own_sops/reference_sops, or null for new steps or direct Skill run.'),
    adapt: z.boolean().default(false).describe('True only when adapting a reference SOP with modified steps.'),
    execution_mode: z.enum(['sop', 'skill']).default('sop').describe('Use "skill" for single-deliverable tasks without creating a fake SOP; "sop" for multi-step closed-loop workflows.'),
    sop_title: z.string().max(120).default('').describe('Generalized reusable SOP title (NO dates, person names, or round numbers) when creating a new SOP.'),
    sop_why: z.string().max(500).default('').describe('Reason for the SOP or Skill execution choice.'),
    proposed_skills: z
      .array(
        z.object({
          name: z.string().min(1).max(120),
          description: z.string().max(300).default(''),
          content: z.string().max(12000).default(''),
          step_titles: z.array(z.string().max(120)).max(20).default([]),
          reason: z.string().max(400).default(''),
        }),
      )
      .max(6)
      .default([])
      .describe('0, 1, or multiple generalized reusable Skills worth proposing for owner confirmation.'),
    steps: z.array(stepDraftSchema).max(20).default([]).describe('New or adapted steps (empty when keeping an existing SOP as-is).'),
    material_ids: z.array(z.string().uuid()).max(100).default([]).describe('Relevant material ids from claim_task_understanding.'),
    question: z.string().max(500).nullable().default(null).describe('Single most critical question for the owner, or null.'),
    question_why: z.string().max(500).default('').describe('Why this question matters.'),
    options: z.array(z.string().max(200)).max(4).default([]).describe('2-4 optional choices for question.'),
    more_questions: z.array(z.string().max(500)).max(2).default([]).describe('Up to 2 additional brief questions.'),
    project: z.string().max(40).default('').describe('Project name.'),
    priority: z.enum(['high', 'medium', 'low']).default('medium').describe('Priority.'),
    horizon: z.enum(['short', 'long']).default('short').describe('Horizon.'),
    known_basis: z
      .array(
        z.object({
          i: z.number().int().min(1),
          from: z.enum(['material', 'said', 'guess']),
          material_ids: z.array(z.string().uuid()).default([]),
        }),
      )
      .default([])
      .describe('Source basis for each item in known (1-based index i).'),
    ask_checks: z
      .array(
        z.object({
          step_title: z.string().min(1).max(120),
          status: z.enum(['satisfied', 'partial', 'missing']),
          basis: z.string().max(300).default(''),
          missing: z.string().max(500).default(''),
        }),
      )
      .max(20)
      .default([])
      .describe('Optional check on whether each non-risky step ask is already satisfied or partial based on owner request/materials.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'submit_task_understanding', (caller, api) =>
      api.agentSubmitUnderstanding(caller, {
        taskId: input.task_id,
        revision: input.revision,
        title: input.title,
        goal: input.goal,
        known: input.known,
        deliverables: input.deliverables,
        playbook: input.playbook,
        adapt: input.adapt,
        execution_mode: input.execution_mode,
        sop_title: input.sop_title,
        sop_why: input.sop_why,
        proposed_skills: input.proposed_skills,
        steps: input.steps,
        material_ids: input.material_ids,
        question: input.question,
        question_why: input.question_why,
        options: input.options,
        more_questions: input.more_questions,
        project: input.project,
        priority: input.priority,
        horizon: input.horizon,
        known_basis: input.known_basis,
        ask_checks: input.ask_checks,
      }),
    ),
});
