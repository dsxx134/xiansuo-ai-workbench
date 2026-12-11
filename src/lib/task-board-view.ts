// 任务清单多视图分组、排序、筛选、保存视图偏好与成果挂载纯规则。
import { z } from 'zod';
import {
  DATE_BUCKETS,
  DATE_BUCKET_LABEL,
  HORIZONS,
  HORIZON_LABEL,
  PRIORITIES,
  PRIORITY_LABEL,
  UNGROUPED,
  VIEWS,
  WORKFLOW_STATUSES,
  WORKFLOW_STATUS_LABEL,
  isTerminalWorkflowStatus,
  resolveWorkflowStatus,
  scheduleBucketOf,
  scheduleSortKeyOf,
  todayIso,
  type DateBucket,
  type Horizon,
  type Priority,
  type Stage,
  type TreeTask,
  type View,
  type WorkflowStatus,
} from './task-schedule';
import {
  ancestorPath,
  buildTaskForest,
  effectiveTaskWorkflowStatus,
  parentRollupOf,
  subtreeTasks,
  treeDateBucket,
  treeTurnOf,
  turnOf,
  type TaskBranch,
  type Turn,
} from './task-hierarchy';

const RANK: Record<Stage, number> = { confirm: 0, decide: 0, paused: 1, running: 1, done: 2 };

export const SORT_KEYS = ['smart', 'dueDate', 'priority', 'updated', 'progress', 'title'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export const SORT_LABEL: Record<SortKey, string> = {
  smart: '智能默认',
  dueDate: '计划日期',
  priority: '优先级',
  updated: '最近更新',
  progress: '完成进度',
  title: '名称',
};
export const parseSortKey = (v: unknown): SortKey => SORT_KEYS.find((k) => k === v) ?? 'smart';

const progressOf = (t: TreeTask): number => (t.total ? (t.done ?? 0) / t.total : t.stage === 'done' ? 1 : 0);
const normalizeSortTime = (dt?: string | null): string => (!dt ? '' : dt.length === 10 ? `${dt}T23:59` : dt);

function cmpDue(a: TreeTask, b: TreeTask, desc: boolean): number {
  const da = normalizeSortTime(scheduleSortKeyOf(a));
  const db = normalizeSortTime(scheduleSortKeyOf(b));
  if (!da && !db) return 0;
  if (!da) return 1;
  if (!db) return -1;
  return (desc ? -1 : 1) * da.localeCompare(db);
}

export function sortTasksBy<T extends TreeTask>(tasks: T[], sortKey: SortKey = 'smart', desc = false, today = todayIso(), nowIso?: string): T[] {
  const baseCmp = (a: T, b: T): number => {
    switch (sortKey) {
      case 'dueDate': {
        const d = cmpDue(a, b, desc);
        return d || RANK[a.stage] - RANK[b.stage] || PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || b.updatedAt.localeCompare(a.updatedAt);
      }
      case 'priority': {
        const dir = desc ? -1 : 1;
        return dir * (PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority)) || RANK[a.stage] - RANK[b.stage] || b.updatedAt.localeCompare(a.updatedAt);
      }
      case 'updated': {
        const dir = desc ? 1 : -1;
        return dir * a.updatedAt.localeCompare(b.updatedAt);
      }
      case 'progress': {
        const dir = desc ? -1 : 1;
        return dir * (progressOf(b) - progressOf(a)) || b.updatedAt.localeCompare(a.updatedAt);
      }
      case 'title': {
        const dir = desc ? -1 : 1;
        return dir * (a.title ?? '').localeCompare(b.title ?? '', 'zh') || b.updatedAt.localeCompare(a.updatedAt);
      }
      case 'smart':
      default: {
        const dir = desc ? -1 : 1;
        const r = RANK[a.stage] - RANK[b.stage];
        if (r) return dir * r;
        const ba = scheduleBucketOf(a, today, nowIso);
        const bb = scheduleBucketOf(b, today, nowIso);
        const d = DATE_BUCKETS.indexOf(ba) - DATE_BUCKETS.indexOf(bb);
        if (d) return dir * d;
        const timeCmp = cmpDue(a, b, desc);
        if (timeCmp) return timeCmp;
        const p = PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);
        if (p) return dir * p;
        return dir * b.updatedAt.localeCompare(a.updatedAt);
      }
    }
  };
  return [...tasks].sort(baseCmp);
}

export function sortTasks<T extends TreeTask>(tasks: T[]): T[] {
  return [...tasks].sort((a, b) => RANK[a.stage] - RANK[b.stage] || b.updatedAt.localeCompare(a.updatedAt));
}

export interface Group<T> { key: string; label: string; tasks: T[] }
export function groupTasks<T extends TreeTask>(tasks: T[], view: View, today = todayIso(), nowIso?: string): Group<T>[] {
  const sorted = sortTasks(tasks);
  const forest = buildTaskForest(sorted);
  const fixed = (keys: readonly string[], label: (k: string) => string, keyOf: (b: TaskBranch<T>) => string) => {
    const byKey = new Map<string, T[]>();
    for (const b of forest) {
      const k = keyOf(b);
      const list = byKey.get(k) ?? [];
      list.push(...subtreeTasks(b));
      byKey.set(k, list);
    }
    return keys.map((k) => ({ key: k, label: label(k), tasks: byKey.get(k) ?? [] })).filter((g) => g.tasks.length);
  };
  if (view === 'status') return fixed(WORKFLOW_STATUSES, (k) => WORKFLOW_STATUS_LABEL[k as WorkflowStatus], (b) => effectiveTaskWorkflowStatus(b.task, sorted, today));
  if (view === 'priority') return fixed(PRIORITIES, (k) => `优先级 ${PRIORITY_LABEL[k as Priority]}`, (b) => b.task.priority);
  if (view === 'horizon') return fixed(HORIZONS, (k) => HORIZON_LABEL[k as Horizon], (b) => b.task.horizon);
  if (view === 'date') return fixed(DATE_BUCKETS, (k) => DATE_BUCKET_LABEL[k as DateBucket], (b) => treeDateBucket(b, today, nowIso));
  const groups = new Map<string, T[]>();
  for (const b of forest) {
    const k = b.task.project;
    const list = groups.get(k) ?? [];
    list.push(...subtreeTasks(b));
    groups.set(k, list);
  }
  return [...groups.entries()].filter(([k]) => k).map(([k, ts]) => ({ key: k, label: k, tasks: ts }))
    .concat(groups.has('') ? [{ key: '', label: UNGROUPED, tasks: groups.get('') ?? [] }] : []);
}

export const parseDims = (by: unknown): View[] => { const out = [...new Set(String(by ?? '').split(',').flatMap((x) => VIEWS.filter((v) => v === x.trim())))]; return out.length ? out : ['project']; };
export function groupOrdered<T extends TreeTask>(tasks: T[], view: View, desc: boolean, today = todayIso(), nowIso?: string): Group<T>[] {
  const groups = groupTasks(tasks, view, today, nowIso);
  if (!desc) return groups;
  const last = groups.filter((g) => (view === 'project' && !g.key) || (view === 'date' && g.key === 'none'));
  return [...groups.filter((g) => !last.includes(g)).reverse(), ...last];
}
export interface NestedGroup<T> extends Group<T> { dim: View; children: NestedGroup<T>[] }
export function groupNested<T extends TreeTask>(tasks: T[], dims: View[], desc: View[], today = todayIso(), nowIso?: string): NestedGroup<T>[] {
  const [dim, ...rest] = dims;
  if (!dim) return [];
  return groupOrdered(tasks, dim, desc.includes(dim), today, nowIso).map((g) => ({ ...g, dim, children: groupNested(g.tasks, rest, desc, today, nowIso) }));
}

export function groupByTurn<T extends TreeTask>(tasks: T[], sortKey: SortKey = 'updated', desc = false, today = todayIso(), nowIso?: string): Record<Turn, T[]> {
  const out: Record<Turn, T[]> = { mine: [], ai: [], done: [] };
  const sorted = sortTasksBy(tasks, sortKey, desc, today, nowIso);
  for (const b of buildTaskForest(sorted)) {
    out[treeTurnOf(b)].push(...subtreeTasks(b));
  }
  return out;
}

export const DATE_FILTERS = ['all', 'overdue', 'today', 'week', 'none'] as const;
export type DateFilter = (typeof DATE_FILTERS)[number];
export const DATE_FILTER_LABEL: Record<DateFilter, string> = { all: '全部日期', overdue: '已逾期', today: '今天', week: '本周内', none: '未排期' };

export interface TaskFilter {
  q?: string | undefined;
  date?: DateFilter | undefined;
  turn?: 'all' | Turn | undefined;
  workflowStatus?: 'all' | WorkflowStatus | undefined;
  hideDone?: boolean | undefined;
  project?: string | undefined;
  priority?: 'all' | Priority | undefined;
  horizon?: 'all' | Horizon | undefined;
  sop?: string | undefined;
  level?: 'all' | 'root' | undefined;
}

export const TASK_VIEW_KINDS = ['list', 'tree', 'gallery', 'table', 'gantt'] as const;
export type TaskViewKind = (typeof TASK_VIEW_KINDS)[number];
export const TASK_VIEW_LABEL: Record<TaskViewKind, string> = {
  list: '清单',
  tree: '任务树',
  gallery: '画册',
  table: '表格',
  gantt: '甘特',
};
export const TABLE_COLS = ['title', 'project', 'dueDate', 'stage', 'priority', 'horizon', 'updated'] as const;
export type TableCol = (typeof TABLE_COLS)[number];
export const TABLE_COL_LABEL: Record<TableCol, string> = { title: '名称', project: '项目', dueDate: '计划时间', stage: '状态', priority: '优先级', horizon: '长短期', updated: '更新时间' };
export const parseCol = (v: unknown): TableCol | undefined => TABLE_COLS.find((c) => c === v);

export const taskFilterSchema = z.object({
  q: z.string().max(120).optional(),
  date: z.enum(DATE_FILTERS).optional(),
  turn: z.enum(['all', 'mine', 'ai', 'done']).optional(),
  workflowStatus: z.enum(['all', ...WORKFLOW_STATUSES]).optional(),
  hideDone: z.boolean().optional(),
  project: z.string().max(120).optional(),
  priority: z.enum(['all', ...PRIORITIES]).optional(),
  horizon: z.enum(['all', ...HORIZONS]).optional(),
  sop: z.string().max(120).optional(),
  level: z.enum(['all', 'root']).optional(),
}).catch({});

export const singleTaskViewRuleSchema = z.object({
  by: z.array(z.enum(VIEWS)).min(1).max(VIEWS.length).default(['project']),
  desc: z.array(z.enum(VIEWS)).max(VIEWS.length).default([]),
  sortKey: z.enum(SORT_KEYS).default('smart'),
  sortDesc: z.boolean().default(false),
  filter: taskFilterSchema.default({}),
  tableSort: z.enum(TABLE_COLS).optional(),
  tableDir: z.enum(['asc', 'desc']).optional(),
});
export type SingleTaskViewRule = z.infer<typeof singleTaskViewRuleSchema>;
export const DEFAULT_TASK_VIEW_RULE: SingleTaskViewRule = {
  by: ['project'],
  desc: [],
  sortKey: 'smart',
  sortDesc: false,
  filter: {},
};
const tasksViewPrefV2Schema = z.object({
  byView: z.object({
    list: singleTaskViewRuleSchema.optional(),
    tree: singleTaskViewRuleSchema.optional(),
    gallery: singleTaskViewRuleSchema.optional(),
    table: singleTaskViewRuleSchema.optional(),
    gantt: singleTaskViewRuleSchema.optional(),
  }).default({}),
});
export const tasksViewPrefSchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object') return { byView: {} };
  const obj = raw as Record<string, unknown>;
  if ('byView' in obj && obj['byView'] && typeof obj['byView'] === 'object') return obj;
  const vk = TASK_VIEW_KINDS.find((k) => k === obj['viewKind']);
  if (vk) {
    const parsedRule = singleTaskViewRuleSchema.safeParse(obj);
    if (parsedRule.success) return { byView: { [vk]: parsedRule.data } };
  }
  return { byView: {} };
}, tasksViewPrefV2Schema);
export type TaskViewPref = z.infer<typeof tasksViewPrefSchema>;

export function getTaskViewRule(pref: TaskViewPref | null | undefined, viewKind: TaskViewKind): SingleTaskViewRule | null {
  return pref?.byView?.[viewKind] ?? null;
}

export function setTaskViewRule(
  pref: TaskViewPref | null | undefined,
  viewKind: TaskViewKind,
  rule: SingleTaskViewRule | null,
): TaskViewPref | null {
  const nextByView = { ...(pref?.byView ?? {}) };
  if (rule === null) delete nextByView[viewKind];
  else nextByView[viewKind] = rule;
  return Object.values(nextByView).some(Boolean) ? { byView: nextByView } : null;
}

export const UNGROUPED_FILTER = '__ungrouped__';

export function countActiveFilters(f: TaskFilter): number {
  let n = 0;
  if (f.q?.trim()) n += 1;
  if (f.date && f.date !== 'all') n += 1;
  if (f.turn && f.turn !== 'all') n += 1;
  if (f.workflowStatus && f.workflowStatus !== 'all') n += 1;
  if (f.hideDone) n += 1;
  if (f.project) n += 1;
  if (f.priority && f.priority !== 'all') n += 1;
  if (f.horizon && f.horizon !== 'all') n += 1;
  if (f.sop) n += 1;
  if (f.level && f.level !== 'all') n += 1;
  return n;
}

export function filterTasks<T extends TreeTask>(tasks: T[], filter: TaskFilter, today = todayIso(), nowIso?: string): T[] {
  const q = filter.q?.trim().toLowerCase() ?? '';
  const idSet = new Set(tasks.map((t) => t.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return tasks.filter((t) => {
    const ws = effectiveTaskWorkflowStatus(t, tasks, today);
    if (filter.hideDone && (t.stage === 'done' || isTerminalWorkflowStatus(ws))) return false;
    if (filter.turn && filter.turn !== 'all' && turnOf(t.stage) !== filter.turn) return false;
    if (filter.workflowStatus && filter.workflowStatus !== 'all' && ws !== filter.workflowStatus) return false;
    if (filter.date && filter.date !== 'all') {
      const b = scheduleBucketOf(t, today, nowIso);
      if (filter.date === 'week') {
        if (b !== 'today' && b !== 'tomorrow' && b !== 'week') return false;
      } else if (b !== filter.date) {
        return false;
      }
    }
    if (filter.project) {
      if (filter.project === UNGROUPED_FILTER) { if (t.project) return false; }
      else if (t.project !== filter.project) return false;
    }
    if (filter.priority && filter.priority !== 'all' && t.priority !== filter.priority) return false;
    if (filter.horizon && filter.horizon !== 'all' && t.horizon !== filter.horizon) return false;
    if (filter.sop && (t.sop ?? '') !== filter.sop) return false;
    if (filter.level === 'root' && t.parentId && idSet.has(t.parentId)) return false;
    if (q) {
      const chain = ancestorPath(byId, t.id).join(' ').toLowerCase();
      const hay = `${t.title ?? ''} ${t.project} ${t.sop ?? ''} ${t.startAt ?? ''} ${t.dueDate ?? ''} ${chain}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export const MODES = ['gallery', 'table', 'gantt'] as const;
export type Mode = (typeof MODES)[number];
export const parseMode = (v: unknown): Mode | undefined => MODES.find((m) => m === v);

export interface StepResultLike {
  id: string;
  stepId?: string | null | undefined;
  title: string;
  createdAt?: string | undefined;
  createdAtFull?: string | undefined;
}
export function groupResultsByStep<R extends StepResultLike>(
  steps: readonly { id: string }[],
  results: readonly R[],
  stepItemOrder: Readonly<Record<string, readonly string[]>> = {},
): { byStep: Record<string, R[]>; unmapped: R[] } {
  const stepIds = new Set(steps.map((s) => s.id));
  const titleToStep = new Map<string, string>();
  const orderIndex = new Map<string, Map<string, number>>();
  for (const [sid, titles] of Object.entries(stepItemOrder)) {
    const idxMap = new Map<string, number>();
    titles.forEach((title, i) => {
      const clean = title.trim();
      if (!idxMap.has(clean)) idxMap.set(clean, i);
      if (stepIds.has(sid) && clean && !titleToStep.has(clean)) titleToStep.set(clean, sid);
    });
    orderIndex.set(sid, idxMap);
  }
  const byStep: Record<string, R[]> = {};
  for (const s of steps) byStep[s.id] = [];
  const unmapped: R[] = [];
  for (const r of results) {
    const direct = r.stepId && stepIds.has(r.stepId) ? r.stepId : '';
    const inferred = direct || titleToStep.get(r.title.trim()) || '';
    if (inferred && byStep[inferred]) byStep[inferred]!.push(r);
    else unmapped.push(r);
  }
  for (const s of steps) {
    const idxMap = orderIndex.get(s.id);
    byStep[s.id]!.sort((a, b) => {
      const ia = idxMap?.get(a.title.trim()) ?? Number.MAX_SAFE_INTEGER;
      const ib = idxMap?.get(b.title.trim()) ?? Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      return (a.createdAtFull || a.createdAt || '').localeCompare(b.createdAtFull || b.createdAt || '');
    });
  }
  return { byStep, unmapped };
}

export function sopProgressSummary(input: {
  sop?: string | undefined;
  steps: readonly { id: string; title: string; status: string }[];
  stage: Stage;
}): string {
  const prefix = input.sop ? `SOP：${input.sop} · ` : '';
  const total = input.steps.length;
  if (!total) return `${prefix}尚未确认开始（步骤将在确认 AI 理解后确定）`;
  if (input.stage === 'confirm') return `${prefix}尚未确认开始（共 ${total} 步）`;
  if (input.stage === 'done') return `${prefix}全部 ${total} 步已完成`;
  let idx = input.steps.findIndex((s) => s.status === 'doing');
  if (idx < 0) idx = input.steps.findIndex((s) => s.status !== 'done');
  if (idx < 0) idx = total - 1;
  const cur = input.steps[idx]!;
  const stateLabel = input.stage === 'decide' ? '待确认' : input.stage === 'paused' ? '已暂停' : '进行中';
  return `${prefix}当前第 ${idx + 1}/${total} 步（${cur.title} · ${stateLabel}）`;
}

export function todayDueTasks<T extends TreeTask>(
  tasks: readonly T[],
  today = todayIso(),
  nowIso?: string,
): T[] {
  const hits = tasks.filter((t) => {
    const ws = resolveWorkflowStatus(t.workflowStatus, t.stage, t, today);
    if (t.stage === 'done' || isTerminalWorkflowStatus(ws)) return false;
    const b = scheduleBucketOf(t, today, nowIso);
    if (b !== 'overdue' && b !== 'today') return false;
    const rollup = parentRollupOf(tasks, t.id, today);
    if (rollup.state === 'active' || rollup.state === 'ready_to_close') return false;
    const explicitlyUnstarted = t.workflowStatus === 'backlog' || t.workflowStatus === 'todo';
    const awaitingStart = t.stage === 'confirm' || t.stage === 'paused';
    return explicitlyUnstarted || awaitingStart;
  });
  return [...hits].sort((a, b) => {
    const ba = scheduleBucketOf(a, today, nowIso);
    const bb = scheduleBucketOf(b, today, nowIso);
    if (ba !== bb) return ba === 'overdue' ? -1 : 1;
    const pr = PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);
    if (pr) return pr;
    return cmpDue(a, b, false) || b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function flattenGroups<T>(groups: NestedGroup<T>[], path: string[] = []): { key: string; path: string[]; tasks: T[] }[] {
  return groups.flatMap((g) => { const here = [...path, g.label]; return g.children.length ? flattenGroups(g.children, here) : [{ key: here.join(' / '), path: here, tasks: g.tasks }]; });
}

export function sortRows<T extends TreeTask & { title: string }>(tasks: T[], col: TableCol, desc: boolean): T[] {
  if (col === 'dueDate') return sortTasksBy(tasks, 'dueDate', desc);
  const cmp: Record<Exclude<TableCol, 'dueDate'>, (a: T, b: T) => number> = {
    title: (a, b) => a.title.localeCompare(b.title, 'zh'),
    project: (a, b) => a.project.localeCompare(b.project, 'zh'),
    stage: (a, b) => WORKFLOW_STATUSES.indexOf(resolveWorkflowStatus(a.workflowStatus, a.stage, a)) - WORKFLOW_STATUSES.indexOf(resolveWorkflowStatus(b.workflowStatus, b.stage, b)),
    priority: (a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority),
    horizon: (a, b) => HORIZONS.indexOf(a.horizon) - HORIZONS.indexOf(b.horizon),
    updated: (a, b) => a.updatedAt.localeCompare(b.updatedAt),
  };
  const sorted = [...tasks].sort((a, b) => (desc ? -1 : 1) * cmp[col](a, b) || b.updatedAt.localeCompare(a.updatedAt));
  return col === 'project' ? [...sorted.filter((t) => t.project), ...sorted.filter((t) => !t.project)] : sorted;
}

export const TASK_NEW_LIMIT = 3;
export const TASK_DELETE_LIMIT = 20;
export function settleTaskProposal(out: { task_new: string[]; task_delete: number[] }, ids: string[]): { create: string[]; remove: string[] } {
  const create = [...new Set(out.task_new.map((x) => x.trim().slice(0, 2000)).filter((x) => x.length >= 4))].slice(0, TASK_NEW_LIMIT);
  const remove = [...new Set(out.task_delete.flatMap((n) => { const id = Number.isInteger(n) ? ids[n - 1] : undefined; return id ? [id] : []; }))].slice(0, TASK_DELETE_LIMIT);
  return { create, remove };
}
