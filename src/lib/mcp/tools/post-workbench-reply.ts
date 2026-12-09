import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import { withCaller } from '../run';
import { workbenchDeltaInputFields } from '../../workbench-delta';

const stepSchema = z.object({
  title: z.string().min(1).max(120),
  detail: z.string().max(1500).default(''),
  kind: z.enum(['work', 'publish', 'contact', 'spend', 'collect', 'think', 'draft', 'review']).default('work'),
  requires_confirmation: z.boolean().default(true),
  pause_on_question: z.boolean().default(false),
  needs: z.array(z.enum(['business', 'client', 'knowledge'])).max(3).default([]),
  ask: z.string().max(300).default(''),
  output: z.enum(['文档', '表格', '内容', '客户资料']).default('文档'),
  output_name: z.string().max(120).default(''),
  output_path: z.string().max(200).default(''),
});

export default defineTool({
  name: 'post_workbench_reply',
  title: 'Post an assistant chat reply and optional proposals back to the workbench',
  description:
    'Complete a workbench right-side chat turn triggered via bridge takeover: saves the spoken reply plus optional actionable proposal cards (layout changes, task plan, SOP draft/update, task action proposal, or knowledge proposed_category) for the owner to review and confirm manually.',
  inputSchema: {
    job_id: z.string().uuid().describe('Active bridge chat_turn job id.'),
    reply: z.string().min(1).max(5000).describe('Conversational reply in plain Chinese (no raw schema jargon).'),
    kind: z.enum(['opinion', 'question']).default('opinion').describe('Whether this turn gives feedback/proposals or answers a question.'),
    conversation_id: z.string().max(120).optional().describe('Optional external session id to bind 1:1 with this workbench chat session.'),
    suggestions: z.array(z.string().max(40)).max(4).default([]).describe('Up to 4 short clickable follow-up prompts for the owner.'),
    layout: z
      .array(
        z.object({
          task_id: z.string().uuid(),
          project: z.string().max(60).default(''),
          priority: z.enum(['low', 'medium', 'high']).default('medium'),
          horizon: z.enum(['short', 'long']).default('short'),
        }),
      )
      .max(50)
      .default([])
      .describe('Optional proposed task layout updates (tasks surface only; never auto-applied).'),
    task_plan: z
      .object({
        create: z.array(z.string().min(1).max(120)).max(10).default([]),
        remove: z.array(z.string().uuid()).max(10).default([]),
      })
      .optional()
      .describe('Optional proposed task list creations or deletions for owner review (tasks surface only).'),
    sop_proposal: z
      .object({
        mode: z.enum(['create', 'update']),
        playbook_id: z.string().uuid().nullable().default(null),
        title: z.string().min(1).max(120),
        purpose: z.string().max(500).default(''),
        note: z.string().max(500).default(''),
        steps: z.array(stepSchema).min(1).max(20),
      })
      .nullable()
      .optional()
      .describe('Optional draft SOP creation or step modification proposal for owner review.'),
    task_proposal: z
      .object({
        type: z.enum(['back', 'redo', 'attach', 'edit_step', 'handoff_sop', 'handoff_knowledge', 'handoff_tasks']),
        summary: z.string().min(1).max(120),
        note: z.string().max(1200).default(''),
        step_title: z.string().max(120).default(''),
      })
      .nullable()
      .optional()
      .describe('Optional single-task action or cross-board handoff proposal for owner review (task chat only).'),
    kb_categories: z
      .array(
        z.object({
          material_id: z.string().uuid(),
          category: z.string().min(1).max(130),
        }),
      )
      .max(200)
      .default([])
      .describe('Optional proposed knowledge-base folder placements (sets proposed_category only; never settles).'),
    deltas: z
      .object(workbenchDeltaInputFields)
      .optional()
      .describe('Optional incremental knowledge/tuning/task deltas to sync atomically alongside this reply.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'post_workbench_reply', (caller, api) =>
      api.agentPostWorkbenchReply(caller, {
        jobId: input.job_id,
        reply: input.reply,
        kind: input.kind,
        ...(input.conversation_id ? { conversationId: input.conversation_id } : {}),
        suggestions: input.suggestions,
        layout: input.layout.map((l) => ({
          taskId: l.task_id,
          project: l.project,
          priority: l.priority,
          horizon: l.horizon,
        })),
        ...(input.task_plan ? { taskPlan: input.task_plan } : {}),
        ...(input.sop_proposal
          ? {
              sopProposal: {
                mode: input.sop_proposal.mode,
                playbookId: input.sop_proposal.playbook_id,
                title: input.sop_proposal.title,
                purpose: input.sop_proposal.purpose,
                note: input.sop_proposal.note,
                steps: input.sop_proposal.steps.map((s) => ({
                  title: s.title,
                  detail: s.detail,
                  kind: (s.kind === 'collect' || s.kind === 'think' || s.kind === 'draft' || s.kind === 'review' ? 'work' : s.kind) as 'work' | 'publish' | 'contact' | 'spend',
                  requiresConfirmation: s.requires_confirmation,
                  pauseOnQuestion: s.pause_on_question,
                  needs: s.needs,
                  ask: s.ask,
                  output: s.output,
                  outputName: s.output_name,
                  outputPath: s.output_path,
                })),
              },
            }
          : {}),
        ...(input.task_proposal
          ? {
              taskProposal: {
                type: input.task_proposal.type,
                summary: input.task_proposal.summary,
                note: input.task_proposal.note,
                stepTitle: input.task_proposal.step_title,
              },
            }
          : {}),
        kbCategories: input.kb_categories.map((k) => ({ materialId: k.material_id, category: k.category })),
        ...(input.deltas ? { deltas: input.deltas } : {}),
      }),
    ),
});
