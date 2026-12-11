// 工作台右侧对话提案提取、校验与回写模块（无任何环状依赖）：
// - 提取并校验页面动作/跨板交接/SOP 草稿/任务排期/知识库待归档提案（仅展示，绝不代点确认）。
// - deltas 增量回写直接复用 KnowledgeRepository / TuningStore / TaskRepo / TaskExecution 原语，消除对 agent-api.server.ts 的反向动态引用。
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import { AgentError, agentFail, validUuid } from './agent-errors';
import { refreshLocalAgentSnapshotSafe } from './agent-snapshot.server';
import { emitBridgeUpdate, normalizeBridgeState, notifyJobFinished, readBridge, wakeDevice } from './bridge-store.server';
import type { Caller } from './caller.server';
import { makeSessionTitle, recordSessionMessages } from './chat-sessions';
import {
  BRIDGE_DEVICE_LIMIT,
  BRIDGE_JOB_LIMIT,
  BRIDGE_LOG_LIMIT,
  DEFAULT_PRIMARY_ENGINE,
  pruneBridgeJobs,
  type BridgeChatReply,
  type BridgeJob,
} from './device-bridge';
import { serverCapabilities } from './edition';
import { mutateKb } from './kb-settings.server';
import { MAX_CHARS, UNSORTED, cleanCategory } from './knowledge';
import { KnowledgeRepository } from './knowledge-store.server';
import { log } from './log.server';
import {
  SESSION_ANCHOR_LIMIT,
  chatAnchorKey,
  isUsableConversationId,
  upsertSessionAnchor,
  type SessionAnchorKind,
} from './session-cascade';
import type { KbSettings } from './settings-shape';
import { describeDiff, diffSteps, restoreSteps, type DraftStep } from './sop-match';
import { applyEngineActionWithMeta } from './task-execution.server';
import { changeTaskLayout, createTask, getTask } from './task-repo.server';
import {
  DATETIME_RE,
  WORKFLOW_STATUSES,
  cleanProject,
  type LayoutChange,
  type WorkflowStatus,
} from './task-tree';
import { proposeTuningNote } from './tuning-store.server';
import {
  appendKnowledgeContent,
  formatSyncReceipt,
  hasAnyDelta,
  workbenchDeltaInputSchema,
  type WorkbenchDeltaApplied,
  type WorkbenchDeltaInput,
} from './workbench-delta';
import { RISKY_KINDS, type WorkflowStep } from './workbench-engine';

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

export type ChatProposal =
  | { kind: 'layout'; items: BridgeChatReply['layout'] }
  | { kind: 'task_plan'; create: string[]; remove: string[] }
  | { kind: 'sop'; sop: NonNullable<BridgeChatReply['sop']> }
  | { kind: 'task_action'; proposal: NonNullable<BridgeChatReply['taskProposal']> }
  | { kind: 'kb_categories'; changed: number };

const sopProposalStepInputSchema = z.object({
  title: z.string().min(1).max(120),
  detail: z.string().max(1500).default(''),
  kind: z
    .preprocess((v) => (v === 'collect' || v === 'think' || v === 'draft' || v === 'review' ? 'work' : v), z.enum(['work', ...RISKY_KINDS]))
    .default('work'),
  requiresConfirmation: z.boolean().default(true),
  pauseOnQuestion: z.boolean().default(false),
  needs: z.array(z.enum(['business', 'client', 'knowledge'])).max(3).default([]),
  ask: z.string().max(300).default(''),
  output: z.enum(['文档', '表格', '内容', '客户资料']).default('文档'),
  outputName: z.string().max(120).default(''),
  outputPath: z.string().max(200).default(''),
});

export const postWorkbenchReplySchema = z.object({
  jobId: z.string().uuid(),
  reply: z.string().min(1).max(8000),
  kind: z.enum(['opinion', 'question']).default('opinion'),
  conversationId: z.string().max(120).optional(),
  suggestions: z.array(z.string().max(40)).max(4).default([]),
  layout: z
    .array(
      z.object({
        taskId: z.string().uuid(),
        project: z.string().max(60).default(''),
        priority: z.enum(['low', 'medium', 'high']).default('medium'),
        horizon: z.enum(['short', 'long']).default('short'),
      }),
    )
    .max(50)
    .default([]),
  taskPlan: z
    .object({
      create: z.array(z.string().min(1).max(120)).max(10).default([]),
      remove: z.array(z.string().uuid()).max(10).default([]),
    })
    .optional(),
  sopProposal: z
    .object({
      mode: z.enum(['create', 'update']),
      playbookId: z.string().uuid().nullable().default(null),
      title: z.string().min(1).max(120),
      purpose: z.string().max(500).default(''),
      note: z.string().max(500).default(''),
      steps: z.array(sopProposalStepInputSchema).min(1).max(20),
    })
    .nullable()
    .optional(),
  taskProposal: z
    .object({
      type: z.enum(['back', 'redo', 'attach', 'edit_step', 'handoff_sop', 'handoff_knowledge', 'handoff_tasks']),
      summary: z.string().min(1).max(120),
      note: z.string().max(1200).default(''),
      stepTitle: z.string().max(120).default(''),
    })
    .nullable()
    .optional(),
  kbCategories: z
    .array(
      z.object({
        materialId: z.string().uuid(),
        category: z.string().min(1).max(130),
      }),
    )
    .max(200)
    .default([]),
  deltas: workbenchDeltaInputSchema.optional(),
});

export type PostWorkbenchReplyInput = z.infer<typeof postWorkbenchReplySchema>;
export type WorkbenchDeltaSyncFn = (caller: Caller, deltas: WorkbenchDeltaInput) => Promise<{ receipt_markdown: string }>;

function triggerLocalCloudSyncSafe(caller: Caller) {
  if (!serverCapabilities().cloudSyncEnabled || process.env['VITEST']) return;
  void import('./local-cloud-sync.server')
    .then(({ runBidirectionalSync }) => runBidirectionalSync(caller, { respectAutoFlag: true }))
    .catch(() => undefined);
}

export async function applyWorkbenchDeltas(
  caller: Caller,
  rawInput: WorkbenchDeltaInput,
): Promise<{ ok: boolean; summary: string; applied: WorkbenchDeltaApplied; skipped: string[]; errors: string[]; receipt_markdown: string }> {
  const input = workbenchDeltaInputSchema.parse(rawInput ?? {});
  if (!hasAnyDelta(input)) {
    agentFail('请至少提供一项知识库、调优意见或任务增量');
  }

  const { db, userId } = caller;
  const applied: WorkbenchDeltaApplied = { knowledge: [], tuning: [], tasks: [] };
  const skipped: string[] = [];
  const errors: string[] = [];

  for (const k of input.knowledge_updates) {
    try {
      if (k.mode === 'create' || !k.id) {
        const title = (k.title?.trim() || '外部同步资料').replace(/\u0000/g, '').slice(0, 120);
        const content = k.content.replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
        if (!title || !content) agentFail('请填写资料标题和正文');
        const written = await KnowledgeRepository.writeDoc(db, userId, {
          kind: k.kind ?? 'knowledge',
          title,
          content,
          category: cleanCategory(k.category ?? ''),
          source: (k.source ?? '').trim().slice(0, 200) || '外部 Agent 新建',
          path: '',
          mode: k.force_new ? 'create_new' : 'supersede',
        });
        applied.knowledge.push({
          id: written.id,
          title: written.title,
          mode: written.action === 'updated' ? 'replace' : 'create',
          folder: written.category,
        });
      } else if (k.mode === 'append') {
        const id = validUuid(k.id);
        const r = await db
          .from('workbench_materials')
          .select('id,title,category,content')
          .eq('id', id)
          .is('deleted_at', null)
          .maybeSingle();
        if (r.error || !r.data) agentFail('没找到这份资料');
        const appended = appendKnowledgeContent(r.data.content, k.content);
        if (appended.duplicate) {
          skipped.push(`《${r.data.title}》已有相同增量内容`);
          continue;
        }
        const written = await KnowledgeRepository.writeDoc(db, userId, {
          id,
          ...(k.title ? { title: k.title.replace(/\u0000/g, '').trim().slice(0, 120) } : {}),
          ...(k.category !== undefined ? { category: cleanCategory(k.category) } : {}),
          content: appended.content,
          mode: 'supersede',
        });
        applied.knowledge.push({ id: written.id, title: written.title, mode: 'append', folder: written.category });
      } else {
        const id = validUuid(k.id);
        const written = await KnowledgeRepository.writeDoc(db, userId, {
          id,
          ...(k.title ? { title: k.title.replace(/\u0000/g, '').trim().slice(0, 120) } : {}),
          ...(k.category !== undefined ? { category: cleanCategory(k.category) } : {}),
          content: k.content.replace(/\u0000/g, '').trim().slice(0, MAX_CHARS),
          mode: 'supersede',
        });
        applied.knowledge.push({ id: written.id, title: written.title, mode: 'replace', folder: written.category });
      }
    } catch (e) {
      errors.push(`知识库(${k.title || k.id || k.mode})：${e instanceof Error ? e.message : '写入失败'}`);
    }
  }

  for (const t of input.tuning_notes) {
    try {
      const res = await proposeTuningNote(db, userId, {
        rule: t.rule,
        target: t.target,
        category: t.category,
        rationale: t.rationale,
        said: t.said,
        taskId: t.task_id ? validUuid(t.task_id) : null,
        playbookId: t.playbook_id ? validUuid(t.playbook_id) : null,
        stepTitle: t.step_title,
        targetRef: t.target_ref,
        signal: t.signal,
        exemplarRef: t.exemplar_ref,
        exemplarSnippet: t.exemplar_snippet,
      });
      if (res.duplicate) {
        skipped.push(`调优「${t.rule.slice(0, 24)}」已存在`);
      } else {
        const coerced = Boolean(res.reroutedFrom || res.settledTarget !== t.target);
        const entry = {
          id: res.id,
          rule: t.rule,
          target: res.settledTarget,
          settledTarget: res.settledTarget,
          coerced,
          signal: t.signal,
        };
        applied.tuning.push(entry);
      }
    } catch (e) {
      errors.push(`调优(${t.rule.slice(0, 20)})：${e instanceof Error ? e.message : '提交失败'}`);
    }
  }

  for (const tk of input.task_updates) {
    try {
      if (tk.mode === 'create') {
        const text = tk.input?.trim() ?? '';
        if (!text) agentFail('新建任务请填写 input 内容');
        const startAt = tk.start_at ? (DATETIME_RE.test(tk.start_at) ? tk.start_at : agentFail('start_at 格式不正确')) : undefined;
        const dueDate = tk.due_date ? (DATETIME_RE.test(tk.due_date) ? tk.due_date : agentFail('due_date 格式不正确')) : undefined;
        const workflowStatus = tk.workflow_status
          ? ((WORKFLOW_STATUSES as readonly string[]).includes(tk.workflow_status) ? tk.workflow_status : agentFail('workflow_status 不合法'))
          : undefined;
        const created = await createTask(db, userId, {
          input: text,
          ...(tk.project !== undefined ? { project: tk.project } : {}),
          ...(tk.priority !== undefined ? { priority: tk.priority } : {}),
          ...(tk.horizon !== undefined ? { horizon: tk.horizon } : {}),
          ...(tk.parent_id ? { parentId: validUuid(tk.parent_id) } : {}),
          ...(startAt ? { startAt } : {}),
          ...(dueDate ? { dueDate } : {}),
          ...(workflowStatus ? { workflowStatus } : {}),
        });
        applied.tasks.push({
          id: created.row.id,
          title: created.row.title,
          mode: 'create',
          revision: 0,
          workflow_status: created.meta?.workflowStatus ?? null,
        });
      } else if (
        tk.mode === 'update' ||
        tk.workflow_status !== undefined ||
        tk.project !== undefined ||
        tk.priority !== undefined ||
        tk.horizon !== undefined ||
        tk.parent_id !== undefined ||
        tk.start_at !== undefined ||
        tk.due_date !== undefined
      ) {
        if (!tk.task_id) agentFail('更新任务状态或排期请提供 task_id');
        const tid = validUuid(tk.task_id);
        const detail = await getTask(db, userId, tid, { includeMeta: true });
        if (!detail) agentFail('没找到这件事');
        const startAt = tk.start_at === undefined ? undefined : tk.start_at === null ? null : (DATETIME_RE.test(tk.start_at) ? tk.start_at : agentFail('start_at 格式不正确'));
        const dueDate = tk.due_date === undefined ? undefined : tk.due_date === null ? null : (DATETIME_RE.test(tk.due_date) ? tk.due_date : agentFail('due_date 格式不正确'));
        const workflowStatus: WorkflowStatus | null | undefined =
          tk.workflow_status === undefined
            ? undefined
            : tk.workflow_status === null
              ? null
              : (WORKFLOW_STATUSES as readonly string[]).includes(tk.workflow_status)
                ? tk.workflow_status
                : agentFail('workflow_status 不合法');
        const parentId = tk.parent_id === undefined ? undefined : tk.parent_id === null ? null : validUuid(tk.parent_id);
        const change: LayoutChange = {
          id: tid,
          ...(tk.project !== undefined ? { project: cleanProject(tk.project) } : {}),
          ...(tk.priority !== undefined ? { priority: tk.priority } : {}),
          ...(tk.horizon !== undefined ? { horizon: tk.horizon } : {}),
          ...(parentId !== undefined ? { parentId } : {}),
          ...(startAt !== undefined ? { startAt } : {}),
          ...(dueDate !== undefined ? { dueDate } : {}),
          ...(workflowStatus !== undefined ? { workflowStatus } : {}),
        };
        await changeTaskLayout(db, userId, [change], { reason: 'agent', strictParentCheck: true });
        let finalRevision = detail.row.revision;
        if (tk.note?.trim() || tk.material_ids?.length) {
          const cleanNote = tk.note?.trim() ?? '';
          try {
            const validIds = await resolveValidMaterialIds(db, tk.material_ids ?? []);
            if (validIds.length || cleanNote) {
              const attached = await applyEngineActionWithMeta(
                db,
                userId,
                tid,
                { type: 'attach', ids: validIds, note: cleanNote },
                'agent',
                { expectedRevision: detail.row.revision, fileOutputs: false },
              );
              finalRevision = attached.revision;
            }
          } catch {
            if (cleanNote) {
              const wsTag = workflowStatus ? `[状态更新:${workflowStatus}] ` : '[任务进度备注] ';
              await db.from('workbench_chat_messages').insert({
                owner_id: userId,
                surface: 'tasks',
                task_id: tid,
                role: 'ai',
                content: `${wsTag}${cleanNote}`.slice(0, 4000),
              });
            }
          }
        }
        applied.tasks.push({
          id: tid,
          title: detail.row.title,
          mode: 'update',
          revision: finalRevision,
          workflow_status: workflowStatus !== undefined ? workflowStatus : (detail.meta?.workflowStatus ?? null),
        });
      } else {
        if (!tk.task_id) agentFail('补充任务上下文请提供 task_id');
        const tid = validUuid(tk.task_id);
        const detail = await getTask(db, userId, tid);
        if (!detail) agentFail('没找到这件事');
        const validIds = await resolveValidMaterialIds(db, tk.material_ids ?? []);
        const note = (tk.note ?? '').trim().slice(0, 2000);
        if (!validIds.length && !note) agentFail('请至少提供要挂载的资料编号或补充说明');
        const committed = await applyEngineActionWithMeta(
          db,
          userId,
          tid,
          { type: 'attach', ids: validIds, note },
          'agent',
          { expectedRevision: tk.revision ?? detail.row.revision, fileOutputs: false },
        );
        applied.tasks.push({
          id: tid,
          title: detail.row.title,
          mode: 'attach',
          revision: committed.revision,
        });
      }
    } catch (e) {
      errors.push(`任务(${tk.task_id || 'new'})：${e instanceof Error ? e.message : '更新失败'}`);
    }
  }

  await refreshLocalAgentSnapshotSafe(db);
  triggerLocalCloudSyncSafe(caller);
  const summary = input.summary?.trim() || '已完成工作台增量同步';
  const result = { ok: errors.length === 0, summary, applied, skipped, errors };
  return { ...result, receipt_markdown: formatSyncReceipt(result) };
}

async function resolveValidMaterialIds(db: Caller['db'], raw: readonly string[]): Promise<string[]> {
  const clean = [...new Set(raw.map(validUuid))];
  if (!clean.length) return [];
  const ms = await db.from('workbench_materials').select('id').is('deleted_at', null).in('id', clean);
  if (ms.error) agentFail('核对资料失败');
  const validIds = (ms.data ?? []).map((m) => m.id);
  if (!validIds.length) agentFail('提供的资料编号在知识库里不存在或已在回收站');
  return validIds;
}

export async function extractChatProposals(
  caller: Caller,
  job: Pick<BridgeJob, 'chatScope' | 'chatSurface' | 'stepTitle' | 'taskId'>,
  input: PostWorkbenchReplyInput,
): Promise<{
  surface: 'home' | 'tasks' | 'sop' | 'knowledge';
  isTaskChat: boolean;
  validLayout: BridgeChatReply['layout'];
  validTaskPlan: { create: string[]; remove: string[] } | undefined;
  validSop: NonNullable<BridgeChatReply['sop']> | null;
  validTaskProposal: NonNullable<BridgeChatReply['taskProposal']> | null;
  kbChanged: number;
  proposals: ChatProposal[];
}> {
  const isTaskChat = job.chatScope.startsWith('task:') && !!job.taskId;
  const rawSurface = job.chatSurface || job.stepTitle;
  const surface = (['home', 'tasks', 'sop', 'knowledge'].includes(rawSurface) ? rawSurface : 'tasks') as
    | 'home'
    | 'tasks'
    | 'sop'
    | 'knowledge';

  let validLayout: BridgeChatReply['layout'] = [];
  let validTaskPlan: { create: string[]; remove: string[] } | undefined;
  let validSop: NonNullable<BridgeChatReply['sop']> | null = null;
  let kbChanged = 0;
  const proposals: ChatProposal[] = [];

  if (!isTaskChat && (surface === 'tasks' || surface === 'home')) {
    const tRes = await caller.db.from('workbench_tasks').select('id').limit(300);
    const allowedTaskIds = new Set((tRes.data ?? []).map((x) => x.id));
    if (surface === 'tasks' && input.layout.length) {
      validLayout = input.layout
        .filter((l) => allowedTaskIds.has(l.taskId))
        .map((l) => ({
          id: l.taskId,
          project: cleanProject(l.project),
          priority: l.priority,
          horizon: l.horizon,
        }));
      if (validLayout.length) proposals.push({ kind: 'layout', items: validLayout });
    }
    if (surface === 'tasks' && input.taskPlan) {
      validTaskPlan = {
        create: input.taskPlan.create.map((x) => x.trim().slice(0, 120)).filter(Boolean).slice(0, 10),
        remove: input.taskPlan.remove.filter((id) => allowedTaskIds.has(id)).slice(0, 10),
      };
      if (validTaskPlan.create.length || validTaskPlan.remove.length) {
        proposals.push({ kind: 'task_plan', create: validTaskPlan.create, remove: validTaskPlan.remove });
      }
    }
  }

  if (!isTaskChat && input.sopProposal) {
    const sp = input.sopProposal;
    const prefix = `mcp-${Date.now().toString(36)}-`;
    const steps: WorkflowStep[] = sp.steps.map((s, idx) => ({
      id: `${prefix}${idx + 1}`,
      title: s.title.trim().slice(0, 120),
      detail: s.detail.trim().slice(0, 1500),
      kind: s.kind,
      requiresConfirmation: s.requiresConfirmation,
      pauseOnQuestion: s.pauseOnQuestion,
      needs: s.needs,
      ask: s.ask.trim().slice(0, 300),
      output: s.output,
      outputName: s.outputName.trim().slice(0, 120),
      outputPath: cleanCategory(s.outputPath),
    }));
    let note = sp.note.trim().slice(0, 500) || (sp.mode === 'create' ? '由 Antigravity 起草的新 SOP，待审定试跑' : '由 Antigravity 提议调整步骤');
    if (sp.mode === 'update' && sp.playbookId) {
      const pRes = await caller.db.from('workbench_playbooks').select('id,current_version').eq('id', sp.playbookId).maybeSingle();
      if (pRes.data) {
        const vRes = await caller.db
          .from('workbench_versions')
          .select('steps')
          .eq('playbook_id', pRes.data.id)
          .eq('version', pRes.data.current_version)
          .maybeSingle();
        if (Array.isArray(vRes.data?.steps)) {
          const oldSteps = vRes.data.steps as WorkflowStep[];
          const draftList: DraftStep[] = steps.map((x) => ({ ...x }));
          const restored = restoreSteps(oldSteps, draftList);
          const diff = diffSteps(oldSteps, draftList);
          note = `${sp.note.trim() || '提议调整步骤'}（${describeDiff(diff)}）`.slice(0, 500);
          validSop = {
            mode: 'update',
            playbookId: sp.playbookId,
            title: sp.title.trim().slice(0, 120),
            purpose: sp.purpose.trim().slice(0, 500),
            note,
            steps: restored.map((x, idx) => ({ ...x, id: `${prefix}${idx + 1}` })),
          };
        }
      }
    }
    if (!validSop) {
      validSop = {
        mode: sp.mode,
        playbookId: sp.mode === 'update' ? sp.playbookId : null,
        title: sp.title.trim().slice(0, 120),
        purpose: sp.purpose.trim().slice(0, 500),
        note,
        steps,
      };
    }
    proposals.push({ kind: 'sop', sop: validSop });
  }

  if (!isTaskChat && surface === 'knowledge' && input.kbCategories.length) {
    const items = input.kbCategories.map((item) => ({
      id: item.materialId,
      category: cleanCategory(item.category) || UNSORTED,
    }));
    try {
      const res = await KnowledgeRepository.moveOrRenamePath(caller.db, caller.userId, {
        kind: 'propose_categories',
        items,
      });
      kbChanged = res.updatedItems.length;
    } catch {
      kbChanged = 0;
    }
    if (kbChanged > 0) proposals.push({ kind: 'kb_categories', changed: kbChanged });
  }

  const validTaskProposal = isTaskChat && input.taskProposal ? input.taskProposal : null;
  if (validTaskProposal) proposals.push({ kind: 'task_action', proposal: validTaskProposal });

  return {
    surface,
    isTaskChat,
    validLayout,
    validTaskPlan,
    validSop,
    validTaskProposal,
    kbChanged,
    proposals,
  };
}

export async function postWorkbenchReply(
  caller: Caller,
  rawInput: PostWorkbenchReplyInput,
  opts?: { syncDeltas?: WorkbenchDeltaSyncFn },
): Promise<{ ok: true; jobId: string; messageId: string; conversationId: string; deltaReceipt?: string }> {
  const input = postWorkbenchReplySchema.parse(rawInput);
  const bridge0 = await readBridge(caller.db);
  const job = bridge0.jobs.find((j) => j.id === input.jobId && j.kind === 'chat_turn');
  if (!job) throw new AgentError('没找到对应的右侧对话任务（jobId 无效或不是对话轮次）');
  if (job.status === 'cancelled') throw new AgentError('机主已经中止了这轮等待，这次不再写入对话');

  const extracted = await extractChatProposals(caller, job, input);
  const reply = input.reply.trim().slice(0, 8000);
  const suggestions = input.suggestions.map((s) => s.trim().slice(0, 40)).filter(Boolean).slice(0, 4);

  const nowIso = new Date().toISOString();
  const ins = await caller.db
    .from('workbench_chat_messages')
    .insert({
      owner_id: caller.userId,
      surface: extracted.surface,
      role: 'ai',
      content: reply,
      suggestions: asJson(suggestions),
      ...(extracted.isTaskChat && job.taskId ? { task_id: job.taskId } : {}),
      created_at: nowIso,
    })
    .select('id')
    .single();
  if (ins.error || !ins.data) throw new AgentError('保存回复消息失败，请重试');

  const rawConvId = (input.conversationId?.trim() || job.conversationId).slice(0, 120);
  const convId = isUsableConversationId(rawConvId, [job.taskId, job.id]) ? rawConvId : '';
  let deltaReceipt = '';
  if (input.deltas && hasAnyDelta(input.deltas)) {
    const syncFn = opts?.syncDeltas ?? applyWorkbenchDeltas;
    const syncRes = await syncFn(caller, input.deltas);
    deltaReceipt = syncRes.receipt_markdown;
  }

  const replyPayload: BridgeChatReply = {
    reply,
    messageIds: [ins.data.id],
    kind: input.kind,
    suggestions,
    layout: extracted.validLayout,
    ...(extracted.validTaskPlan ? { taskPlan: extracted.validTaskPlan } : {}),
    ...(extracted.validSop ? { sop: extracted.validSop } : {}),
    ...(extracted.validTaskProposal ? { taskProposal: extracted.validTaskProposal } : {}),
    kbChanged: extracted.kbChanged,
  };

  let emittedJobs: BridgeJob[] | null = null;
  const settledJob = await mutateKb(
    caller.db,
    caller.userId,
    (kb) => {
      const bridge = normalizeBridgeState(kb.bridge);
      const freshJob = bridge.jobs.find((j) => j.id === job.id);
      if (!freshJob || freshJob.status === 'cancelled') {
        throw new AgentError('机主已经中止了这轮等待，这次不再写入对话');
      }
      const resolvedScope = freshJob.chatScope || extracted.surface;
      const resolvedSid = freshJob.chatSessionId || randomUUID().slice(0, 12);
      const nextSessions = recordSessionMessages(kb.chatSessions, {
        sessionId: resolvedSid,
        scope: resolvedScope,
        title: makeSessionTitle(freshJob.prompt || reply),
        messageIds: [ins.data!.id],
        at: nowIso,
        conversationId: convId,
        deviceId: freshJob.deviceId,
      });
      let updated!: BridgeJob;
      const jobs = pruneBridgeJobs(
        bridge.jobs.map((j) => {
          if (j.id !== job.id) return j;
          updated = {
            ...j,
            status: 'done',
            finishedAt: nowIso,
            queueReason: '',
            ...(convId ? { conversationId: convId } : {}),
            progress: '已由 Antigravity 回传回复',
            resultSummary: reply.slice(0, 1800),
            replyPayload,
            logs: [
              ...j.logs,
              `${nowIso.slice(11, 19)} 已经 post_workbench_reply 交回回复${deltaReceipt ? '（含增量同步）' : ''}`,
            ].slice(-BRIDGE_LOG_LIMIT),
          };
          return updated;
        }),
        BRIDGE_JOB_LIMIT,
      );
      emittedJobs = jobs;

      const patch: Partial<KbSettings> = {
        bridge: {
          devices: bridge.devices.slice(0, BRIDGE_DEVICE_LIMIT),
          jobs,
          primaryEngine: bridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE,
        },
        chatSessions: nextSessions,
      };
      if (convId) {
        const anchorKey =
          freshJob.sessionAnchorKey?.trim() ||
          chatAnchorKey(resolvedScope, resolvedSid, freshJob.deviceId, freshJob.agentId);
        const anchorKind: SessionAnchorKind = anchorKey.startsWith('task:')
          ? freshJob.sessionMode === 'fork_runtime'
            ? 'task_runtime_fork'
            : 'task_primary'
          : extracted.isTaskChat || resolvedScope.startsWith('task:')
            ? 'task_side_chat'
            : 'board_chat';
        patch.sessionAnchors = upsertSessionAnchor(kb.sessionAnchors, {
          key: anchorKey,
          kind: anchorKind,
          taskId: freshJob.taskId,
          scope: resolvedScope,
          chatSessionId: resolvedSid,
          deviceId: freshJob.deviceId,
          agentId: freshJob.agentId,
          conversationId: convId,
          parentConversationId: freshJob.parentConversationId,
          parentTaskId: freshJob.taskId ? (kb.taskMeta[freshJob.taskId]?.parentId ?? '') : '',
          reason: freshJob.sessionReason,
          nowIso,
        }).slice(0, SESSION_ANCHOR_LIMIT);
      }

      return { patch, result: updated };
    },
    { errorMessage: '保存对话回复状态失败' },
  );
  if (emittedJobs) emitBridgeUpdate(caller.userId, emittedJobs);

  notifyJobFinished(settledJob);
  wakeDevice(caller.userId, job.deviceId);
  log('info', 'bridge.job_synced_mcp', { outcome: 'done', hasDeltas: !!deltaReceipt });
  return {
    ok: true,
    jobId: job.id,
    messageId: ins.data.id,
    conversationId: convId,
    ...(deltaReceipt ? { deltaReceipt } : {}),
  };
}
