// 外部 Agent 能做的事：全量只读 + 知识库/Skill 维护 + 认领/交回任务理解与步骤产出 + 提 SOP 草稿与调优建议。
// 永远不替机主确认任务、固化 SOP、采纳调优、裁决冲突、执行连接器或彻底销毁数据。
import { z } from 'zod';
import { AgentError, agentFail, asJson, taskBrief, validUuid, waitingFor } from './agent-errors';
import { type Caller } from './caller.server';
import { serverCapabilities } from './edition';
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
import { KnowledgeRepository } from './knowledge-store.server';
import { memoryExemplar, memorySignal } from './memory-preferences';
import {
  createPlaybook,
  loadBusinessPlaybooksWithSteps,
  loadPlaybookVersions,
  saveDraftSteps,
  upsertSkill,
} from './methodology-store.server';
import { kbShape } from './settings-shape';
import { truncateSkill, type SkillRef } from './skills';
import { stepSkillsOf } from './sop-skill';
import {
  changeTaskLayout,
  createTask,
  getTask,
  listTasksLightweight,
  renameTasks,
} from './task-repo.server';
import { normalizeTaskTitle } from './task-naming';
import {
  DATETIME_RE,
  HORIZONS,
  PRIORITIES,
  WORKFLOW_STATUSES,
  cleanProject,
  type LayoutChange,
  type WorkflowStatus,
} from './task-tree';
import { proposeTuningNote } from './tuning-store.server';
import { TUNE_TARGETS, type TuneTarget } from './tuning';
import {
  needsUnderstanding,
  normalizeSteps,
  pendingWork,
  stepSchema,
  type StepExecutionStyle,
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
export { runWorkbenchAudit as agentRunWorkbenchAudit } from './workbench-audit.server';

function triggerLocalCloudSyncSafe(caller: Caller) {
  if (!serverCapabilities().cloudSyncEnabled || process.env['VITEST']) return;
  void import('./local-cloud-sync.server')
    .then(({ runBidirectionalSync }) => runBidirectionalSync(caller, { respectAutoFlag: true }))
    .catch(() => undefined);
}

export async function agentListTasks({ db, userId }: Caller, input: number | { limit?: number | undefined; offset?: number | undefined } = 20) {
  const rawLimit = typeof input === 'number' ? input : (input.limit ?? 20);
  const rawOffset = typeof input === 'number' ? 0 : (input.offset ?? 0);
  const limit = Math.min(Math.max(rawLimit, 1), 50);
  const offset = Math.max(rawOffset, 0);
  const [{ tasks }, st] = await Promise.all([
    listTasksLightweight(db, userId, { limit, offset }).catch((e) =>
      agentFail(e instanceof Error ? e.message : '读取任务失败'),
    ),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  const taskMeta = kbShape.parse(st.data?.kb ?? {}).taskMeta;
  return tasks.map((row) => {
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

export async function agentGetTask({ db, userId }: Caller, id: string) {
  const tid = validUuid(id);
  const detail = await getTask(db, userId, tid, { includeMeta: true }).catch((e) =>
    agentFail(e instanceof Error ? e.message : '读取任务失败'),
  );
  if (!detail) agentFail('没找到这件事');
  const { row, state: s, meta, childIds } = detail;
  return {
    ...taskBrief(row),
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
      ...(x.goal ? { goal: x.goal } : {}),
      ...(x.acceptance?.length ? { acceptance: x.acceptance } : {}),
      ...(x.executionStyle ? { executionStyle: x.executionStyle } : {}),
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

export async function agentListSops({ db, userId }: Caller) {
  const loaded = await loadBusinessPlaybooksWithSteps(db, userId, { limit: 100 }).catch((e) =>
    agentFail(e instanceof Error ? e.message : '读取 SOP 失败'),
  );
  return loaded.playbooks.map((p) => ({
    id: p.id,
    title: p.title,
    status: p.status === 'fixed' ? 'fixed' : 'trial',
    purpose: p.purpose,
    version: p.current_version,
    revision: p.revision,
  }));
}

export async function agentGetSop({ db }: Caller, id: string) {
  const pid = validUuid(id);
  const p = await db
    .from('workbench_playbooks')
    .select('id,title,status,purpose,current_version,revision')
    .eq('id', pid)
    .maybeSingle();
  if (p.error) agentFail('读取 SOP 失败');
  if (!p.data) agentFail('没找到这套 SOP');
  const vs = await loadPlaybookVersions(db, [p.data.id]).catch((e) =>
    agentFail(e instanceof Error ? e.message : '读取 SOP 步骤失败'),
  );
  if (!vs.length) agentFail('读取 SOP 步骤失败');
  const current = vs.find((x) => x.version === p.data!.current_version) ?? vs[0]!;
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
      ...(s.goal ? { goal: s.goal } : {}),
      ...(s.acceptance?.length ? { acceptance: s.acceptance } : {}),
      ...(s.executionStyle ? { executionStyle: s.executionStyle } : {}),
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
    versions: vs.map((v) => ({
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
  goal?: string | undefined;
  acceptance?: string[] | undefined;
  executionStyle?: StepExecutionStyle | undefined;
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
  const prevGoal = new Map<string, string>();
  const prevAcceptance = new Map<string, string[]>();
  const prevExecutionStyle = new Map<string, StepExecutionStyle>();
  if (
    input.playbook_id &&
    input.steps.some(
      (s) =>
        (s.skill === undefined && s.skills === undefined) ||
        s.tools === undefined ||
        s.fanOut === undefined ||
        s.goal === undefined ||
        s.acceptance === undefined ||
        s.executionStyle === undefined,
    )
  ) {
    const pid = validUuid(input.playbook_id);
    const p = await db
      .from('workbench_playbooks')
      .select('id,current_version')
      .eq('id', pid)
      .maybeSingle();
    if (p.data) {
      const vs = await loadPlaybookVersions(db, [pid]).catch(() => []);
      const current = vs.find((x) => x.version === p.data!.current_version) ?? vs[0];
      if (current) {
        try {
          for (const prev of z.array(stepSchema).parse(current.steps)) {
            prevSkills.set(prev.id, stepSkillsOf(prev));
            if (prev.tools?.length) prevTools.set(prev.id, prev.tools);
            if (prev.fanOut?.enabled) prevFanOut.set(prev.id, prev.fanOut);
            if (prev.goal) prevGoal.set(prev.id, prev.goal);
            if (prev.acceptance?.length) prevAcceptance.set(prev.id, prev.acceptance);
            if (prev.executionStyle) prevExecutionStyle.set(prev.id, prev.executionStyle);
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
      const goal = s.goal !== undefined ? s.goal.trim().slice(0, 400) : prevGoal.get(stepId);
      const acceptance =
        s.acceptance !== undefined
          ? s.acceptance.map((x) => x.trim().slice(0, 200)).filter(Boolean).slice(0, 8)
          : prevAcceptance.get(stepId);
      const executionStyle = s.executionStyle !== undefined ? s.executionStyle : prevExecutionStyle.get(stepId);
      const mergedSkills = s.skills !== undefined || s.skill !== undefined
        ? stepSkillsOf({ skill: s.skill, skills: s.skills })
        : (prevSkills.get(stepId) ?? []);
      return stepSchema.parse({
        id: stepId,
        title: s.title.trim().slice(0, 120),
        detail: s.detail.slice(0, 2000),
        ...(goal ? { goal } : {}),
        ...(acceptance?.length ? { acceptance } : {}),
        ...(executionStyle ? { executionStyle } : {}),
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
    const saved = await saveDraftSteps(db, userId, {
      playbookId: pid,
      revision: input.revision,
      steps: parsedSteps,
      note,
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
    }).catch((e) => agentFail(e instanceof Error ? e.message : '发布新版本失败，请刷新 SOP 的 revision'));
    return {
      id: pid,
      mode: 'new_version',
      status: saved.status,
      version: saved.version,
      steps_count: parsedSteps.length,
      note: '已保存为新版本（试跑中），需由机主在工作台试跑后才能固化',
    };
  }

  const created = await createPlaybook(db, userId, {
    title,
    purpose: input.purpose,
    steps: parsedSteps,
    note,
    allowSimilar: input.allow_similar,
  }).catch((e) => agentFail(e instanceof Error ? e.message : '新建 SOP 失败'));

  if (!created.created) {
    agentFail(
      `已存在相似 SOP：${created.similar.map((s) => `「${s.title}」（${s.id}）`).join('、')}。建议直接在已有 SOP 上出新版；如确认需新建一套，请传 allow_similar: true`,
    );
  }

  return {
    id: created.playbook.id,
    mode: 'create',
    title: created.playbook.title,
    status: 'trial',
    version: created.version,
    revision: created.playbook.revision,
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
    .is('deleted_at', null)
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
    db.from('workbench_materials').select('category').eq('kind', 'knowledge').is('deleted_at', null).limit(1000),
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
    force_new?: boolean | undefined;
  },
) {
  const title = input.title.replace(/\u0000/g, '').trim().slice(0, 120);
  const content = input.content.replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
  if (!title) agentFail('请填写文件标题');
  if (!content) agentFail('请填写文件内容');
  const kind = input.kind ?? 'knowledge';
  const category = cleanCategory(input.category ?? '');
  const written = await KnowledgeRepository.writeDoc(db, userId, {
    kind,
    title,
    content,
    category,
    source: (input.source ?? '').trim().slice(0, 200) || '外部 Agent 新建',
    path: (input.path ?? '').trim().slice(0, 300),
    mode: input.force_new ? 'create_new' : 'supersede',
  }).catch((e) => agentFail(e instanceof Error ? e.message : '新建资料失败'));
  return {
    id: written.id,
    kind: written.kind,
    title: written.title,
    folder: written.category,
    path: (input.path ?? '').trim().slice(0, 300),
    source: (input.source ?? '').trim().slice(0, 200) || '外部 Agent 新建',
    action: written.action,
    ...(written.matchedExistingTitle ? { matched_existing_title: written.matchedExistingTitle } : {}),
    chars: content.length,
    updated_at: new Date().toISOString(),
  };
}

export async function agentUpdateKnowledge(
  { db, userId }: Caller,
  input: { id: string; title?: string | undefined; content?: string | undefined; category?: string | undefined },
) {
  const id = validUuid(input.id);
  if (input.title === undefined && input.content === undefined && input.category === undefined) {
    agentFail('请至少提供要修改的 title、content 或 category');
  }
  let cleanTitle: string | undefined;
  if (input.title !== undefined) {
    cleanTitle = input.title.replace(/\u0000/g, '').trim().slice(0, 120);
    if (!cleanTitle) agentFail('文件标题不能为空');
  }
  let resolvedContent: string;
  if (input.content !== undefined) {
    resolvedContent = input.content.replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
    if (!resolvedContent) agentFail('文件内容不能为空');
  } else {
    const existing = await db
      .from('workbench_materials')
      .select('content')
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();
    if (existing.error) agentFail('更新知识库文件失败');
    if (!existing.data) agentFail('没找到这份知识库文件（或已在回收站中）');
    resolvedContent = existing.data.content;
  }
  const written = await KnowledgeRepository.writeDoc(db, userId, {
    id,
    ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
    ...(input.category !== undefined ? { category: cleanCategory(input.category) } : {}),
    content: resolvedContent,
    mode: 'supersede',
  }).catch((e) => agentFail(e instanceof Error ? e.message : '更新知识库文件失败'));
  return { id: written.id, title: written.title, folder: written.category, updated_at: new Date().toISOString() };
}

export async function agentSearchKnowledge({ db }: Caller, query: string) {
  const q = query.replace(/[,()%_\\"*]/g, ' ').trim();
  if (q.length < 2) return [];
  const r = await db
    .from('workbench_materials')
    .select('id,title,category,path,source,content')
    .is('deleted_at', null)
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
    .is('deleted_at', null)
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
  const res = await KnowledgeRepository.softDelete(db, userId, { ids: clean }).catch((e) =>
    agentFail(e instanceof Error ? e.message : '移入回收站失败'),
  );
  if (!res.count) agentFail('没找到这份资料');
  return {
    moved: res.count,
    items: res.deletedIds.map((id) => ({ id })),
    recoverable: true,
    note: '已移入知识库回收站，机主可在工作台随时恢复或彻底删除',
  };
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
    .not('deleted_at', 'is', null)
    .order('deleted_at', { ascending: false });
  q = offset > 0 ? q.range(offset, offset + limit - 1) : q.limit(limit);
  const r = await q;
  if (r.error) agentFail('读取知识库回收站失败');
  const rows = r.data ?? [];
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
  const res = await KnowledgeRepository.restoreFromTrash(db, userId, clean).catch((e) =>
    agentFail(e instanceof Error ? e.message : '恢复失败，请重试'),
  );
  if (!res.count) agentFail('回收站里没找到这些资料');
  return { restored: res.count, items: clean.map((id) => ({ id })) };
}

export async function agentProposeKnowledgeCategory(
  { db, userId }: Caller,
  changes: { id: string; category: string }[],
) {
  if (!changes.length) agentFail('请提供至少一条分类建议');
  const dedup = new Map<string, string>();
  for (const ch of changes.slice(0, 100)) {
    const id = validUuid(ch.id);
    dedup.set(id, cleanCategory(ch.category) || UNSORTED);
  }
  const res = await KnowledgeRepository.moveOrRenamePath(db, userId, {
    kind: 'propose_categories',
    items: [...dedup.entries()].map(([id, category]) => ({ id, category })),
  }).catch((e) => agentFail(e instanceof Error ? e.message : '保存分类建议失败'));
  if (!res.updatedItems.length) agentFail('没有匹配到可归类的知识库文件');
  return {
    updated: res.updatedItems.length,
    items: res.updatedItems,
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
      .is('deleted_at', null)
      .limit(1000),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (ms.error) agentFail('查重没有成功，请重试');
  const rows = ms.data ?? [];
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
    title?: string | undefined;
    parent_id?: string | undefined;
    start_at?: string | undefined;
    due_date?: string | undefined;
    project?: string | undefined;
    priority?: (typeof PRIORITIES)[number] | undefined;
    horizon?: (typeof HORIZONS)[number] | undefined;
    workflow_status?: WorkflowStatus | undefined;
    fan_out_origin?: { source_task_id: string; source_step_id: string; source_item_id: string } | undefined;
  },
) {
  const input = typeof raw === 'string' ? { request: raw } : raw;
  const text = input.request.trim();
  if (!text) agentFail('请填写任务内容');
  const startAt = input.start_at ? (DATETIME_RE.test(input.start_at) ? input.start_at : agentFail('start_at 格式不正确，请使用 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM')) : undefined;
  const dueDate = input.due_date ? (DATETIME_RE.test(input.due_date) ? input.due_date : agentFail('due_date 格式不正确，请使用 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM')) : undefined;
  const workflowStatus = input.workflow_status
    ? ((WORKFLOW_STATUSES as readonly string[]).includes(input.workflow_status) ? input.workflow_status : agentFail('workflow_status 不合法'))
    : undefined;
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

  const parentId = input.parent_id ? validUuid(input.parent_id) : undefined;
  const created = await createTask(db, userId, {
    input: text,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    ...(input.project !== undefined ? { project: input.project } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.horizon !== undefined ? { horizon: input.horizon } : {}),
    ...(parentId ? { parentId } : {}),
    ...(startAt ? { startAt } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(workflowStatus ? { workflowStatus } : {}),
    ...(fanOutOrigin ? { fanOutOrigin } : {}),
  }).catch((e) => agentFail(e instanceof Error ? e.message : '没有建成，请重试'));

  return {
    ...taskBrief(created.row),
    parent_id: created.meta?.parentId ?? null,
    start_at: created.meta?.startAt ?? null,
    due_date: created.meta?.dueDate ?? null,
    workflow_status: created.meta?.workflowStatus ?? null,
    ...(created.meta?.fanOutOrigin ? { fan_out_origin: created.meta.fanOutOrigin } : {}),
  };
}

// 非破坏性维护任务的看板工作流状态（7 态）与排期/分组/母子元数据：
// 改动前先往 workbench_task_layout_backups 存可还原快照；绝不触碰 task.state/revision，绝不代人确认任务理解或步骤。
export async function agentUpdateTaskMeta(
  caller: Caller,
  input: {
    task_id: string;
    title?: string | undefined;
    workflow_status?: WorkflowStatus | null | undefined;
    project?: string | undefined;
    priority?: (typeof PRIORITIES)[number] | undefined;
    horizon?: (typeof HORIZONS)[number] | undefined;
    parent_id?: string | null | undefined;
    start_at?: string | null | undefined;
    due_date?: string | null | undefined;
    note?: string | undefined;
    material_ids?: string[] | undefined;
  },
) {
  const { db, userId } = caller;
  const tid = validUuid(input.task_id);
  const startAt =
    input.start_at === undefined
      ? undefined
      : input.start_at === null
        ? null
        : DATETIME_RE.test(input.start_at)
          ? input.start_at
          : agentFail('start_at 格式不正确，请使用 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM');
  const dueDate =
    input.due_date === undefined
      ? undefined
      : input.due_date === null
        ? null
        : DATETIME_RE.test(input.due_date)
          ? input.due_date
          : agentFail('due_date 格式不正确，请使用 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM');
  const workflowStatus =
    input.workflow_status === undefined
      ? undefined
      : input.workflow_status === null
        ? null
        : (WORKFLOW_STATUSES as readonly string[]).includes(input.workflow_status)
          ? input.workflow_status
          : agentFail('workflow_status 不合法');
  const parentId =
    input.parent_id === undefined
      ? undefined
      : input.parent_id === null
        ? null
        : validUuid(input.parent_id);

  const detail = await getTask(db, userId, tid, { includeMeta: true }).catch((e) =>
    agentFail(e instanceof Error ? e.message : '读取任务失败，请重试'),
  );
  if (!detail) agentFail('没找到这件事');

  const change: LayoutChange = {
    id: tid,
    ...(input.project !== undefined ? { project: cleanProject(input.project) } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.horizon !== undefined ? { horizon: input.horizon } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    ...(startAt !== undefined ? { startAt } : {}),
    ...(dueDate !== undefined ? { dueDate } : {}),
    ...(workflowStatus !== undefined ? { workflowStatus } : {}),
  };

  const layoutRes = await changeTaskLayout(db, userId, [change], {
    reason: 'agent',
    strictParentCheck: true,
  }).catch((e) => agentFail(e instanceof Error ? e.message : '更新任务状态或排期失败，请重试'));

  const nextProject = input.project !== undefined ? cleanProject(input.project) : detail.row.project;
  const nextPriority = input.priority !== undefined ? input.priority : detail.row.priority;
  const nextHorizon = input.horizon !== undefined ? input.horizon : detail.row.horizon;
  const nextParentId = parentId !== undefined ? parentId : (detail.meta?.parentId ?? null);
  const nextStartAt = startAt !== undefined ? startAt : (detail.meta?.startAt ?? null);
  const nextDueDate = dueDate !== undefined ? dueDate : (detail.meta?.dueDate ?? null);
  const nextWorkflowStatus = workflowStatus !== undefined ? workflowStatus : (detail.meta?.workflowStatus ?? null);

  let finalRevision = detail.row.revision;
  let noteSaved = false;
  if (input.note?.trim() || input.material_ids?.length) {
    const cleanNote = input.note?.trim() ?? '';
    try {
      const { agentAttachTaskContext } = await import('./agent-task-exec.server');
      const attached = await agentAttachTaskContext(caller, {
        taskId: tid,
        revision: detail.row.revision,
        materialIds: input.material_ids ?? [],
        note: cleanNote,
      });
      finalRevision = attached.revision;
      noteSaved = true;
    } catch {
      // 任务处于 confirming / done 等不允许 attach 的引擎态时，把进度/交付备注写入任务对话记录，绝不阻断状态更新。
      if (cleanNote) {
        const wsTag = nextWorkflowStatus ? `[状态更新:${nextWorkflowStatus}] ` : '[任务进度备注] ';
        const ins = await db.from('workbench_chat_messages').insert({
          owner_id: userId,
          surface: 'tasks',
          task_id: tid,
          role: 'ai',
          content: `${wsTag}${cleanNote}`.slice(0, 4000),
        });
        if (!ins.error) noteSaved = true;
      }
    }
  }

  let nextTitle = detail.row.title;
  let titleChanged = false;
  if (input.title !== undefined && input.title.trim()) {
    const normalized = normalizeTaskTitle(input.title.trim(), {
      startAt: nextStartAt,
      dueDate: nextDueDate,
      horizon: nextHorizon,
      isSample: detail.state.sample,
    }).title;
    if (normalized && normalized !== detail.row.title) {
      const r = await renameTasks(db, userId, [{ id: tid, title: normalized }]).catch((e) =>
        agentFail(e instanceof Error ? e.message : '更新任务标题失败，请重试'),
      );
      if (r.renamed[0]) {
        nextTitle = r.renamed[0].title;
        titleChanged = true;
      }
    }
  }

  await refreshLocalAgentSnapshotSafe(db);
  triggerLocalCloudSyncSafe(caller);

  return {
    id: tid,
    title: nextTitle,
    project: nextProject,
    priority: nextPriority,
    horizon: nextHorizon,
    parent_id: nextParentId,
    start_at: nextStartAt,
    due_date: nextDueDate,
    workflow_status: nextWorkflowStatus,
    revision: finalRevision,
    changed: layoutRes.changed > 0 || noteSaved || titleChanged,
  };
}

// 机主的 Skill：账号里保存的，加上本机版接入的文件夹（只读名称与说明，不返回正文）。
export async function agentListSkills({ db }: Caller) {
  const rows = await db.from('workbench_skills').select('id,name,description').order('created_at', { ascending: false }).limit(100);
  const saved = (rows.data ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description }));
  if (!serverCapabilities().localSkillsEnabled) return { available: true, saved, dirs: [] };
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
    if (!serverCapabilities().localSkillsEnabled) agentFail('本机文件夹里的 Skill 只能在本机版工作台里读取');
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
  const res = await upsertSkill(db, userId, {
    ...(input.id ? { id: validUuid(input.id) } : {}),
    name: input.name ?? '',
    content: input.content,
  }).catch((e) => agentFail(e instanceof Error ? e.message : '保存 Skill 失败'));
  return { id: res.id, name: res.name, description: res.description, created: res.created };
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

export type AgentProposeTuningResult =
  | {
      duplicate: true;
      existing_id: string;
      rule: string;
      target: TuneTarget;
      settledTarget: TuneTarget;
      coerced: boolean;
      note: string;
      status?: undefined;
    }
  | {
      duplicate: false;
      id: string;
      rule: string;
      status: string;
      target: TuneTarget;
      settledTarget: TuneTarget;
      coerced: boolean;
      coercedFrom?: TuneTarget;
      target_ref: string;
      note: string;
    };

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
): Promise<AgentProposeTuningResult> {
  const res = await proposeTuningNote(db, userId, {
    rule: input.rule,
    target: input.target,
    category: input.category,
    rationale: input.rationale,
    said: input.said,
    taskId: input.task_id ? validUuid(input.task_id) : null,
    playbookId: input.playbook_id ? validUuid(input.playbook_id) : null,
    stepTitle: input.step_title,
    targetRef: input.target_ref,
    signal: input.signal,
    exemplarRef: input.exemplar_ref,
    exemplarSnippet: input.exemplar_snippet,
  }).catch((e) => agentFail(e instanceof Error ? e.message : '保存调优建议失败'));

  if (res.duplicate) {
    return {
      duplicate: true,
      existing_id: res.existing_id,
      rule: res.rule,
      target: res.settledTarget,
      settledTarget: res.settledTarget,
      coerced: false,
      note: res.note,
    };
  }
  const coerced = Boolean(res.reroutedFrom || res.settledTarget !== input.target);
  return {
    duplicate: false,
    id: res.id,
    rule: res.rule,
    status: res.status,
    target: res.settledTarget,
    settledTarget: res.settledTarget,
    coerced,
    ...(res.reroutedFrom ? { coercedFrom: res.reroutedFrom } : {}),
    target_ref: res.target_ref,
    note: res.note,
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
          ...(k.force_new ? { force_new: k.force_new } : {}),
        });
        applied.knowledge.push({
          id: created.id,
          title: created.title,
          mode: created.action === 'updated' ? 'replace' : 'create',
          folder: created.folder,
        });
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
      if (res.duplicate) {
        skipped.push(`调优「${t.rule.slice(0, 24)}」已存在`);
      } else {
        const entry = {
          id: res.id,
          rule: t.rule,
          target: res.settledTarget,
          settledTarget: res.settledTarget,
          coerced: res.coerced,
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
        if (!tk.input?.trim()) agentFail('新建任务请填写 input 内容');
        const created = await agentCreateTask(caller, {
          request: tk.input,
          ...(tk.parent_id ? { parent_id: tk.parent_id } : {}),
          ...(tk.start_at ? { start_at: tk.start_at } : {}),
          ...(tk.due_date ? { due_date: tk.due_date } : {}),
          ...(tk.project ? { project: tk.project } : {}),
          ...(tk.priority ? { priority: tk.priority } : {}),
          ...(tk.horizon ? { horizon: tk.horizon } : {}),
          ...(tk.workflow_status ? { workflow_status: tk.workflow_status } : {}),
        });
        applied.tasks.push({
          id: created.id,
          title: created.title,
          mode: 'create',
          revision: 0,
          workflow_status: created.workflow_status,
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
        const updated = await agentUpdateTaskMeta(caller, {
          task_id: tk.task_id,
          ...(tk.workflow_status !== undefined ? { workflow_status: tk.workflow_status } : {}),
          ...(tk.project !== undefined ? { project: tk.project } : {}),
          ...(tk.priority !== undefined ? { priority: tk.priority } : {}),
          ...(tk.horizon !== undefined ? { horizon: tk.horizon } : {}),
          ...(tk.parent_id !== undefined ? { parent_id: tk.parent_id } : {}),
          ...(tk.start_at !== undefined ? { start_at: tk.start_at } : {}),
          ...(tk.due_date !== undefined ? { due_date: tk.due_date } : {}),
          ...(tk.note ? { note: tk.note } : {}),
          ...(tk.material_ids?.length ? { material_ids: tk.material_ids } : {}),
        });
        applied.tasks.push({
          id: updated.id,
          title: updated.title,
          mode: 'update',
          revision: updated.revision,
          workflow_status: updated.workflow_status,
        });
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
  triggerLocalCloudSyncSafe(caller);
  const summary = input.summary?.trim() || '已完成工作台增量同步';
  const result = { ok: errors.length === 0, summary, applied, skipped, errors };
  return { ...result, receipt_markdown: formatSyncReceipt(result) };
}

// 只读探测当前账号的本机/跨设备 Bridge 与连接器就绪状态，供 list_capabilities MCP 工具过滤可用原子能力（绝不返回凭据）。
export async function agentProbeCapabilityEnv(caller: Caller): Promise<{
  hasLocalBridge: boolean;
  connectedConnectors: string[];
}> {
  const isLocal = serverCapabilities().isLocal;
  try {
    const [{ readKb }, { mergePresenceIntoDevices }, { isDeviceOnline }] = await Promise.all([
      import('./kb-settings.server'),
      import('./bridge-store.server'),
      import('./device-bridge'),
    ]);
    const kb = await readKb(caller.db);
    const devices = mergePresenceIntoDevices(caller.userId, kb.bridge.devices);
    const onlineDevices = devices.filter((d) => !d.revokedAt && isDeviceOnline(d));
    const connectedConnectors = onlineDevices.some((d) => d.feishuReady === true) ? ['feishu'] : [];
    return {
      hasLocalBridge: isLocal || onlineDevices.length > 0,
      connectedConnectors,
    };
  } catch {
    return { hasLocalBridge: isLocal, connectedConnectors: [] };
  }
}
