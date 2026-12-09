// 外部 Agent 能做的事：全量只读 + 知识库/Skill 维护 + 认领/交回任务理解与步骤产出 + 提 SOP 草稿与调优建议。
// 永远不替机主确认任务、固化 SOP、采纳调优、裁决冲突、执行连接器或彻底销毁数据。
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database } from '@/integrations/supabase/types';
import { AgentError, agentFail, asJson, taskBrief, validUuid, waitingFor } from './agent-errors';
import { type Caller } from './caller.server';
import { serverAuthMode } from './hosting';
import { MAX_CHARS, PRESET_CATEGORIES, UNSORTED, cleanCategory, knownPaths } from './knowledge';
import { refreshLocalAgentSnapshotSafe } from './agent-snapshot.server';
import {
  appendKnowledgeContent,
  formatSyncReceipt,
  hasAnyDelta,
  workbenchDeltaInputSchema,
  type WorkbenchDeltaApplied,
} from './workbench-delta';
import { findDuplicates, type DupDoc } from './knowledge-dedupe';
import { buildPositiveEvidence, dedupeRuleKey, memoryExemplar, memorySignal, normalizeCategory } from './memory-preferences';
import { kbShape } from './settings-shape';
import { SAVED_SKILL_LIMIT, savedSkillFields, savedSkillInput, truncateSkill, type SkillRef } from './skills';
import { stepSkillsOf } from './sop-skill';
import { DATETIME_RE, HORIZONS, PRIORITIES, canReparent, cleanProject, type Layout } from './task-tree';
import { TUNE_TARGETS, isNewSopRef, settleTarget } from './tuning';
import {
  initialTask,
  needsUnderstanding,
  normalizeSteps,
  pendingWork,
  similarSops,
  stepSchema,
  upgradeState,
  type StepFanOut,
  type StepToolBinding,
  type WorkflowStep,
} from './workbench-engine';

export { AgentError, waitingFor };
export {
  agentAttachTaskContext,
  agentClaimStep,
  agentClaimUnderstanding,
  agentFailTaskWork,
  agentSubmitStepOutput,
  agentSubmitUnderstanding,
  agentUpdateDraftItem,
} from './agent-task-exec.server';
export { postWorkbenchReply as agentPostWorkbenchReply } from './bridge.server';

type Db = SupabaseClient<Database>;

async function syncMirrorSafe(db: Db, userId: string) {
  if (serverAuthMode() !== 'local') return;
  try {
    const { mirrorIfLocal } = await import('./kb-mirror.server');
    await mirrorIfLocal(db, userId);
  } catch {
    // Best-effort local mirror sync
  }
}

async function ensureFolderRecorded(db: Db, userId: string, category: string) {
  if (!category) return;
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  if (!kb.folders.includes(category)) {
    const folders = [...kb.folders, category].slice(-200);
    await db.from('workbench_settings').upsert({ owner_id: userId, kb: asJson({ ...kb, folders }) });
  }
}

export async function agentListTasks({ db }: Caller, input: number | { limit?: number | undefined; offset?: number | undefined } = 20) {
  const rawLimit = typeof input === 'number' ? input : (input.limit ?? 20);
  const rawOffset = typeof input === 'number' ? 0 : (input.offset ?? 0);
  const limit = Math.min(Math.max(rawLimit, 1), 50);
  const offset = Math.max(rawOffset, 0);
  let q = db
    .from('workbench_tasks')
    .select('id,title,project,priority,horizon,revision,state,updated_at')
    .order('updated_at', { ascending: false });
  q = offset > 0 ? q.range(offset, offset + limit - 1) : q.limit(limit);
  const [r, st] = await Promise.all([q, db.from('workbench_settings').select('kb').maybeSingle()]);
  if (r.error) agentFail('读取任务失败');
  const taskMeta = kbShape.parse(st.data?.kb ?? {}).taskMeta;
  return (r.data ?? []).map((row) => {
    const m = taskMeta[row.id];
    return {
      ...taskBrief(row),
      parent_id: m?.parentId ?? null,
      start_at: m?.startAt ?? null,
      due_date: m?.dueDate ?? null,
      workflow_status: m?.workflowStatus ?? null,
      ...(m?.fanOutOrigin ? { fan_out_origin: m.fanOutOrigin } : {}),
    };
  });
}

export async function agentGetTask({ db }: Caller, id: string) {
  const tid = validUuid(id);
  const [r, st] = await Promise.all([
    db
      .from('workbench_tasks')
      .select('id,title,project,priority,horizon,revision,state,updated_at')
      .eq('id', tid)
      .maybeSingle(),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (r.error) agentFail('读取任务失败');
  if (!r.data) agentFail('没找到这件事');
  const taskMeta = kbShape.parse(st.data?.kb ?? {}).taskMeta;
  const meta = taskMeta[r.data.id];
  const rawChildIds = Object.entries(taskMeta).filter(([, m]) => m.parentId === r.data!.id).map(([cid]) => cid);
  let childIds: string[] = [];
  if (rawChildIds.length) {
    const aliveRes = await db.from('workbench_tasks').select('id').in('id', rawChildIds);
    const aliveSet = new Set((aliveRes.data ?? []).map((x) => x.id));
    childIds = rawChildIds.filter((cid) => aliveSet.has(cid));
  }
  const s = upgradeState(r.data.state);
  return {
    ...taskBrief(r.data),
    parent_id: meta?.parentId ?? null,
    start_at: meta?.startAt ?? null,
    due_date: meta?.dueDate ?? null,
    workflow_status: meta?.workflowStatus ?? null,
    ...(meta?.fanOutOrigin ? { fan_out_origin: meta.fanOutOrigin } : {}),
    child_ids: childIds,
    request: s.input,
    answer: s.answer,
    supplements: s.supplements,
    material_ids: s.materialIds,
    step_materials: s.stepMaterials,
    needs_understanding: needsUnderstanding(s),
    pending_work_step_id: pendingWork(s)?.id ?? null,
    working: s.working,
    paused: s.paused,
    error: s.error,
    goal: s.understanding.goal,
    understanding: {
      ready: s.understanding.ready,
      goal: s.understanding.goal,
      materials: s.understanding.materials,
      deliverables: s.understanding.deliverables,
      question: s.understanding.question,
      question_why: s.understanding.questionWhy,
      options: s.understanding.options,
      more: s.understanding.more ?? [],
      basis: s.understanding.basis,
      sop_source: s.sopSource,
      sop_dirty: s.sopDirty,
    },
    ...(s.skillProposals?.length ? { skill_proposals: s.skillProposals } : {}),
    decisions: s.decisions
      .filter((d) => !d.resolved)
      .map((d) => ({ id: d.id, kind: d.kind, title: d.title, context: d.context, options: d.options })),
    steps: s.steps.map((x) => ({
      id: x.id,
      title: x.title,
      detail: x.detail,
      status: x.status,
      kind: x.kind,
      needs: x.needs,
      output: x.output,
      skill: x.skill ?? null,
      skills: stepSkillsOf(x),
      ...(x.fanOut?.enabled ? { fanOut: x.fanOut } : {}),
      needs_owner_confirmation: x.requiresConfirmation,
      pause_on_question: x.pauseOnQuestion,
      ask_owner_first: x.ask,
    })),
    outputs: s.outputs.map((o) => ({
      step_id: o.stepId,
      title: o.title,
      summary: o.summary,
      confirmed: !o.held && s.steps.some((x) => x.id === o.stepId && x.status === 'done'),
      held: !!o.held,
      questions: o.questions,
      calls: o.calls ?? [],
      items: o.items.map((it) => ({ id: it.id, title: it.title, body: it.body, edited_by_owner: it.edited })),
    })),
  };
}

export async function agentGetTaskChat({ db }: Caller, taskId: string, limit = 50) {
  const lim = Math.min(Math.max(limit, 1), 100);
  const r = await db
    .from('workbench_chat_messages')
    .select('id,role,content,created_at')
    .eq('task_id', validUuid(taskId))
    .order('created_at', { ascending: false })
    .limit(lim);
  if (r.error) agentFail('读取任务对话失败');
  return [...(r.data ?? [])].reverse().map((m) => ({
    id: m.id,
    role: m.role === 'user' ? 'owner' : 'ai',
    content: m.content,
    created_at: m.created_at,
  }));
}

export async function agentListSops({ db }: Caller) {
  const r = await db
    .from('workbench_playbooks')
    .select('id,title,status,purpose,current_version,revision')
    .order('created_at', { ascending: false })
    .limit(50);
  if (r.error) agentFail('读取 SOP 失败');
  return (r.data ?? []).map((p) => ({
    id: p.id,
    title: p.title,
    status: p.status === 'fixed' ? 'fixed' : 'trial',
    purpose: p.purpose,
    version: p.current_version,
    revision: p.revision,
  }));
}

export async function agentGetSop({ db }: Caller, id: string) {
  const p = await db
    .from('workbench_playbooks')
    .select('id,title,status,purpose,current_version,revision')
    .eq('id', validUuid(id))
    .maybeSingle();
  if (p.error) agentFail('读取 SOP 失败');
  if (!p.data) agentFail('没找到这套 SOP');
  const vs = await db
    .from('workbench_versions')
    .select('version,steps,change_note,created_at')
    .eq('playbook_id', p.data.id)
    .order('version', { ascending: false })
    .limit(30);
  if (vs.error || !vs.data?.length) agentFail('读取 SOP 步骤失败');
  const current = vs.data.find((x) => x.version === p.data!.current_version) ?? vs.data[0]!;
  const steps = z.array(stepSchema).parse(current.steps);
  return {
    id: p.data.id,
    title: p.data.title,
    status: p.data.status === 'fixed' ? 'fixed' : 'trial',
    purpose: p.data.purpose,
    version: p.data.current_version,
    revision: p.data.revision,
    steps: steps.map((s) => ({
      id: s.id,
      title: s.title,
      detail: s.detail,
      kind: s.kind,
      needs: s.needs,
      output: s.output,
      skill: s.skill ?? null,
      skills: stepSkillsOf(s),
      ...(s.fanOut?.enabled ? { fanOut: s.fanOut } : {}),
      needs_owner_confirmation: s.requiresConfirmation,
      pause_on_question: s.pauseOnQuestion,
      ask_owner_first: s.ask,
      output_name: s.outputName,
      output_folder: s.outputPath,
    })),
    versions: vs.data.map((v) => ({
      version: v.version,
      change_note: v.change_note,
      created_at: v.created_at,
    })),
  };
}

export interface DraftSopStepInput {
  id?: string | undefined;
  title: string;
  detail: string;
  kind?: 'work' | 'publish' | 'contact' | 'spend' | undefined;
  requiresConfirmation?: boolean | undefined;
  pauseOnQuestion?: boolean | undefined;
  needs?: ('business' | 'client' | 'knowledge')[] | undefined;
  ask?: string | undefined;
  output?: '文档' | '表格' | '内容' | '客户资料' | undefined;
  outputName?: string | undefined;
  outputPath?: string | undefined;
  skill?: SkillRef | null | undefined;
  skills?: SkillRef[] | undefined;
  tools?: StepToolBinding[] | undefined;
  fanOut?: StepFanOut | null | undefined;
}

export async function agentDraftSop(
  { db, userId }: Caller,
  input: {
    playbook_id?: string | undefined;
    revision?: number | undefined;
    title: string;
    purpose?: string | undefined;
    note: string;
    allow_similar?: boolean | undefined;
    steps: DraftSopStepInput[];
  },
) {
  const title = input.title.trim().slice(0, 120);
  if (!title) agentFail('请填写 SOP 名称');
  const note = input.note.trim().slice(0, 2000) || '由外部 Agent 起草';
  const prevSkills = new Map<string, SkillRef[]>();
  const prevTools = new Map<string, StepToolBinding[]>();
  const prevFanOut = new Map<string, StepFanOut | null>();
  if (input.playbook_id && input.steps.some((s) => (s.skill === undefined && s.skills === undefined) || s.tools === undefined || s.fanOut === undefined)) {
    const pid = validUuid(input.playbook_id);
    const p = await db
      .from('workbench_playbooks')
      .select('id,current_version')
      .eq('id', pid)
      .maybeSingle();
    if (p.data) {
      const vs = await db
        .from('workbench_versions')
        .select('version,steps')
        .eq('playbook_id', pid)
        .order('version', { ascending: false })
        .limit(30);
      const current = vs.data?.find((x) => x.version === p.data!.current_version) ?? vs.data?.[0];
      if (current) {
        try {
          for (const prev of z.array(stepSchema).parse(current.steps)) {
            prevSkills.set(prev.id, stepSkillsOf(prev));
            if (prev.tools?.length) prevTools.set(prev.id, prev.tools);
            if (prev.fanOut?.enabled) prevFanOut.set(prev.id, prev.fanOut);
          }
        } catch {
          // 忽略旧版非标准步骤解析错误，避免阻塞出新版
        }
      }
    }
  }
  const parsedSteps: WorkflowStep[] = normalizeSteps(
    input.steps.map((s, i) => {
      const stepId = s.id?.trim() || `s${i + 1}`;
      const tools = s.tools !== undefined ? s.tools : prevTools.get(stepId);
      const fanOut = s.fanOut !== undefined ? s.fanOut : prevFanOut.get(stepId);
      const mergedSkills = s.skills !== undefined || s.skill !== undefined
        ? stepSkillsOf({ skill: s.skill, skills: s.skills })
        : (prevSkills.get(stepId) ?? []);
      return stepSchema.parse({
        id: stepId,
        title: s.title.trim().slice(0, 120),
        detail: s.detail.slice(0, 2000),
        kind: s.kind ?? 'work',
        requiresConfirmation: !!s.requiresConfirmation,
        pauseOnQuestion: !!s.pauseOnQuestion,
        needs: s.needs ?? [],
        ask: (s.ask ?? '').slice(0, 500),
        output: s.output ?? '文档',
        outputName: (s.outputName ?? '').slice(0, 120),
        outputPath: cleanCategory(s.outputPath ?? ''),
        skill: mergedSkills[0] ?? null,
        ...(mergedSkills.length ? { skills: mergedSkills } : {}),
        ...(tools?.length ? { tools } : {}),
        ...(fanOut?.enabled ? { fanOut } : {}),
      });
    }),
  );

  if (input.playbook_id) {
    const pid = validUuid(input.playbook_id);
    if (input.revision === undefined) agentFail('出新版必须提供当前 SOP 的 revision（先用 get_sop 读取）');
    const r = await db.rpc('publish_workbench_version', {
      p_id: pid,
      p_revision: input.revision,
      p_steps: asJson(parsedSteps),
      p_note: note,
    });
    if (r.error) throw new AgentError(r.error.message || '发布新版本失败，请刷新 SOP 的 revision');
    if (input.purpose !== undefined) {
      await db.from('workbench_playbooks').update({ purpose: input.purpose.trim().slice(0, 500) }).eq('id', pid);
    }
    return {
      id: pid,
      mode: 'new_version',
      status: 'trial',
      version: r.data,
      steps_count: parsedSteps.length,
      note: '已保存为新版本（试跑中），需由机主在工作台试跑后才能固化',
    };
  }

  const [pbs, vs] = await Promise.all([
    db.from('workbench_playbooks').select('id,title,current_version').limit(50),
    db.from('workbench_versions').select('playbook_id,version,steps').order('version', { ascending: false }).limit(200),
  ]);
  if (pbs.error || vs.error) agentFail('读取现有 SOP 失败');
  const existing = (pbs.data ?? []).map((p) => {
    const v = (vs.data ?? []).find((x) => x.playbook_id === p.id && x.version === p.current_version);
    const steps = z.array(stepSchema).catch([]).parse(v?.steps ?? []);
    return { id: p.id, title: p.title, steps };
  });
  const similar = similarSops(title, parsedSteps, existing);
  if (similar.length && !input.allow_similar) {
    agentFail(
      `已存在相似 SOP：${similar.map((s) => `「${s.title}」（${s.id}）`).join('、')}。建议直接在已有 SOP 上出新版；如确认需新建一套，请传 allow_similar: true`,
    );
  }

  const p = await db
    .from('workbench_playbooks')
    .insert({ owner_id: userId, title, purpose: (input.purpose ?? '').trim().slice(0, 500), status: 'trial' })
    .select('id,title,revision,status')
    .single();
  if (p.error || !p.data) agentFail('新建 SOP 失败');
  const v = await db.from('workbench_versions').insert({
    owner_id: userId,
    playbook_id: p.data.id,
    version: 1,
    steps: asJson(parsedSteps),
    change_note: note,
  });
  if (v.error) agentFail('保存 SOP 步骤失败');

  return {
    id: p.data.id,
    mode: 'create',
    title: p.data.title,
    status: 'trial',
    version: 1,
    revision: p.data.revision,
    steps_count: parsedSteps.length,
    note: '已新建为试跑中 SOP，需由机主在工作台试跑后才能固化',
  };
}

export async function agentListKnowledge(
  { db }: Caller,
  input: { folder?: string | undefined; kind?: 'knowledge' | 'business' | 'client' | undefined; limit?: number | undefined; offset?: number | undefined } = {},
) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  let q = db
    .from('workbench_materials')
    .select('id,kind,title,category,path,source,content,updated_at')
    .is('deleted_at' as never, null)
    .order('updated_at', { ascending: false });
  if (input.folder?.trim()) q = q.eq('category', input.folder.trim());
  if (input.kind) q = q.eq('kind', input.kind);
  q = offset > 0 ? q.range(offset, offset + limit - 1) : q.limit(limit);
  const r = await q;
  if (r.error) agentFail('读取知识库目录失败');
  return (r.data ?? []).map((m) => ({
    id: m.id,
    kind: m.kind,
    title: m.title,
    folder: m.category,
    path: m.path ?? '',
    source: m.source ?? '',
    chars: m.content.length,
    updated_at: m.updated_at,
  }));
}

export async function agentListKnowledgeFolders({ db }: Caller) {
  const [ms, st] = await Promise.all([
    db.from('workbench_materials').select('category').eq('kind', 'knowledge').is('deleted_at' as never, null).limit(1000),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (ms.error || st.error) agentFail('读取知识库文件夹失败');
  const kb = kbShape.parse(st.data?.kb ?? {});
  const cats = (ms.data ?? []).map((m) => m.category);
  return {
    folders: knownPaths(cats, kb.folders),
    custom_folders: kb.folders,
    preset: [...PRESET_CATEGORIES],
  };
}

export async function agentCreateKnowledge(
  { db, userId }: Caller,
  input: {
    title: string;
    content: string;
    kind?: 'knowledge' | 'business' | 'client' | undefined;
    category?: string | undefined;
    source?: string | undefined;
    path?: string | undefined;
  },
) {
  const title = input.title.replace(/\u0000/g, '').trim().slice(0, 120);
  const content = input.content.replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
  if (!title) agentFail('请填写文件标题');
  if (!content) agentFail('请填写文件内容');
  const kind = input.kind ?? 'knowledge';
  const category = cleanCategory(input.category ?? '');
  const r = await db
    .from('workbench_materials')
    .insert({
      owner_id: userId,
      kind,
      category,
      title,
      content,
      source: (input.source ?? '').trim().slice(0, 200) || '外部 Agent 新建',
      path: (input.path ?? '').trim().slice(0, 300),
    })
    .select('id,kind,title,category,path,source,updated_at')
    .single();
  if (r.error || !r.data) agentFail('文件没有保存成功，请重试');
  if (kind === 'knowledge') await ensureFolderRecorded(db, userId, category);
  await syncMirrorSafe(db, userId);
  return {
    id: r.data.id,
    kind: r.data.kind,
    title: r.data.title,
    folder: r.data.category,
    path: r.data.path ?? '',
    source: r.data.source ?? '',
    chars: content.length,
    updated_at: r.data.updated_at,
  };
}

export async function agentUpdateKnowledge(
  { db, userId }: Caller,
  input: { id: string; title?: string | undefined; content?: string | undefined; category?: string | undefined },
) {
  const id = validUuid(input.id);
  const patch: { title?: string; content?: string; category?: string; updated_at: string } = {
    updated_at: new Date().toISOString(),
  };
  let changed = false;
  if (input.title !== undefined) {
    const cleanTitle = input.title.replace(/\u0000/g, '').trim().slice(0, 120);
    if (!cleanTitle) agentFail('文件标题不能为空');
    patch.title = cleanTitle;
    changed = true;
  }
  if (input.content !== undefined) {
    const cleanContent = input.content.replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
    if (!cleanContent) agentFail('文件内容不能为空');
    patch.content = cleanContent;
    changed = true;
  }
  let cleanCat: string | undefined;
  if (input.category !== undefined) {
    cleanCat = cleanCategory(input.category);
    patch.category = cleanCat;
    changed = true;
  }
  if (!changed) agentFail('请至少提供要修改的 title、content 或 category');

  const r = await db
    .from('workbench_materials')
    .update(patch)
    .eq('id', id)
    .is('deleted_at' as never, null)
    .select('id,kind,title,category,updated_at');
  if (r.error) agentFail('更新知识库文件失败');
  const row = r.data?.[0];
  if (!row) agentFail('没找到这份知识库文件（或已在回收站中）');
  if (cleanCat && row.kind === 'knowledge') await ensureFolderRecorded(db, userId, cleanCat);
  await syncMirrorSafe(db, userId);
  return { id: row.id, title: row.title, folder: row.category, updated_at: row.updated_at };
}

export async function agentSearchKnowledge({ db }: Caller, query: string) {
  const q = query.replace(/[,()%_\\"*]/g, ' ').trim();
  if (q.length < 2) return [];
  const r = await db
    .from('workbench_materials')
    .select('id,title,category,path,source,content')
    .is('deleted_at' as never, null)
    .or(`title.ilike.%${q}%,path.ilike.%${q}%,content.ilike.%${q}%`)
    .limit(20);
  if (r.error) agentFail('搜索没有成功');
  return (r.data ?? []).map((m) => {
    const at = m.content.indexOf(q);
    return {
      id: m.id,
      title: m.title,
      folder: m.category,
      path: m.path ?? '',
      source: m.source ?? '',
      snippet: (at >= 0 ? m.content.slice(Math.max(0, at - 60), at + 140) : m.content.slice(0, 200)).replace(/\s+/g, ' '),
    };
  });
}

export async function agentReadKnowledge({ db }: Caller, id: string) {
  const r = await db
    .from('workbench_materials')
    .select('id,title,category,path,source,content,updated_at')
    .eq('id', validUuid(id))
    .is('deleted_at' as never, null)
    .maybeSingle();
  if (r.error) agentFail('读取资料失败');
  if (!r.data) agentFail('没找到这份资料');
  return {
    id: r.data.id,
    title: r.data.title,
    folder: r.data.category,
    path: r.data.path ?? '',
    source: r.data.source ?? '',
    content: r.data.content.slice(0, 60000),
    truncated: r.data.content.length > 60000,
    updated_at: r.data.updated_at,
  };
}

// 外部 Agent 删除知识库资料：只移入回收站（可恢复），绝不彻底销毁，也不碰电脑原文件。
export async function agentTrashKnowledge({ db, userId }: Caller, ids: string[]) {
  const clean = [...new Set(ids.map(validUuid))];
  if (!clean.length) agentFail('请提供要移入回收站的资料编号');
  const now = new Date().toISOString();
  const r = await db
    .from('workbench_materials')
    .update({ deleted_at: now, updated_at: now } as never)
    .in('id', clean)
    .is('deleted_at' as never, null)
    .select('id,title');
  if (r.error) agentFail('移入回收站失败');
  const moved = r.data ?? [];
  if (!moved.length) agentFail('没找到这份资料');
  await syncMirrorSafe(db, userId);
  return { moved: moved.length, items: moved, recoverable: true, note: '已移入知识库回收站，机主可在工作台随时恢复或彻底删除' };
}

export async function agentListKnowledgeTrash(
  { db }: Caller,
  input: { limit?: number | undefined; offset?: number | undefined } = {},
) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  let q = db
    .from('workbench_materials')
    .select('id,kind,title,category,path,source,content,deleted_at')
    .not('deleted_at' as never, 'is', null)
    .order('deleted_at', { ascending: false });
  q = offset > 0 ? q.range(offset, offset + limit - 1) : q.limit(limit);
  const r = await q;
  if (r.error) agentFail('读取知识库回收站失败');
  const rows = (r.data ?? []) as unknown as {
    id: string;
    kind: string;
    title: string;
    category: string;
    path: string;
    source: string;
    content: string;
    deleted_at: string | null;
  }[];
  return rows.map((m) => ({
    id: m.id,
    kind: m.kind,
    title: m.title,
    folder: m.category,
    path: m.path ?? '',
    source: m.source ?? '',
    chars: m.content.length,
    deleted_at: m.deleted_at,
  }));
}

export async function agentRestoreKnowledge({ db, userId }: Caller, ids: string[]) {
  const clean = [...new Set(ids.map(validUuid))];
  if (!clean.length) agentFail('请提供要恢复的资料编号');
  const trashed = await db
    .from('workbench_materials')
    .select('id,title,path')
    .in('id', clean)
    .not('deleted_at' as never, 'is', null);
  if (trashed.error) agentFail('读取回收站失败');
  const trashedRows = (trashed.data ?? []) as unknown as { id: string; title: string; path: string }[];
  if (!trashedRows.length) agentFail('回收站里没找到这些资料');
  const paths = [...new Set(trashedRows.map((m) => m.path).filter(Boolean))];
  const active = paths.length
    ? await db.from('workbench_materials').select('path').is('deleted_at' as never, null).in('path', paths)
    : { data: [], error: null };
  if (active.error) agentFail('检查已有文件失败');
  const taken = new Set(((active.data ?? []) as unknown as { path: string }[]).map((m) => m.path));
  const restored: { id: string; title: string }[] = [];
  const now = new Date().toISOString();
  for (const m of trashedRows) {
    const patch: Record<string, unknown> = { deleted_at: null, updated_at: now };
    if (m.path) {
      let target = m.path;
      if (taken.has(target)) {
        target = `恢复/${m.id.slice(0, 8)}/${m.path}`.slice(0, 500);
        patch['path'] = target;
      }
      taken.add(target);
    }
    const r = await db.from('workbench_materials').update(patch as never).eq('id', m.id).not('deleted_at' as never, 'is', null);
    if (r.error) agentFail('恢复失败，请重试');
    restored.push({ id: m.id, title: m.title });
  }
  await syncMirrorSafe(db, userId);
  return { restored: restored.length, items: restored };
}

export async function agentProposeKnowledgeCategory(
  { db }: Caller,
  changes: { id: string; category: string }[],
) {
  if (!changes.length) agentFail('请提供至少一条分类建议');
  const dedup = new Map<string, string>();
  for (const ch of changes.slice(0, 100)) {
    const id = validUuid(ch.id);
    dedup.set(id, cleanCategory(ch.category) || UNSORTED);
  }
  const byCategory = new Map<string, string[]>();
  for (const [id, category] of dedup) {
    byCategory.set(category, [...(byCategory.get(category) ?? []), id]);
  }
  const updatedItems: { id: string; title: string; proposed_category: string }[] = [];
  for (const [category, ids] of byCategory) {
    const r = await db
      .from('workbench_materials')
      .update({ proposed_category: category, updated_at: new Date().toISOString() })
      .in('id', ids)
      .eq('kind', 'knowledge')
      .is('deleted_at' as never, null)
      .select('id,title,proposed_category');
    if (r.error) agentFail('保存分类建议失败');
    for (const row of r.data ?? []) {
      updatedItems.push({ id: row.id, title: row.title, proposed_category: row.proposed_category ?? category });
    }
  }
  if (!updatedItems.length) agentFail('没有匹配到可归类的知识库文件');
  return {
    updated: updatedItems.length,
    items: updatedItems,
    note: '已写入待确认分类方案（proposed_category），不会直接改动已固化分类，需机主在知识库页点头生效',
  };
}

export async function agentFindKnowledgeDuplicates({ db }: Caller, ids?: string[]) {
  const onlyIds = ids?.length ? new Set(ids.map(validUuid)) : null;
  const [ms, st] = await Promise.all([
    db
      .from('workbench_materials')
      .select('id,title,category,path,content,created_at,updated_at')
      .eq('kind', 'knowledge')
      .is('deleted_at' as never, null)
      .limit(1000),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (ms.error) agentFail('查重没有成功，请重试');
  const rows = (ms.data ?? []) as unknown as {
    id: string;
    title: string;
    category: string;
    path: string;
    content: string;
    created_at: string;
    updated_at: string;
  }[];
  const docs: DupDoc[] = rows.map((m) => ({
    id: m.id,
    title: m.title,
    content: m.content,
    category: m.category,
    path: m.path,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
  }));
  const byId = new Map(rows.map((m) => [m.id, m]));
  return findDuplicates(docs, kbShape.parse(st.data?.kb ?? {}).dupOk)
    .filter((g) => !onlyIds || g.ids.some((id) => onlyIds.has(id)))
    .slice(0, 50)
    .map((g) => ({
      kind: g.kind,
      keep_id: g.keepId,
      reason: g.reason,
      files: g.ids.flatMap((id) => {
        const m = byId.get(id);
        return m
          ? [{
              id,
              title: m.title,
              folder: m.category,
              path: m.path,
              updated_at: m.updated_at,
              chars: m.content.length,
              opening: m.content.replace(/\s+/g, ' ').slice(0, 140),
            }]
          : [];
      }),
    }));
}

export async function agentListResults({ db }: Caller, taskId: string | undefined, limit: number, offset = 0) {
  const lim = Math.min(Math.max(limit, 1), 50);
  const off = Math.max(offset, 0);
  let q = db
    .from('workbench_results')
    .select('id,task_id,title,kind,summary,created_at')
    .eq('sample', false)
    .order('created_at', { ascending: false });
  if (taskId) q = q.eq('task_id', validUuid(taskId));
  q = off > 0 ? q.range(off, off + lim - 1) : q.limit(lim);
  const r = await q;
  if (r.error) agentFail('读取成果失败');
  return r.data ?? [];
}

export async function agentReadResult({ db }: Caller, id: string) {
  const r = await db
    .from('workbench_results')
    .select('id,task_id,title,kind,summary,content,created_at')
    .eq('id', validUuid(id))
    .maybeSingle();
  if (r.error) agentFail('读取成果失败');
  if (!r.data) agentFail('没找到这份成果');
  return r.data;
}

// 只是把事情放进任务清单（可选挂接母任务与排期）：理解、定 SOP/Skill、开始，都要机主本人在工作台里点。
export async function agentCreateTask(
  { db, userId }: Caller,
  raw: string | {
    request: string;
    parent_id?: string | undefined;
    start_at?: string | undefined;
    due_date?: string | undefined;
    project?: string | undefined;
    priority?: (typeof PRIORITIES)[number] | undefined;
    horizon?: (typeof HORIZONS)[number] | undefined;
    fan_out_origin?: { source_task_id: string; source_step_id: string; source_item_id: string } | undefined;
  },
) {
  const input = typeof raw === 'string' ? { request: raw } : raw;
  const text = input.request.trim();
  if (!text) agentFail('请填写任务内容');
  const startAt = input.start_at ? (DATETIME_RE.test(input.start_at) ? input.start_at : agentFail('start_at 格式不正确，请使用 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM')) : undefined;
  const dueDate = input.due_date ? (DATETIME_RE.test(input.due_date) ? input.due_date : agentFail('due_date 格式不正确，请使用 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM')) : undefined;
  const fanOutOrigin = input.fan_out_origin
    ? {
        sourceTaskId: validUuid(input.fan_out_origin.source_task_id),
        sourceStepId: input.fan_out_origin.source_step_id.trim().slice(0, 80),
        sourceItemId: input.fan_out_origin.source_item_id.trim().slice(0, 80),
      }
    : undefined;
  if (fanOutOrigin && (!fanOutOrigin.sourceStepId || !fanOutOrigin.sourceItemId)) {
    agentFail('fan_out_origin 必须包含有效的 source_step_id 与 source_item_id');
  }

  let parentId: string | undefined;
  let existingKb: ReturnType<typeof kbShape.parse> | null = null;
  if (input.parent_id || startAt || dueDate || fanOutOrigin) {
    const [stRes, allTaskIdsRes] = await Promise.all([
      db.from('workbench_settings').select('kb').maybeSingle(),
      input.parent_id ? db.from('workbench_tasks').select('id').limit(2000) : Promise.resolve({ data: [], error: null }),
    ]);
    if (stRes.error || allTaskIdsRes.error) agentFail('校验任务层级失败');
    existingKb = kbShape.parse(stRes.data?.kb ?? {});
    if (input.parent_id) {
      parentId = validUuid(input.parent_id);
      const ownedIds = new Set((allTaskIdsRes.data ?? []).map((x) => x.id));
      if (!ownedIds.has(parentId)) agentFail('没找到目标母任务，或无权挂接到该任务');
      const fakeId = '00000000-0000-4000-8000-000000000000';
      const items: Pick<Layout, 'id' | 'parentId'>[] = [
        ...(allTaskIdsRes.data ?? []).map((x) => ({ id: x.id, parentId: existingKb!.taskMeta[x.id]?.parentId ?? null })),
        { id: fakeId, parentId: null },
      ];
      const chk = canReparent(items, fakeId, parentId);
      if (!chk.ok) agentFail(chk.reason ?? '母子层级校验未通过');
    }
  }

  const state = initialTask(text, {});
  const r = await db
    .from('workbench_tasks')
    .insert({
      owner_id: userId,
      title: text.slice(0, 40),
      ...(input.project ? { project: cleanProject(input.project) } : {}),
      ...(input.priority ? { priority: input.priority } : {}),
      ...(input.horizon ? { horizon: input.horizon } : {}),
      state: asJson(state),
    })
    .select('id,title,project,priority,horizon,revision,state,updated_at')
    .single();
  if (r.error || !r.data) agentFail('没有建成，请重试');

  if (existingKb && (parentId || startAt || dueDate || fanOutOrigin)) {
    const now = new Date().toISOString();
    const nextMeta = {
      ...existingKb.taskMeta,
      [r.data.id]: {
        ...(parentId ? { parentId } : {}),
        ...(startAt ? { startAt } : {}),
        ...(dueDate ? { dueDate } : {}),
        ...(fanOutOrigin ? { fanOutOrigin } : {}),
        updatedAt: now,
      },
    };
    const up = await db.from('workbench_settings').upsert({ owner_id: userId, kb: asJson({ ...existingKb, taskMeta: nextMeta }), updated_at: now });
    if (up.error) agentFail('任务已创建，但母子层级或排期保存失败');
  }

  return {
    ...taskBrief(r.data),
    parent_id: parentId ?? null,
    start_at: startAt ?? null,
    due_date: dueDate ?? null,
    ...(fanOutOrigin ? { fan_out_origin: fanOutOrigin } : {}),
  };
}

// 机主的 Skill：账号里保存的，加上本机版接入的文件夹（只读名称与说明，不返回正文）。
export async function agentListSkills({ db }: Caller) {
  const rows = await db.from('workbench_skills').select('id,name,description').order('created_at', { ascending: false }).limit(100);
  const saved = (rows.data ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description }));
  if (serverAuthMode() !== 'local') return { available: true, saved, dirs: [] };
  const { listSkills } = await import('./skills.server');
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  const dirs = kbShape.parse(st.data?.kb ?? {}).skillDirs;
  return {
    available: true,
    saved,
    dirs: await Promise.all(
      dirs.map(async (dir) => ({
        dir,
        skills: (await listSkills(dir)).map((s) => ({ name: s.name, title: s.title, description: s.description })),
      })),
    ),
  };
}

export async function agentReadSkill(
  { db }: Caller,
  input: { id?: string | undefined; dir?: string | undefined; name?: string | undefined },
) {
  if (input.id) {
    const r = await db
      .from('workbench_skills')
      .select('id,name,description,content,updated_at')
      .eq('id', validUuid(input.id))
      .maybeSingle();
    if (r.error) agentFail('读取 Skill 失败');
    if (!r.data) agentFail('这个 Skill 已经不在了');
    const cut = truncateSkill(r.data.content);
    return {
      source: 'saved' as const,
      id: r.data.id,
      name: r.data.name,
      description: r.data.description,
      content: cut.text,
      truncated: cut.truncated,
      updated_at: r.data.updated_at,
    };
  }
  if (input.dir && input.name) {
    if (serverAuthMode() !== 'local') agentFail('本机文件夹里的 Skill 只能在本机版工作台里读取');
    const st = await db.from('workbench_settings').select('kb').maybeSingle();
    const dirs = kbShape.parse(st.data?.kb ?? {}).skillDirs;
    const { readSkill } = await import('./skills.server');
    const skill = await readSkill({ dir: input.dir, name: input.name }, dirs);
    return {
      source: 'local_dir' as const,
      dir: input.dir,
      name: input.name,
      title: skill.title,
      content: skill.text,
    };
  }
  agentFail('请提供账号 Skill 的 id，或提供本机 Skill 的 dir 与 name');
}

export async function agentSaveSkill(
  { db, userId }: Caller,
  input: { id?: string | undefined; name?: string | undefined; content: string },
) {
  const parsed = savedSkillInput.safeParse({
    ...(input.id ? { id: input.id } : {}),
    name: input.name ?? '',
    content: input.content,
  });
  if (!parsed.success) agentFail(parsed.error.issues[0]?.message ?? 'Skill 内容不符合要求');
  const fields = savedSkillFields(parsed.data);
  if (parsed.data.id) {
    const r = await db
      .from('workbench_skills')
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq('id', parsed.data.id)
      .select('id,name,description')
      .maybeSingle();
    if (r.error) agentFail('保存 Skill 失败');
    if (!r.data) agentFail('没找到这个 Skill');
    return { id: r.data.id, name: r.data.name, description: r.data.description, created: false };
  }
  const have = await db.from('workbench_skills').select('id').limit(SAVED_SKILL_LIMIT);
  if ((have.data ?? []).length >= SAVED_SKILL_LIMIT) agentFail(`最多保存 ${SAVED_SKILL_LIMIT} 个 Skill，请先删掉不用的`);
  const r = await db
    .from('workbench_skills')
    .insert({ owner_id: userId, ...fields })
    .select('id,name,description')
    .single();
  if (r.error || !r.data) agentFail('保存 Skill 失败');
  return { id: r.data.id, name: r.data.name, description: r.data.description, created: true };
}

// 外部 Agent 只能看到有哪些连接器、各开放了哪些动作，不能通过这里执行任何动作，也看不到连接状态和凭据。
export async function agentListConnectors(_caller: Caller) {
  const { FEISHU } = await import('./connectors/connector');
  return {
    connectors: [FEISHU].map((c) => ({
      id: c.id,
      title: c.title,
      actions: c.actions.filter((a) => a.risk !== 'setup').map((a) => ({ id: a.id, title: a.title, risk: a.risk })),
    })),
    note: 'Read-only listing. Connector actions can only be run by the owner inside the workbench.',
  };
}

// 外部 Agent 读机主提过的调优意见（只读）：内外 Agent 读同一份记录。不能通过这里确认、修改或删除任何一条。
export async function agentListTuning({ db }: Caller, input: { status?: string; target?: string }) {
  const { tuneStage } = await import('./tuning');
  const rows = await db
    .from('workbench_memories')
    .select('id,rule,said,rationale,status,target,category,playbook_title,step_title,task_id,source,remark_id,evidence,updated_at')
    .order('updated_at', { ascending: false })
    .limit(200);
  if (rows.error) agentFail('没有读到调优记录');
  return (rows.data ?? [])
    .filter((m) => (!input.status || m.status === input.status) && (!input.target || m.target === input.target))
    .map((m) => ({
      id: m.id,
      rule: m.rule,
      owner_said: m.said,
      why: m.rationale,
      signal: memorySignal(m.evidence),
      exemplar: memoryExemplar(m.evidence),
      status: m.status,
      status_text: tuneStage(m.status),
      target: m.target,
      category: m.category,
      sop: m.playbook_title,
      step: m.step_title,
      task_id: m.task_id,
      source: m.source,
      from_remark: m.remark_id,
      updated_at: m.updated_at,
    }));
}

export async function agentProposeTuning(
  { db, userId }: Caller,
  input: {
    rule: string;
    target: (typeof TUNE_TARGETS)[number];
    category?: string | undefined;
    rationale?: string | undefined;
    said?: string | undefined;
    task_id?: string | undefined;
    playbook_id?: string | undefined;
    step_title?: string | undefined;
    target_ref?: string | undefined;
    signal?: 'positive' | 'negative' | undefined;
    exemplar_ref?: string | undefined;
    exemplar_snippet?: string | undefined;
  },
) {
  const rule = input.rule.trim().slice(0, 600);
  if (rule.length < 2) agentFail('调优规则至少需要 2 个字');
  const key = dedupeRuleKey(rule);
  if (!key) agentFail('调优规则内容不能为空');

  const taskId = input.task_id ? validUuid(input.task_id) : null;
  const playbookId = input.playbook_id ? validUuid(input.playbook_id) : null;

  const [memRes, skillRes, allPbsRes, pbRes, verRes] = await Promise.all([
    db.from('workbench_memories').select('id,rule,playbook_id').neq('status', 'dismissed').limit(200),
    db.from('workbench_skills').select('id,name').limit(100),
    db.from('workbench_playbooks').select('id,title').order('created_at', { ascending: false }).limit(50),
    playbookId ? db.from('workbench_playbooks').select('id,title,current_version').eq('id', playbookId).maybeSingle() : Promise.resolve({ data: null, error: null }),
    playbookId ? db.from('workbench_versions').select('playbook_id,version,steps').eq('playbook_id', playbookId).order('version', { ascending: false }).limit(20) : Promise.resolve({ data: [], error: null }),
  ]);
  if (memRes.error) agentFail('检查已有调优意见失败');
  if (playbookId && (pbRes.error || !pbRes.data)) agentFail('没找到对应的 SOP');

  const dup = (memRes.data ?? []).find((m) => (m.playbook_id === null || m.playbook_id === playbookId) && dedupeRuleKey(m.rule) === key);
  if (dup) {
    return { duplicate: true, existing_id: dup.id, rule: dup.rule, note: '已存在相同意思的调优意见，未重复写入' };
  }

  const playbook = pbRes.data ?? null;
  const allPlaybooks = (allPbsRes.data ?? []).map((p) => ({ id: p.id, title: p.title }));
  const version = playbook ? (verRes.data ?? []).find((v) => v.version === playbook.current_version) : null;
  const steps = version ? z.array(stepSchema).catch([]).parse(version.steps) : [];
  const skills = (skillRes.data ?? []).map((s) => ({ id: s.id, name: s.name }));
  const where = settleTarget(
    { target: input.target, ref_name: input.target_ref ?? (input.target === 'knowledge' ? '业务口径' : '') },
    { playbook: !!playbook, playbooks: allPlaybooks, skills },
  );
  const newSop = where.target === 'sop' && isNewSopRef(where.ref);
  const matchedOtherPb = where.target === 'sop' && !newSop && /^[0-9a-f-]{36}$/i.test(where.ref) && where.ref !== playbook?.id
    ? allPlaybooks.find((p) => p.id === where.ref)
    : undefined;
  const finalPbId = newSop ? null : (matchedOtherPb?.id ?? playbook?.id ?? null);
  const finalPbTitle = newSop ? '' : (matchedOtherPb?.title ?? playbook?.title ?? '');
  const matchedStep = !newSop && !matchedOtherPb && input.step_title?.trim()
    ? steps.find((st) => st.title === input.step_title || st.title.includes(input.step_title!) || input.step_title!.includes(st.title))
    : undefined;
  const finalRef = where.target === 'sop' ? (newSop ? where.ref : '') : where.ref;

  const now = new Date().toISOString();
  const signal = input.signal === 'positive' ? 'positive' : 'negative';
  const ev = signal === 'positive'
    ? buildPositiveEvidence({
        exemplarRef: input.exemplar_ref || (taskId ? `task:${taskId}` : ''),
        exemplarSnippet: input.exemplar_snippet,
        title: (input.step_title || finalPbTitle || '标杆样张').trim(),
      })
    : [];
  const ins = await db
    .from('workbench_memories')
    .insert({
      owner_id: userId,
      playbook_id: finalPbId,
      playbook_title: finalPbTitle,
      step_id: matchedStep?.id ?? '',
      step_title: newSop ? '' : (matchedStep?.title ?? (input.step_title ?? '').trim().slice(0, 120)),
      category: normalizeCategory(input.category ?? '其他'),
      rule,
      rationale: (input.rationale ?? '').trim().slice(0, 600),
      status: 'pending',
      enabled: true,
      source: taskId ? 'task_tune' : 'chat',
      evidence_count: 1,
      evidence: asJson(ev),
      window_days: 7,
      target: where.target,
      target_ref: finalRef,
      task_id: taskId,
      said: (input.said ?? '').trim().slice(0, 2000),
      created_at: now,
      updated_at: now,
    })
    .select('id,rule,status,target,target_ref')
    .single();
  if (ins.error || !ins.data) agentFail('保存调优建议失败');
  return {
    duplicate: false,
    id: ins.data.id,
    rule: ins.data.rule,
    status: ins.data.status,
    target: ins.data.target,
    target_ref: ins.data.target_ref,
    note: '已记入待确认调优意见（pending），需机主在工作台点头采纳后才生效',
  };
}

// 外部 Agent 读机主在各件事里说过的原话（只读），带前后关联：内外 Agent 读同一份。
export async function agentListRemarks({ db }: Caller, input: { taskId?: string; kind?: string }) {
  let q = db
    .from('workbench_remarks')
    .select('id,task_id,step_id,step_title,kind,said,asked,parent_id,status,created_at')
    .order('created_at', { ascending: false })
    .limit(200);
  if (input.taskId) q = q.eq('task_id', validUuid(input.taskId));
  if (input.kind) q = q.eq('kind', input.kind);
  const rows = await q;
  if (rows.error) agentFail('没有读到记录');
  return (rows.data ?? []).map((r) => ({
    id: r.id,
    task_id: r.task_id,
    step: r.step_title,
    kind: r.kind,
    ai_asked: r.asked,
    owner_said: r.said,
    parent_id: r.parent_id,
    status: r.status,
    status_text: r.status === 'raw' ? '还没整理' : r.status === 'sorted' ? '已整理成调优意见' : '只管那一次',
    at: r.created_at,
  }));
}

// 外部 Agent 读知识库里互相打架的地方（只读）。还没对齐的不许自己挑一边，要问机主。
export async function agentListConflicts({ db }: Caller, input: { status: 'open' | 'resolved' | 'all' }) {
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  if (st.error) agentFail('没有读到记录');
  const all = kbShape.parse(st.data?.kb ?? {}).conflicts.filter((c) => c.status !== 'ignored');
  return all
    .filter((c) => input.status === 'all' || (input.status === 'open' ? c.status === 'open' : c.status === 'resolved'))
    .map((c) => ({
      id: c.id,
      topic: c.topic,
      why: c.why,
      status: c.status,
      status_text: c.status === 'open' ? '机主还没对齐，不要自己挑一边' : `机主已定：以《${c.keep === 'b' ? c.b.title : c.a.title}》为准`,
      a: { file_id: c.a.id, title: c.a.title, quote: c.a.quote },
      b: { file_id: c.b.id, title: c.b.title, quote: c.b.quote },
      owner_note: c.note,
      at: c.at,
    }));
}

// 单次聚合增量回写：合并知识库新建/追加、待确认调优/样张、任务建卡或上下文补充，降低多步漏写概率。
export async function agentSyncWorkbenchDelta(caller: Caller, rawInput: unknown) {
  const input = workbenchDeltaInputSchema.parse(rawInput ?? {});
  if (!hasAnyDelta(input)) {
    agentFail('请至少提供一项知识库、调优意见或任务增量');
  }

  const applied: WorkbenchDeltaApplied = { knowledge: [], tuning: [], tasks: [] };
  const skipped: string[] = [];
  const errors: string[] = [];

  for (const k of input.knowledge_updates) {
    try {
      if (k.mode === 'create' || !k.id) {
        const title = k.title?.trim() || '外部同步资料';
        const created = await agentCreateKnowledge(caller, {
          title,
          content: k.content,
          ...(k.kind ? { kind: k.kind } : {}),
          ...(k.category ? { category: k.category } : {}),
          ...(k.source ? { source: k.source } : {}),
        });
        applied.knowledge.push({ id: created.id, title: created.title, mode: 'create', folder: created.folder });
      } else if (k.mode === 'append') {
        const existing = await agentReadKnowledge(caller, k.id);
        const appended = appendKnowledgeContent(existing.content, k.content);
        if (appended.duplicate) {
          skipped.push(`《${existing.title}》已有相同增量内容`);
          continue;
        }
        const updated = await agentUpdateKnowledge(caller, {
          id: existing.id,
          content: appended.content,
          ...(k.title ? { title: k.title } : {}),
          ...(k.category !== undefined ? { category: k.category } : {}),
        });
        applied.knowledge.push({ id: updated.id, title: updated.title, mode: 'append', folder: updated.folder });
      } else {
        const updated = await agentUpdateKnowledge(caller, {
          id: k.id,
          content: k.content,
          ...(k.title ? { title: k.title } : {}),
          ...(k.category !== undefined ? { category: k.category } : {}),
        });
        applied.knowledge.push({ id: updated.id, title: updated.title, mode: 'replace', folder: updated.folder });
      }
    } catch (e) {
      errors.push(`知识库(${k.title || k.id || k.mode})：${e instanceof Error ? e.message : '写入失败'}`);
    }
  }

  for (const t of input.tuning_notes) {
    try {
      const res = await agentProposeTuning(caller, {
        rule: t.rule,
        target: t.target,
        category: t.category,
        rationale: t.rationale,
        said: t.said,
        ...(t.task_id ? { task_id: t.task_id } : {}),
        ...(t.playbook_id ? { playbook_id: t.playbook_id } : {}),
        step_title: t.step_title,
        target_ref: t.target_ref,
        signal: t.signal,
        exemplar_ref: t.exemplar_ref,
        exemplar_snippet: t.exemplar_snippet,
      });
      if ('duplicate' in res && res.duplicate) {
        skipped.push(`调优「${t.rule.slice(0, 24)}」已存在`);
      } else if ('id' in res && typeof res.id === 'string') {
        applied.tuning.push({ id: res.id, rule: t.rule, target: t.target, signal: t.signal });
      }
    } catch (e) {
      errors.push(`调优(${t.rule.slice(0, 20)})：${e instanceof Error ? e.message : '提交失败'}`);
    }
  }

  for (const tk of input.task_updates) {
    try {
      if (tk.mode === 'create') {
        if (!tk.input?.trim()) agentFail('新建任务请填写 input 内容');
        const created = await agentCreateTask(caller, tk.input);
        applied.tasks.push({ id: created.id, title: created.title, mode: 'create', revision: 0 });
      } else {
        if (!tk.task_id) agentFail('补充任务上下文请提供 task_id');
        const [{ agentAttachTaskContext }, info] = await Promise.all([
          import('./agent-task-exec.server'),
          agentGetTask(caller, tk.task_id),
        ]);
        const rev = tk.revision ?? info.revision;
        const attached = await agentAttachTaskContext(caller, {
          taskId: tk.task_id,
          revision: rev,
          materialIds: tk.material_ids ?? [],
          note: tk.note ?? '',
        });
        applied.tasks.push({ id: attached.task_id, title: info.title, mode: 'attach', revision: attached.revision });
      }
    } catch (e) {
      errors.push(`任务(${tk.task_id || 'new'})：${e instanceof Error ? e.message : '更新失败'}`);
    }
  }

  await refreshLocalAgentSnapshotSafe(caller.db);
  const summary = input.summary?.trim() || '已完成工作台增量同步';
  const result = { ok: errors.length === 0, summary, applied, skipped, errors };
  return { ...result, receipt_markdown: formatSyncReceipt(result) };
}
