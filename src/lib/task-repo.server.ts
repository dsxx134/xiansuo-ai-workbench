// 任务仓储深模块（TaskRepo）：
// 统一收口 workbench_tasks / workbench_results / workbench_task_layout_backups / kb.taskMeta 的全部持久化与轻量化查询：
// - 列表与租约扫描自动剥离 base64 配图载荷（listTasksLightweight），避免列表/心跳搬运数 MB 图片；
// - 状态流转统一经乐观锁 commitTransition / applyTaskState（校验 revision 并落盘成果与知识库归档）；
// - 布局变更 changeTaskLayout 先写入可还原快照再改分组/元信息，绝不触碰 task.state/revision；
// - 删除任务 deleteTasks 原子删表并同步清理 kb.taskMeta 与 syncTombstones；
// - L1→L2 扇出建卡与基于共享 canBatchStartTask 的批量开工统一收口于此。
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import type { WorkbenchDatabase, WorkbenchDb } from './caller.server';
import { findBuiltin } from './builtin-playbooks';
import { mutateKb, readKb } from './kb-settings.server';
import { upsertTaskOutputMaterials } from './knowledge-store.server';
import { formatTraceCode } from './replay-trace';
import { recordBoardTracePatch, recordTaskTracePatch } from './replay-trace.server';
import { kbShape, type KbSettings } from './settings-shape';
import type { SkillRef } from './skills';
import { fanOutOriginKey, type FanOutOrigin } from './sop-skill';
import { normalizeTaskTitle } from './task-naming';
import {
  DATETIME_RE,
  MAX_TASK_DEPTH,
  WORKFLOW_STATUSES,
  applyChanges,
  canReparent,
  changedIds,
  cleanProject,
  layoutSchema,
  type Horizon,
  type Layout,
  type LayoutChange,
  type Priority,
  type WorkflowStatus,
} from './task-tree';
import {
  applyAction,
  canBatchStartTask,
  initialTask,
  normalizeSteps,
  resultsFor,
  stepSchema,
  upgradeState,
  type BatchStartRejectionCode,
  type ImageRef,
  type TaskState,
  type WorkflowStep,
} from './workbench-engine';

export type Db = WorkbenchDb;

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(id: string, message = '编号格式不正确'): string {
  const clean = id.trim();
  if (!UUID_RE.test(clean)) throw new Error(message);
  return clean;
}

export class TaskRevisionConflictError extends Error {
  constructor(message = '这件事已在其他页面变化，请刷新后重试') {
    super(message);
    this.name = 'TaskRevisionConflictError';
  }
}

export interface TaskRow {
  id: string;
  owner_id?: string;
  title: string;
  project: string;
  priority: string;
  horizon: string;
  revision: number;
  state: unknown;
  created_at?: string;
  updated_at: string;
}

export type TaskMetaEntry = KbSettings['taskMeta'][string];

export interface TaskDetail {
  row: TaskRow;
  state: TaskState;
  meta: TaskMetaEntry | null;
  childIds: string[];
}

export interface LightweightTaskRow extends Omit<TaskRow, 'state'> {
  state: TaskState;
}

export interface ListTasksOptions {
  limit?: number | undefined;
  offset?: number | undefined;
  withCount?: boolean | undefined;
}

// 剥离任务状态中的大体积 base64 配图（state.images、keptImages、outputs[].items[].images），
// 仅保留其余结构化进度与文案字段，避免列表查询与租约扫描搬运数 MB 载荷。
export function stripHeavyTaskImages(rawState: unknown): TaskState {
  if (rawState && typeof rawState === 'object') {
    const obj = { ...(rawState as Record<string, unknown>) };
    obj['images'] = [];
    delete obj['keptImages'];
    if (Array.isArray(obj['outputs'])) {
      obj['outputs'] = obj['outputs'].map((out) => {
        if (!out || typeof out !== 'object') return out;
        const o = { ...(out as Record<string, unknown>) };
        if (Array.isArray(o['items'])) {
          o['items'] = o['items'].map((it) => {
            if (!it || typeof it !== 'object') return it;
            const item = { ...(it as Record<string, unknown>) };
            delete item['images'];
            return item;
          });
        }
        return o;
      });
    }
    return upgradeState(obj);
  }
  return upgradeState(rawState);
}

export async function listTasksLightweight(
  db: Db,
  _userId: string,
  opts?: ListTasksOptions,
): Promise<{ tasks: LightweightTaskRow[]; count: number | null }> {
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 2000);
  const offset = Math.max(opts?.offset ?? 0, 0);
  let q = db
    .from('workbench_tasks')
    .select('*', opts?.withCount ? { count: 'exact' } : undefined)
    .order('updated_at', { ascending: false });
  q = offset > 0 ? q.range(offset, offset + limit - 1) : q.limit(limit);

  const res = await q;
  if (res.error) throw new Error(res.error.message || '读取任务失败');
  const rows: TaskRow[] = res.data ?? [];
  return {
    tasks: rows.map((row) => ({
      ...row,
      state: stripHeavyTaskImages(row.state),
    })),
    count: res.count ?? null,
  };
}

export const listTasks = listTasksLightweight;

export async function getTask(
  db: Db,
  _userId: string,
  taskId: string,
  opts?: { includeMeta?: boolean },
): Promise<TaskDetail | null> {
  const tid = requireUuid(taskId, '任务编号不对');
  const includeMeta = opts?.includeMeta !== false;
  const [rowRes, kb] = await Promise.all([
    db.from('workbench_tasks').select('*').eq('id', tid).maybeSingle(),
    includeMeta ? readKb(db) : Promise.resolve(null),
  ]);
  if (rowRes.error) throw new Error(rowRes.error.message || '读取任务失败');
  if (!rowRes.data) return null;

  const row: TaskRow = rowRes.data;
  const state = upgradeState(row.state);
  const taskMeta = kb?.taskMeta ?? {};
  const meta = taskMeta[row.id] ?? null;

  let childIds: string[] = [];
  if (includeMeta) {
    const rawChildIds = Object.entries(taskMeta)
      .filter(([, m]) => m.parentId === row.id)
      .map(([cid]) => cid);
    if (rawChildIds.length) {
      const aliveRes = await db.from('workbench_tasks').select('id').in('id', rawChildIds);
      if (!aliveRes.error) {
        const aliveSet = new Set((aliveRes.data ?? []).map((x) => x.id));
        childIds = rawChildIds.filter((cid) => aliveSet.has(cid));
      }
    }
  }

  return { row, state, meta, childIds };
}

export interface CreateTaskInput {
  input: string;
  title?: string | undefined;
  playbookId?: string | null | undefined;
  sample?: boolean | undefined;
  materialIds?: string[] | undefined;
  images?: ImageRef[] | undefined;
  project?: string | undefined;
  priority?: Priority | undefined;
  horizon?: Horizon | undefined;
  parentId?: string | null | undefined;
  startAt?: string | null | undefined;
  dueDate?: string | null | undefined;
  dueAt?: string | null | undefined;
  workflowStatus?: WorkflowStatus | null | undefined;
  fanOutOrigin?: FanOutOrigin | null | undefined;
  stateOverride?: TaskState | undefined;
}

export async function createTask(
  db: Db,
  userId: string,
  input: CreateTaskInput,
): Promise<{ row: TaskRow; state: TaskState; meta: TaskMetaEntry | null }> {
  const text = input.input.trim();
  if (!text) throw new Error('请填写任务内容');

  const startAt = input.startAt
    ? (DATETIME_RE.test(input.startAt) ? input.startAt : (() => { throw new Error('start_at 格式不正确，请使用 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM'); })())
    : undefined;
  const rawDueDate = input.dueDate !== undefined ? input.dueDate : input.dueAt;
  const dueDate = rawDueDate
    ? (DATETIME_RE.test(rawDueDate) ? rawDueDate : (() => { throw new Error('due_date 格式不正确，请使用 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM'); })())
    : undefined;
  const workflowStatus = input.workflowStatus
    ? ((WORKFLOW_STATUSES as readonly string[]).includes(input.workflowStatus)
      ? input.workflowStatus
      : (() => { throw new Error('workflow_status 不合法'); })())
    : undefined;
  const fanOutOrigin = input.fanOutOrigin
    ? {
        sourceTaskId: requireUuid(input.fanOutOrigin.sourceTaskId, 'fan_out_origin.sourceTaskId 无效'),
        sourceStepId: input.fanOutOrigin.sourceStepId.trim().slice(0, 80),
        sourceItemId: input.fanOutOrigin.sourceItemId.trim().slice(0, 80),
      }
    : undefined;
  if (fanOutOrigin && (!fanOutOrigin.sourceStepId || !fanOutOrigin.sourceItemId)) {
    throw new Error('fan_out_origin 必须包含有效的 sourceStepId 与 sourceItemId');
  }

  let parentId: string | undefined;
  if (input.parentId) {
    parentId = requireUuid(input.parentId, '母任务编号不对');
    const [kb, allTasksRes] = await Promise.all([
      readKb(db),
      db.from('workbench_tasks').select('id').limit(2000),
    ]);
    if (allTasksRes.error) throw new Error('校验任务层级失败');
    const ownedIds = new Set((allTasksRes.data ?? []).map((x) => x.id));
    if (!ownedIds.has(parentId)) throw new Error('没找到目标母任务，或无权挂接到该任务');
    const fakeId = '00000000-0000-4000-8000-000000000000';
    const items: Pick<Layout, 'id' | 'parentId'>[] = [
      ...(allTasksRes.data ?? []).map((x) => ({ id: x.id, parentId: kb.taskMeta[x.id]?.parentId ?? null })),
      { id: fakeId, parentId: null },
    ];
    const chk = canReparent(items, fakeId, parentId);
    if (!chk.ok) throw new Error(chk.reason ?? '母子层级校验未通过');
  }

  let state: TaskState;
  if (input.stateOverride) {
    state = input.stateOverride;
  } else {
    state = initialTask(text, { sample: !!input.sample });
    const builtin = input.sample ? undefined : findBuiltin(input.playbookId ?? null);
    if (builtin) {
      state = initialTask(text, { steps: builtin.steps, playbookTitle: builtin.title });
    } else if (input.playbookId && !input.sample) {
      const pid = requireUuid(input.playbookId, '没找到这套 SOP');
      const p = await db.from('workbench_playbooks').select('*').eq('id', pid).single();
      if (p.error) throw new Error('没找到你的 SOP');
      const v = await db
        .from('workbench_versions')
        .select('steps,version')
        .eq('playbook_id', p.data.id)
        .eq('version', p.data.current_version)
        .single();
      if (v.error) throw new Error(v.error.message);
      state = initialTask(text, {
        steps: z.array(stepSchema).parse(v.data.steps),
        playbookId: p.data.id,
        playbookVersion: v.data.version,
        playbookTitle: p.data.title,
      });
    }
    if (!input.sample) {
      state = {
        ...state,
        ...(input.materialIds?.length ? { materialIds: input.materialIds } : {}),
        ...(input.images?.length ? { images: input.images } : {}),
      };
    }
  }

  const rawTitle = input.title?.trim() || text;
  const normalizedTitle = normalizeTaskTitle(rawTitle, {
    startAt,
    dueDate,
    horizon: input.horizon,
    isSample: !!input.sample,
    fromRawInput: !input.title?.trim(),
  }).title;

  const ins = await db
    .from('workbench_tasks')
    .insert({
      owner_id: userId,
      title: (normalizedTitle || rawTitle).slice(0, 40),
      ...(input.project !== undefined ? { project: cleanProject(input.project) } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.horizon !== undefined ? { horizon: input.horizon } : {}),
      state: asJson(state),
    })
    .select('*')
    .single();
  if (ins.error || !ins.data) throw new Error(ins.error?.message || '新建任务失败');
  const row: TaskRow = ins.data;

  let meta: TaskMetaEntry | null = null;
  if (parentId || startAt || dueDate || workflowStatus || fanOutOrigin) {
    const now = new Date().toISOString();
    meta = {
      ...(parentId ? { parentId } : {}),
      ...(startAt ? { startAt } : {}),
      ...(dueDate ? { dueDate } : {}),
      ...(workflowStatus ? { workflowStatus } : {}),
      ...(fanOutOrigin ? { fanOutOrigin } : {}),
      updatedAt: now,
    };
    await mutateKb(
      db,
      userId,
      (freshKb) => ({
        patch: {
          taskMeta: {
            ...freshKb.taskMeta,
            [row.id]: meta!,
          },
        },
        result: undefined,
        touchUpdatedAt: true,
      }),
      { errorMessage: '任务已创建，但母子层级或排期保存失败' },
    );
  }

  return { row, state, meta };
}

// 成果只在任务恰好围绕一位客户时挂到这位客户名下。
export async function withClientResults(
  db: Db,
  state: TaskState,
  results: ReturnType<typeof resultsFor>,
) {
  if (!results.length || !state.materialIds.length) return results;
  const m = await db
    .from('workbench_materials')
    .select('id')
    .in('id', state.materialIds)
    .eq('kind', 'client');
  const only = m.data?.length === 1 ? m.data[0]?.id : undefined;
  return only ? results.map((r) => ({ ...r, material_id: only })) : results;
}

export interface CommitTransitionResult {
  row: TaskRow;
  state: TaskState;
  revision: number;
  changed: boolean;
  made: ReturnType<typeof resultsFor>;
}

export async function applyTaskState(
  db: Db,
  userId: string,
  taskId: string,
  expectedRevision: number,
  action: string,
  nextState: TaskState,
  prevState?: TaskState,
  opts?: { fileOutputs?: boolean; row?: TaskRow },
): Promise<CommitTransitionResult> {
  const tid = requireUuid(taskId, '任务编号不对');
  const made = prevState ? resultsFor(prevState, nextState) : [];
  const results = made.length ? await withClientResults(db, nextState, made) : [];

  const applied = await db.rpc('apply_workbench_task', {
    p_id: tid,
    p_revision: expectedRevision,
    p_state: asJson(nextState),
    p_action: action,
    p_results: asJson(results),
  });
  if (applied.error) {
    const msg = applied.error.message || '保存任务状态失败，请刷新重试';
    if (msg.includes('变化') || msg.includes('revision') || msg.includes('conflict')) {
      throw new TaskRevisionConflictError(msg);
    }
    throw new Error(msg);
  }

  const nextRevision = Number(applied.data);
  if (prevState) {
    await recordTaskTracePatch(db, userId, {
      taskId: tid,
      prevRevision: expectedRevision,
      nextRevision,
      action,
      prevState,
      nextState,
    }).catch(() => undefined);
  }
  if (made.length && opts?.fileOutputs !== false) {
    await upsertTaskOutputMaterials(db, userId, tid, made, {
      ...(opts?.row?.title ? { taskTitle: opts.row.title } : {}),
      ...(nextState.playbookTitle ? { playbookTitle: nextState.playbookTitle } : {}),
    }).catch(() => undefined);
  }
  const baseRow: TaskRow = opts?.row ?? {
    id: tid,
    owner_id: userId,
    title: '',
    project: '',
    priority: 'medium',
    horizon: 'short',
    revision: nextRevision,
    state: asJson(nextState),
    updated_at: new Date().toISOString(),
  };

  return {
    row: { ...baseRow, state: asJson(nextState), revision: nextRevision },
    state: nextState,
    revision: nextRevision,
    changed: true,
    made,
  };
}

export async function commitTransition(
  db: Db,
  userId: string,
  taskId: string,
  expectedRevision: number,
  fn: (state: TaskState, row: TaskRow) => TaskState | Promise<TaskState>,
  opts?: { action?: string; fileOutputs?: boolean; currentRow?: TaskRow },
): Promise<CommitTransitionResult> {
  const tid = requireUuid(taskId, '任务编号不对');
  let row = opts?.currentRow;
  if (!row) {
    const res = await db.from('workbench_tasks').select('*').eq('id', tid).maybeSingle();
    if (res.error) throw new Error(res.error.message || '读取任务失败');
    if (!res.data) throw new Error('没找到这件事');
    row = res.data;
  }
  if (row.revision !== expectedRevision) {
    throw new TaskRevisionConflictError('这件事已在其他页面变化，请刷新后重试');
  }
  const prev = upgradeState(row.state);
  const next = await fn(prev, row);
  if (next === prev) {
    return { row, state: prev, revision: row.revision, changed: false, made: [] };
  }
  return applyTaskState(db, userId, tid, expectedRevision, opts?.action ?? 'update', next, prev, {
    ...(opts?.fileOutputs !== undefined ? { fileOutputs: opts.fileOutputs } : {}),
    row,
  });
}

export async function updateTaskSummaryColumns(
  db: Db,
  taskId: string,
  patch: { title?: string; project?: string; priority?: string; horizon?: string },
): Promise<void> {
  const tid = requireUuid(taskId, '任务编号不对');
  const clean: WorkbenchDatabase['public']['Tables']['workbench_tasks']['Update'] = {};
  if (patch.title !== undefined) clean.title = patch.title.trim().slice(0, 40);
  if (patch.project !== undefined) clean.project = cleanProject(patch.project);
  if (patch.priority !== undefined) clean.priority = patch.priority;
  if (patch.horizon !== undefined) clean.horizon = patch.horizon;
  if (!Object.keys(clean).length) return;
  const r = await db.from('workbench_tasks').update(clean).eq('id', tid);
  if (r.error) throw new Error(r.error.message || '更新任务摘要字段失败');
}

const MANUAL_LAYOUT_REASON = '手动调整';

export interface ChangeTaskLayoutResult {
  backupId: string | null;
  changed: number;
  updatedCount: number;
}

export async function changeTaskLayout(
  db: Db,
  userId: string,
  ops: LayoutChange[],
  opts?: { reason?: string; strictParentCheck?: boolean },
): Promise<ChangeTaskLayoutResult> {
  const reason = (opts?.reason ?? MANUAL_LAYOUT_REASON).trim() || MANUAL_LAYOUT_REASON;
  const [all, st] = await Promise.all([
    db.from('workbench_tasks').select('id,project,priority,horizon').limit(2000),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (all.error) throw new Error('读取任务失败，请重试');
  if (st.error) throw new Error('读取任务层级配置失败，请重试');

  const kb = kbShape.parse(st.data?.kb ?? {});
  const allRows = all.data ?? [];
  const before = z.array(layoutSchema).parse(
    allRows.map((row) => {
      const m = kb.taskMeta[row.id];
      return {
        ...row,
        parentId: m?.parentId ?? null,
        startAt: m?.startAt ?? null,
        dueDate: m?.dueDate ?? null,
        workflowStatus: m?.workflowStatus ?? null,
      };
    }),
  );

  if (opts?.strictParentCheck) {
    const ownedIds = new Set(allRows.map((x) => x.id));
    for (const op of ops) {
      if (op.parentId) {
        if (!ownedIds.has(op.parentId)) throw new Error('没找到目标母任务，或无权挂接到该任务');
        const chk = canReparent(before, op.id, op.parentId);
        if (!chk.ok) throw new Error(chk.reason ?? '母子层级校验未通过');
      }
    }
  }

  const after = applyChanges(before, ops);
  const ids = new Set(changedIds(before, after));
  if (!ids.size) return { backupId: null, changed: 0, updatedCount: 0 };

  // 连续手动微调或连续 Agent 调优 10 分钟内共用同一份备份，避免挤掉改动前快照。
  let backupId: string | null = null;
  const last = await db
    .from('workbench_task_layout_backups')
    .select('id,reason,created_at')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const dedupeReasons = reason === MANUAL_LAYOUT_REASON || reason === 'agent';
  const recentSame =
    dedupeReasons &&
    last.data?.reason === reason &&
    Date.now() - new Date(last.data.created_at).getTime() < 600_000;

  if (recentSame && last.data?.id) {
    backupId = last.data.id;
  } else {
    const insQ = db
      .from('workbench_task_layout_backups')
      .insert({ owner_id: userId, reason, snapshot: asJson(before) })
      .select('id') as unknown as {
      maybeSingle?: () => Promise<{ data: { id?: string } | null; error: { message?: string } | null }>;
      single?: () => Promise<{ data: { id?: string } | null; error: { message?: string } | null }>;
    } & PromiseLike<{ data: { id?: string } | { id?: string }[] | null; error: { message?: string } | null }>;
    const saved =
      typeof insQ.maybeSingle === 'function'
        ? await insQ.maybeSingle()
        : typeof insQ.single === 'function'
          ? await insQ.single()
          : await insQ;
    if (saved.error) throw new Error('备份没有存成功，这次没有做任何改动');
    const savedRow = Array.isArray(saved.data) ? saved.data[0] : saved.data;
    backupId = savedRow?.id ?? crypto.randomUUID();
    const old = await db
      .from('workbench_task_layout_backups')
      .select('id')
      .order('created_at', { ascending: false })
      .range(20, 200);
    if (old.data?.length) {
      await db.from('workbench_task_layout_backups').delete().in('id', old.data.map((b) => b.id));
    }
  }

  const beforeById = new Map(before.map((b) => [b.id, b]));
  const groups = new Map<string, { value: { project: string; priority: Layout['priority']; horizon: Layout['horizon'] }; ids: string[] }>();
  let metaChanged = false;

  for (const t of after) {
    if (!ids.has(t.id)) continue;
    const prev = beforeById.get(t.id);
    if (!prev || prev.project !== t.project || prev.priority !== t.priority || prev.horizon !== t.horizon) {
      const key = JSON.stringify([t.project, t.priority, t.horizon]);
      const g = groups.get(key) ?? { value: { project: t.project, priority: t.priority, horizon: t.horizon }, ids: [] };
      g.ids.push(t.id);
      groups.set(key, g);
    }
    if (
      !prev ||
      (prev.parentId ?? null) !== (t.parentId ?? null) ||
      (prev.startAt ?? null) !== (t.startAt ?? null) ||
      (prev.dueDate ?? null) !== (t.dueDate ?? null) ||
      (prev.workflowStatus ?? null) !== (t.workflowStatus ?? null)
    ) {
      metaChanged = true;
    }
  }

  const now = new Date().toISOString();
  for (const g of groups.values()) {
    const r = await db.from('workbench_tasks').update({ ...g.value, updated_at: now }).in('id', g.ids);
    if (r.error) throw new Error('有一部分没有改成功；可以在“还原”里回到改动前');
  }

  if (metaChanged) {
    await mutateKb(
      db,
      userId,
      (freshKb) => {
        const nextMeta: typeof freshKb.taskMeta = { ...freshKb.taskMeta };
        for (const t of after) {
          if (!ids.has(t.id) && nextMeta[t.id] !== undefined) continue;
          const prevEntry = freshKb.taskMeta[t.id];
          const prevOrigin = prevEntry?.fanOutOrigin ?? null;
          if (t.parentId || t.startAt || t.dueDate || t.workflowStatus || prevOrigin) {
            const prevUpdatedAt = prevEntry?.updatedAt ?? null;
            nextMeta[t.id] = {
              ...(t.parentId ? { parentId: t.parentId } : {}),
              ...(t.startAt ? { startAt: t.startAt } : {}),
              ...(t.dueDate ? { dueDate: t.dueDate } : {}),
              ...(t.workflowStatus ? { workflowStatus: t.workflowStatus } : {}),
              ...(prevOrigin ? { fanOutOrigin: prevOrigin } : {}),
              updatedAt: ids.has(t.id) ? now : prevUpdatedAt,
            };
          } else {
            delete nextMeta[t.id];
          }
        }
        return { patch: { taskMeta: nextMeta }, result: undefined, touchUpdatedAt: true };
      },
      { errorMessage: '日期、状态或母子关系没有存成功；可以在“还原”里回到改动前' },
    );
  }

  if (backupId) {
    await recordBoardTracePatch(db, userId, {
      board: 'tasks',
      action: 'layout_change',
      summary: `${reason}（调整 ${ids.size} 项任务）`,
      targetId: backupId,
      code: formatTraceCode({ kind: 'tasks_layout', backupId }),
      meta: { backupId, reason, changed: ids.size },
    }).catch(() => undefined);
  }

  return { backupId, changed: ids.size, updatedCount: ids.size };
}

export const changeLayout = changeTaskLayout;

export async function restoreTaskLayout(
  db: Db,
  userId: string,
  backupId: string,
): Promise<{ backupId: string | null; changed: number; restoredCount: number }> {
  const bid = requireUuid(backupId, '备份编号不对');
  const b = await db
    .from('workbench_task_layout_backups')
    .select('snapshot,created_at')
    .eq('id', bid)
    .single();
  if (b.error || !b.data) throw new Error('没找到这份备份');
  const snapshot = z.array(layoutSchema).safeParse(b.data.snapshot);
  if (!snapshot.success) throw new Error('这份备份读不出来，没有做任何改动');
  const res = await changeTaskLayout(db, userId, snapshot.data, { reason: '还原之前的结构' });
  return { backupId: res.backupId, changed: res.changed, restoredCount: res.updatedCount };
}

export const restoreLayout = restoreTaskLayout;

export async function renameTasks(
  db: Db,
  userId: string,
  items: readonly { id: string; title: string }[],
): Promise<{ updated: number; renamed: { id: string; title: string }[] }> {
  const seen = new Set<string>();
  const clean: { id: string; title: string }[] = [];
  for (const it of items) {
    if (!it?.id || seen.has(it.id)) continue;
    const title = it.title.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!title) continue;
    seen.add(it.id);
    clean.push({ id: requireUuid(it.id, '任务编号不对'), title });
    if (clean.length >= 100) break;
  }
  if (!clean.length) return { updated: 0, renamed: [] };

  const now = new Date().toISOString();
  const renamed: { id: string; title: string }[] = [];
  for (const it of clean) {
    const r = await db
      .from('workbench_tasks')
      .update({ title: it.title, updated_at: now })
      .eq('id', it.id)
      .select('id,title')
      .maybeSingle();
    if (r.error) throw new Error(r.error.message);
    if (r.data) renamed.push({ id: r.data.id, title: r.data.title });
  }
  return { updated: renamed.length, renamed };
}

export async function deleteTasks(
  db: Db,
  userId: string,
  ids: string[],
  opts?: { withFiles?: boolean },
): Promise<{ count: number; deletedIds: string[] }> {
  const cleanIds = [...new Set(ids.map((id) => requireUuid(id, '任务编号不对')))];
  if (!cleanIds.length) return { count: 0, deletedIds: [] };

  const existing = await db.from('workbench_tasks').select('id,title').in('id', cleanIds);
  const existingRows = (existing.data ?? []) as { id: string; title: string }[];
  const r = await db.rpc('delete_workbench_tasks', {
    p_ids: cleanIds,
    p_with_files: !!opts?.withFiles,
  });
  if (r.error) throw new Error('删除失败，什么都没有删，请重试');

  const deletedIds = existingRows.length ? existingRows.map((t) => t.id) : cleanIds;
  const deletedSet = new Set(deletedIds);

  // 清理 kb.taskMeta 中的已删任务条目，避免孤立元信息残留。
  await mutateKb(db, userId, (kb) => {
    let changed = false;
    const nextMeta = { ...kb.taskMeta };
    for (const id of deletedSet) {
      if (id in nextMeta) {
        delete nextMeta[id];
        changed = true;
      }
    }
    if (!changed) return { result: undefined };
    return { patch: { taskMeta: nextMeta }, result: undefined, touchUpdatedAt: true };
  }).catch(() => undefined);

  if (existingRows.length) {
    const now = new Date().toISOString();
    try {
      const { recordSyncTombstones } = await import('./workspace-bundle.server');
      await recordSyncTombstones(
        db,
        userId,
        existingRows.map((t) => ({ kind: 'task', id: t.id, key: t.title, deletedAt: now })),
      );
    } catch {
      /* best-effort tombstones */
    }
  }

  return { count: Number(r.data ?? existingRows.length), deletedIds };
}

export interface FanOutChildrenSpec {
  stepId: string;
  targetMode?: 'sop' | 'skill' | undefined;
  targetPlaybookId?: string | null | undefined;
  targetSkills?: SkillRef[] | undefined;
  inheritProject?: boolean | undefined;
  inheritPriority?: boolean | undefined;
  items: {
    itemId: string;
    title: string;
    body: string;
    startAt?: string | null | undefined;
    dueDate?: string | null | undefined;
  }[];
}

export async function dispatchFanOutChildren(
  db: Db,
  userId: string,
  parentTaskId: string,
  specs: FanOutChildrenSpec,
): Promise<{ created: { id: string; title: string }[]; skipped: number }> {
  const sourceTaskId = requireUuid(parentTaskId, '母任务编号不对');
  const targetMode = specs.targetMode ?? 'sop';
  const targetSkills = specs.targetSkills ?? [];
  const inheritProject = specs.inheritProject ?? true;
  const inheritPriority = specs.inheritPriority ?? true;

  const srcRes = await db.from('workbench_tasks').select('*').eq('id', sourceTaskId).single();
  if (srcRes.error || !srcRes.data) throw new Error('没找到母任务');
  const srcRow = srcRes.data;
  const srcState = upgradeState(srcRow.state);
  if (srcState.sample) throw new Error('示例任务不支持派发子任务');
  const srcStep = srcState.steps.find((s) => s.id === specs.stepId);
  if (!srcStep) throw new Error('没找到该扇出步骤');
  if (srcStep.kind !== 'work') throw new Error('对外发布、联系客户或花钱步骤不支持自动扇出子任务');
  if (srcStep.status !== 'done') throw new Error('请先确认完成这一步的产出，再派发 L2 子任务');
  const srcOutput = srcState.outputs.find((o) => o.stepId === specs.stepId);
  if (!srcOutput || srcOutput.held) throw new Error('这一步的产出还没确认通过，暂时不能派发子任务');

  let targetPlaybook: { id: string; title: string; version: number; steps: WorkflowStep[] } | null = null;
  if (targetMode === 'sop' && specs.targetPlaybookId) {
    const pb = await db
      .from('workbench_playbooks')
      .select('id,title,current_version')
      .eq('id', specs.targetPlaybookId)
      .single();
    if (pb.error || !pb.data) throw new Error('没找到目标下游业务 SOP');
    const ver = await db
      .from('workbench_versions')
      .select('steps')
      .eq('playbook_id', pb.data.id)
      .eq('version', pb.data.current_version)
      .single();
    if (ver.error || !ver.data) throw new Error('读取下游 SOP 步骤失败');
    targetPlaybook = {
      id: pb.data.id,
      title: pb.data.title,
      version: pb.data.current_version,
      steps: normalizeSteps(z.array(stepSchema).parse(ver.data.steps)),
    };
  }

  const kb = await readKb(db);
  let parentDepth = 1;
  let anc = kb.taskMeta[sourceTaskId]?.parentId ?? null;
  const seenAnc = new Set<string>([sourceTaskId]);
  while (anc && !seenAnc.has(anc) && parentDepth <= MAX_TASK_DEPTH) {
    seenAnc.add(anc);
    parentDepth += 1;
    anc = kb.taskMeta[anc]?.parentId ?? null;
  }
  if (parentDepth >= MAX_TASK_DEPTH) {
    throw new Error(`任务层级已达上限（最多 ${MAX_TASK_DEPTH} 层），不能继续向下派发子任务`);
  }

  const nextMeta = { ...kb.taskMeta };
  const existingChildIds = Object.entries(nextMeta)
    .filter(([, m]) => m.parentId === sourceTaskId)
    .map(([id]) => id);
  const aliveIds = new Set<string>();
  const existingTitles = new Set<string>();
  if (existingChildIds.length) {
    const chRows = await db.from('workbench_tasks').select('id,title').in('id', existingChildIds);
    if (chRows.error) throw new Error('检查已有子任务失败');
    for (const c of chRows.data ?? []) {
      aliveIds.add(c.id);
      existingTitles.add(c.title.trim().slice(0, 40));
    }
  }
  const existingOrigins = new Set<string>();
  for (const cid of existingChildIds) {
    if (!aliveIds.has(cid)) continue;
    const o = nextMeta[cid]?.fanOutOrigin;
    if (o) existingOrigins.add(fanOutOriginKey(o));
  }

  const stepMats = [...new Set([...srcState.materialIds, ...(srcState.stepMaterials[specs.stepId] ?? [])])].slice(0, 100);
  const now = new Date().toISOString();
  const created: { id: string; title: string }[] = [];
  let skipped = 0;

  try {
    for (const item of specs.items) {
      const origin = { sourceTaskId, sourceStepId: specs.stepId, sourceItemId: item.itemId };
      const key = fanOutOriginKey(origin);
      const cleanTitle = item.title.trim().slice(0, 120);
      const titleKey = cleanTitle.slice(0, 40);
      if (existingOrigins.has(key) || existingTitles.has(titleKey)) {
        skipped += 1;
        continue;
      }
      const inputText = `【来自母任务「${srcRow.title}」派发】\n主题：${cleanTitle}\n\n${item.body}`.slice(0, 20000);
      let childState: TaskState;
      if (targetPlaybook) {
        const base = initialTask(inputText, {
          steps: targetPlaybook.steps,
          playbookId: targetPlaybook.id,
          playbookVersion: targetPlaybook.version,
          playbookTitle: targetPlaybook.title,
        });
        childState = {
          ...base,
          materialIds: stepMats,
          understanding: {
            ready: true,
            goal: `围绕「${cleanTitle}」完成单件交付`,
            materials: [`来自母任务「${srcRow.title}」已确认卡片`, ...(stepMats.length ? [`继承母任务关联资料 ${stepMats.length} 份`] : [])],
            deliverables: targetPlaybook.steps.map((s) => s.outputName || s.title),
            plan: targetPlaybook.steps.map((s) => s.title),
            question: null,
            questionWhy: '',
            options: [],
            basis: `由母任务扇出，按你的业务 SOP「${targetPlaybook.title}」第 ${targetPlaybook.version} 版准备就绪，等你确认开工`,
          },
        };
      } else if (targetMode === 'skill' && targetSkills.length > 0) {
        const skillStep = normalizeSteps([{
          id: 't1',
          title: `按 Skill 执行：${cleanTitle.slice(0, 40)}`,
          detail: `严格按挂载的 Skill 规范完成「${cleanTitle}」的单点产出。`,
          kind: 'work',
          requiresConfirmation: true,
          pauseOnQuestion: false,
          needs: ['business', 'knowledge'],
          ask: '',
          output: '内容',
          outputName: cleanTitle.slice(0, 40),
          outputPath: '',
          skill: targetSkills[0] ?? null,
          skills: targetSkills,
        }]);
        const base = initialTask(inputText, { steps: skillStep });
        childState = {
          ...base,
          sopSource: 'skill',
          sopDirty: false,
          materialIds: stepMats,
          understanding: {
            ready: true,
            goal: `按 Skill「${targetSkills.map((s) => s.name).join(' + ')}」完成「${cleanTitle}」`,
            materials: [`来自母任务「${srcRow.title}」已确认卡片`, ...(stepMats.length ? [`继承母任务关联资料 ${stepMats.length} 份`] : [])],
            deliverables: [cleanTitle],
            plan: skillStep.map((s) => s.title),
            question: null,
            questionWhy: '',
            options: [],
            basis: '由母任务扇出，按 Skill 直接执行（不新建 SOP），等你确认开工',
          },
        };
      } else {
        childState = { ...initialTask(inputText), materialIds: stepMats };
      }

      const ins = await db
        .from('workbench_tasks')
        .insert({
          owner_id: userId,
          title: titleKey,
          project: inheritProject ? srcRow.project : '',
          priority: inheritPriority ? srcRow.priority : 'medium',
          horizon: 'short',
          state: asJson(childState),
        })
        .select('id,title')
        .single();
      if (ins.error || !ins.data) throw new Error(`派发子任务「${cleanTitle}」失败`);
      created.push({ id: ins.data.id, title: ins.data.title });
      existingOrigins.add(key);
      existingTitles.add(titleKey);
      nextMeta[ins.data.id] = {
        parentId: sourceTaskId,
        ...(item.startAt ? { startAt: item.startAt } : {}),
        ...(item.dueDate ? { dueDate: item.dueDate } : {}),
        fanOutOrigin: origin,
        updatedAt: now,
      };
    }
  } finally {
    if (created.length > 0) {
      const createdIds = new Set(created.map((c) => c.id));
      await mutateKb(
        db,
        userId,
        (freshKb) => {
          const merged = { ...freshKb.taskMeta };
          for (const cid of createdIds) {
            if (nextMeta[cid]) merged[cid] = nextMeta[cid]!;
          }
          return { patch: { taskMeta: merged }, result: undefined, touchUpdatedAt: true };
        },
        { errorMessage: '子任务已创建，但母子挂载与排期保存失败，请刷新重试' },
      );
    }
  }

  return { created, skipped };
}

export interface BatchStartResult {
  startedIds: string[];
  skipped: { id: string; title: string; reason: string; code?: BatchStartRejectionCode | 'error' }[];
}

export async function batchStartChildTasks(
  db: Db,
  userId: string,
  parentTaskId: string,
  childIds: string[],
): Promise<BatchStartResult> {
  const pid = requireUuid(parentTaskId, '母任务编号不对');
  const kb = await readKb(db);
  const allowedIds = childIds.filter((cid) => kb.taskMeta[cid]?.parentId === pid);
  if (!allowedIds.length) return { startedIds: [], skipped: [] };

  const rowsRes = await db
    .from('workbench_tasks')
    .select('id,title,revision,state')
    .in('id', allowedIds);
  if (rowsRes.error) throw new Error('读取子任务失败');

  const startedIds: string[] = [];
  const skipped: BatchStartResult['skipped'] = [];

  for (const row of rowsRes.data ?? []) {
    const st = upgradeState(row.state);
    const check = canBatchStartTask(st);
    if (!check.ok) {
      skipped.push({ id: row.id, title: row.title, reason: check.reason, code: check.code });
      continue;
    }
    try {
      const next = applyAction(st, { type: 'start' });
      await applyTaskState(db, userId, row.id, row.revision, 'start', next, st, {
        fileOutputs: false,
      });
      startedIds.push(row.id);
    } catch (e) {
      skipped.push({
        id: row.id,
        title: row.title,
        reason: e instanceof Error ? e.message : '尚未就绪',
        code: 'error',
      });
    }
  }

  return { startedIds, skipped };
}
