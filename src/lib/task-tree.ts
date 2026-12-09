// 任务清单的纯规则：共同状态、日期分桶、最多 6 层母子级联、排序筛选与“整理只改归属、不丢任务”的保证。不依赖浏览器或服务端。
import { z } from 'zod';

export const PRIORITIES = ['high', 'medium', 'low'] as const;
export const HORIZONS = ['short', 'long'] as const;
export const VIEWS = ['project', 'status', 'priority', 'horizon', 'date'] as const;
export const MAX_TASK_DEPTH = 6;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const DATETIME_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/;
export const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
export type Priority = (typeof PRIORITIES)[number];
export type Horizon = (typeof HORIZONS)[number];
export type View = (typeof VIEWS)[number];
export const UNGROUPED = '未归类';
export const PRIORITY_LABEL: Record<Priority, string> = { high: '高', medium: '中', low: '低' };
export const HORIZON_LABEL: Record<Horizon, string> = { short: '短期', long: '长期' };

export const DATE_BUCKETS = ['overdue', 'today', 'tomorrow', 'week', 'later', 'past', 'none'] as const;
export type DateBucket = (typeof DATE_BUCKETS)[number];
export const DATE_BUCKET_LABEL: Record<DateBucket, string> = {
  overdue: '已逾期',
  today: '今天',
  tomorrow: '明天',
  week: '本周内',
  later: '更晚',
  past: '往期已完成',
  none: '未排期',
};

// 所有任务共用的五种引擎状态（底层流转真源）。
export type Stage = 'confirm' | 'decide' | 'running' | 'paused' | 'done';
export const STAGES: Stage[] = ['confirm', 'decide', 'running', 'paused', 'done'];
export const STAGE_LABEL: Record<Stage, string> = { confirm: '等我确认理解', decide: '等我决定', running: '进行中', paused: '已暂停', done: '已完成' };
export function stageOf(s: { status: string; paused?: boolean; error?: unknown }): Stage {
  if (s.status === 'done') return 'done';
  if (s.status === 'confirming' || s.status === 'draft') return 'confirm';
  if (s.status === 'waiting') return 'decide';
  return s.paused || s.error ? 'paused' : 'running';
}

// HiFox 风格的任务生命周期状态（与底层 Agent/步骤运行状态解耦，可手动推进或在各视图切换）。
export const WORKFLOW_STATUSES = ['backlog', 'todo', 'in_progress', 'testing', 'review', 'done', 'canceled'] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];
export const WORKFLOW_STATUS_LABEL: Record<WorkflowStatus, string> = {
  backlog: '待处理',
  todo: '待开始',
  in_progress: '进行中',
  testing: '待测试',
  review: '待验收',
  done: '已完成',
  canceled: '已取消',
};
export type WorkflowStatusGroup = 'unstarted' | 'active' | 'terminal';
export const WORKFLOW_STATUS_GROUP: Record<WorkflowStatus, WorkflowStatusGroup> = {
  backlog: 'unstarted',
  todo: 'unstarted',
  in_progress: 'active',
  testing: 'active',
  review: 'active',
  done: 'terminal',
  canceled: 'terminal',
};
export const WORKFLOW_STATUS_GROUP_LABEL: Record<WorkflowStatusGroup, string> = {
  unstarted: '未开始',
  active: '推进中',
  terminal: '终态',
};
export function defaultWorkflowStatus(
  stage: Stage,
  schedule?: Pick<Layout, 'startAt' | 'dueDate'> | null,
  today = todayIso(),
): WorkflowStatus {
  if (stage === 'done') return 'done';
  if (stage === 'decide') return 'review';
  if (stage === 'running') return 'in_progress';
  if (stage === 'confirm') {
    // 到了开始日（或仅设截止日且已到达/逾期）自动进入「进行中」，不再停在「待开始」导致漏看。
    const sd = datePartOf(schedule?.startAt);
    const dd = datePartOf(schedule?.dueDate);
    if ((sd && sd <= today) || (!sd && dd && dd <= today)) return 'in_progress';
    return 'todo';
  }
  return 'backlog';
}
export function resolveWorkflowStatus(
  explicit: WorkflowStatus | null | undefined,
  stage: Stage,
  schedule?: Pick<Layout, 'startAt' | 'dueDate'> | null,
  today = todayIso(),
): WorkflowStatus {
  return explicit ?? defaultWorkflowStatus(stage, schedule, today);
}
export function isTerminalWorkflowStatus(ws: WorkflowStatus): boolean {
  return ws === 'done' || ws === 'canceled';
}
// 等我处理的排最前，其次进行中，最后已完成。
const RANK: Record<Stage, number> = { confirm: 0, decide: 0, paused: 1, running: 1, done: 2 };

export const cleanProject = (name: string) => { const p = name.replace(/\s+/g, ' ').trim().slice(0, 40); return p === UNGROUPED ? '' : p; };

export const layoutSchema = z.object({
  id: z.string().uuid(),
  project: z.string().max(200),
  priority: z.enum(PRIORITIES),
  horizon: z.enum(HORIZONS),
  parentId: z.string().uuid().nullable().optional(),
  startAt: z.string().regex(DATETIME_RE).nullable().optional(),
  dueDate: z.string().regex(DATETIME_RE).nullable().optional(),
  workflowStatus: z.enum(WORKFLOW_STATUSES).nullable().optional(),
});
export type Layout = z.infer<typeof layoutSchema>;
// 一次整理只能动归属、优先级、长短期、所属母任务、开始时间、截止时间与任务状态，别的字段一律拒绝。
export const layoutChangeSchema = z.object({
  id: z.string().uuid(),
  project: z.string().max(200).optional(),
  priority: z.enum(PRIORITIES).optional(),
  horizon: z.enum(HORIZONS).optional(),
  parentId: z.string().uuid().nullable().optional(),
  startAt: z.string().regex(DATETIME_RE).nullable().optional(),
  dueDate: z.string().regex(DATETIME_RE).nullable().optional(),
  workflowStatus: z.enum(WORKFLOW_STATUSES).nullable().optional(),
}).strict();
export type LayoutChange = z.infer<typeof layoutChangeSchema>;

export function todayIso(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function nowHourIso(now = new Date()): string {
  return `${todayIso(now)}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

export function nextHourIso(now = new Date(), addHours = 1): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + addHours, 0, 0);
  return `${todayIso(d)}T${String(d.getHours()).padStart(2, '0')}:00`;
}

export const datePartOf = (dt?: string | null): string => (dt && DATE_RE.test(dt.slice(0, 10)) ? dt.slice(0, 10) : '');
export const hourPartOf = (dt?: string | null): string => (dt && dt.length >= 13 && dt[10] === 'T' ? dt.slice(11, 13) : '');

export function addHoursIso(base: string, hours: number): string {
  const dp = datePartOf(base);
  if (!dp) return base;
  const hp = hourPartOf(base);
  const y = Number(dp.slice(0, 4));
  const m = Number(dp.slice(5, 7));
  const d = Number(dp.slice(8, 10));
  const h = hp ? Number(hp) : 9;
  const next = new Date(y, m - 1, d, h + hours, 0, 0);
  return `${todayIso(next)}T${String(next.getHours()).padStart(2, '0')}:00`;
}

export function addDaysIso(baseIso: string, days: number): string {
  const clean = datePartOf(baseIso) || baseIso;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!m) return baseIso;
  const ts = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + days * 86_400_000;
  return new Date(ts).toISOString().slice(0, 10);
}

function endOfWeekIso(today: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today);
  if (!m) return today;
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  const toSunday = day === 0 ? 0 : 7 - day;
  return addDaysIso(today, toSunday);
}

export const scheduleKeyOf = (t: Pick<Layout, 'startAt' | 'dueDate'>): string => t.dueDate || t.startAt || '';

// 排序用计划键：开始时间优先，保证今天要开始或更早开始的任务排在前面。
export const scheduleSortKeyOf = (t: Pick<Layout, 'startAt' | 'dueDate'>): string => t.startAt || t.dueDate || '';

export function dateBucketOf(dueDate: string | null | undefined, stage: Stage, today = todayIso(), nowIso?: string): DateBucket {
  const d = datePartOf(dueDate);
  if (!d) return 'none';
  if (d < today) return stage === 'done' ? 'past' : 'overdue';
  if (d === today) {
    if (nowIso && dueDate && dueDate.includes('T') && dueDate < nowIso) {
      return stage === 'done' ? 'past' : 'overdue';
    }
    return 'today';
  }
  if (d === addDaysIso(today, 1)) return 'tomorrow';
  if (d <= endOfWeekIso(today)) return 'week';
  return 'later';
}

// 完整起止区间日期分桶：该今天开始或跨多天正处于区间内的任务（如 12/9→12/13）必须排在「今天」，绝不被 dueDate 甩到「本周内」漏看。
export function scheduleBucketOf(
  task: Pick<Layout, 'startAt' | 'dueDate' | 'workflowStatus'> & { stage: Stage },
  today = todayIso(),
  nowIso?: string,
): DateBucket {
  const sd = datePartOf(task.startAt);
  const dd = datePartOf(task.dueDate);
  if (!sd && !dd) return 'none';
  const done = task.stage === 'done' || isTerminalWorkflowStatus(resolveWorkflowStatus(task.workflowStatus, task.stage, task, today));
  if (done) {
    const endRaw = task.dueDate || task.startAt || '';
    const endDate = dd || sd;
    if (endDate < today) return 'past';
    if (endDate === today && nowIso && endRaw.includes('T') && endRaw < nowIso) return 'past';
    const anchor = sd && sd >= today ? sd : endDate;
    if (anchor <= today) return 'today';
    if (anchor === addDaysIso(today, 1)) return 'tomorrow';
    if (anchor <= endOfWeekIso(today)) return 'week';
    return 'later';
  }
  if (dd) {
    if (dd < today) return 'overdue';
    if (dd === today && nowIso && task.dueDate && task.dueDate.includes('T') && task.dueDate < nowIso) return 'overdue';
  } else if (sd && sd < today) {
    return 'overdue';
  }
  if ((sd && sd <= today) || (!sd && dd === today)) return 'today';
  const anchor = sd || dd;
  if (anchor === addDaysIso(today, 1)) return 'tomorrow';
  if (anchor <= endOfWeekIso(today)) return 'week';
  return 'later';
}

export function formatScheduleLabel(
  startAt?: string | null,
  dueDate?: string | null,
  today = todayIso(),
  nowIso?: string,
  stage: Stage = 'running',
): string {
  const target = dueDate || startAt;
  if (!target) return '';
  const tomorrow = addDaysIso(today, 1);
  const shortDay = (d: string) => (d === today ? '今天' : d === tomorrow ? '明天' : d.slice(5));
  const fmtPt = (dt: string) => {
    const d = datePartOf(dt);
    const h = hourPartOf(dt);
    return h ? `${shortDay(d)} ${h}:00` : shortDay(d);
  };
  const b = scheduleBucketOf({ startAt: startAt ?? null, dueDate: dueDate ?? null, stage }, today, nowIso);
  const overduePrefix = b === 'overdue' ? '逾期 ' : '';
  if (startAt && dueDate) {
    const sd = datePartOf(startAt);
    const dd = datePartOf(dueDate);
    const sh = hourPartOf(startAt);
    const dh = hourPartOf(dueDate);
    if (sd && sd === dd && sh && dh) return `${overduePrefix}${shortDay(sd)} ${sh}:00–${dh}:00`;
    return `${overduePrefix}${fmtPt(startAt)} → ${fmtPt(dueDate)}`;
  }
  if (dueDate) {
    return b === 'overdue' ? `逾期 ${fmtPt(dueDate)}` : `截止 ${fmtPt(dueDate)}`;
  }
  return `${fmtPt(startAt!)} 开始`;
}

export function depthOf(items: readonly Pick<Layout, 'id' | 'parentId'>[], taskId: string): number {
  const byId = new Map(items.map((x) => [x.id, x]));
  const seen = new Set<string>();
  let depth = 0;
  let cur = byId.get(taskId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    depth += 1;
    if (!cur.parentId || depth >= MAX_TASK_DEPTH + 4) break;
    cur = byId.get(cur.parentId);
  }
  return depth || 1;
}

export function descendantIds(items: readonly Pick<Layout, 'id' | 'parentId'>[], taskId: string): string[] {
  const children = new Map<string, string[]>();
  for (const it of items) {
    if (!it.parentId) continue;
    const list = children.get(it.parentId) ?? [];
    list.push(it.id);
    children.set(it.parentId, list);
  }
  const out: string[] = [];
  const seen = new Set<string>([taskId]);
  const stack = [...(children.get(taskId) ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const child of children.get(id) ?? []) stack.push(child);
  }
  return out;
}

export function subtreeHeight(items: readonly Pick<Layout, 'id' | 'parentId'>[], taskId: string): number {
  const children = new Map<string, string[]>();
  for (const it of items) {
    if (!it.parentId) continue;
    const list = children.get(it.parentId) ?? [];
    list.push(it.id);
    children.set(it.parentId, list);
  }
  const walk = (id: string, seen: Set<string>): number => {
    let best = 1;
    for (const cid of children.get(id) ?? []) {
      if (seen.has(cid)) continue;
      const nextSeen = new Set(seen);
      nextSeen.add(cid);
      best = Math.max(best, 1 + walk(cid, nextSeen));
    }
    return best;
  };
  return walk(taskId, new Set([taskId]));
}

export function canReparent(
  items: readonly Pick<Layout, 'id' | 'parentId'>[],
  taskId: string,
  nextParentId: string | null | undefined,
): { ok: boolean; reason?: string } {
  if (!nextParentId) return { ok: true };
  if (nextParentId === taskId) return { ok: false, reason: '不能把自己设为母任务' };
  const byId = new Map(items.map((x) => [x.id, x]));
  if (!byId.has(taskId)) return { ok: false, reason: '没找到这件任务' };
  if (!byId.has(nextParentId)) return { ok: false, reason: '没找到目标母任务' };
  // 防成环：目标母任务的祖先链不能包含当前任务
  const seen = new Set<string>();
  let cur: Pick<Layout, 'id' | 'parentId'> | undefined = byId.get(nextParentId);
  while (cur && !seen.has(cur.id)) {
    if (cur.id === taskId) return { ok: false, reason: '不能把任务挂到它自己的子任务下面' };
    seen.add(cur.id);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  const pDepth = depthOf(items, nextParentId);
  const myHeight = subtreeHeight(items, taskId);
  if (pDepth + myHeight > MAX_TASK_DEPTH) return { ok: false, reason: `最多支持 ${MAX_TASK_DEPTH} 层母子级联` };
  return { ok: true };
}

// 套用一份整理方案：任务一件不多、一件不少，顺序不变；方案里不认识的任务或非法挂载直接忽略。
export function applyChanges(layout: Layout[], changes: LayoutChange[]): Layout[] {
  const byId = new Map(changes.map((c) => [c.id, c]));
  const next = layout.map((t) => {
    const c = byId.get(t.id);
    if (!c) return t;
    const updated: Layout = {
      id: t.id,
      project: c.project !== undefined ? cleanProject(c.project) : t.project,
      priority: c.priority ?? t.priority,
      horizon: c.horizon ?? t.horizon,
    };
    const nextStart = c.startAt !== undefined ? c.startAt : t.startAt;
    if (nextStart) updated.startAt = nextStart;
    const nextDue = c.dueDate !== undefined ? c.dueDate : t.dueDate;
    if (nextDue) updated.dueDate = nextDue;
    const nextWs = c.workflowStatus !== undefined ? c.workflowStatus : t.workflowStatus;
    if (nextWs) updated.workflowStatus = nextWs;
    if (t.parentId) updated.parentId = t.parentId;
    return updated;
  });
  for (const c of changes) {
    if (c.parentId === undefined) continue;
    const idx = next.findIndex((x) => x.id === c.id);
    if (idx < 0) continue;
    if (c.parentId === null) {
      const { parentId: _drop, ...rest } = next[idx]!;
      next[idx] = rest;
    } else if (canReparent(next, c.id, c.parentId).ok) {
      next[idx] = { ...next[idx]!, parentId: c.parentId };
    }
  }
  return next;
}

export const changedIds = (before: Layout[], after: Layout[]) => {
  const prev = new Map(before.map((t) => [t.id, t]));
  return after.filter((t) => {
    const p = prev.get(t.id);
    return (
      !p ||
      p.project !== t.project ||
      p.priority !== t.priority ||
      p.horizon !== t.horizon ||
      (p.parentId ?? null) !== (t.parentId ?? null) ||
      (p.startAt ?? null) !== (t.startAt ?? null) ||
      (p.dueDate ?? null) !== (t.dueDate ?? null) ||
      (p.workflowStatus ?? null) !== (t.workflowStatus ?? null)
    );
  }).map((t) => t.id);
};

export interface TreeTask extends Layout { stage: Stage; updatedAt: string; title?: string; sop?: string; done?: number; total?: number }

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
  // 未排期始终垫底，不管正倒序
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
        // 默认最近更新在前，倒序为最早更新在前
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

export interface TaskBranch<T extends TreeTask> {
  task: T;
  depth: number;
  children: TaskBranch<T>[];
  stats: { total: number; done: number; mine: number };
}

export function buildTaskForest<T extends TreeTask>(tasks: T[]): TaskBranch<T>[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const childMap = new Map<string, T[]>();
  const roots: T[] = [];
  for (const t of tasks) {
    const pid = t.parentId && t.parentId !== t.id && byId.has(t.parentId) ? t.parentId : null;
    if (!pid) {
      roots.push(t);
    } else {
      const list = childMap.get(pid) ?? [];
      list.push(t);
      childMap.set(pid, list);
    }
  }
  const visited = new Set<string>();
  const buildNode = (t: T, depth: number): TaskBranch<T> => {
    visited.add(t.id);
    const rawKids = depth < MAX_TASK_DEPTH ? (childMap.get(t.id) ?? []).filter((c) => !visited.has(c.id)) : [];
    const children = rawKids.map((c) => buildNode(c, depth + 1));
    const stats = children.reduce(
      (acc, c) => ({
        total: acc.total + 1 + c.stats.total,
        done: acc.done + (c.task.stage === 'done' ? 1 : 0) + c.stats.done,
        mine: acc.mine + (turnOf(c.task.stage) === 'mine' ? 1 : 0) + c.stats.mine,
      }),
      { total: 0, done: 0, mine: 0 },
    );
    return { task: t, depth, children, stats };
  };
  const forest = roots.map((r) => buildNode(r, 1));
  // 防任何异常孤环导致漏掉任务：未访问节点自动提升为根
  for (const t of tasks) {
    if (!visited.has(t.id)) forest.push(buildNode(t, 1));
  }
  return forest;
}

export function ancestorPath(allById: ReadonlyMap<string, Pick<TreeTask, 'id' | 'parentId' | 'title'>>, taskId: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>([taskId]);
  let cur = allById.get(taskId)?.parentId;
  while (cur && !seen.has(cur) && chain.length < MAX_TASK_DEPTH) {
    seen.add(cur);
    const node = allById.get(cur);
    if (!node) break;
    chain.unshift(node.title ?? '');
    cur = node.parentId ?? undefined;
  }
  return chain.filter(Boolean);
}

export function subtreeTasks<T extends TreeTask>(branch: TaskBranch<T>): T[] {
  return [branch.task, ...branch.children.flatMap(subtreeTasks)];
}

export function isTreeDone<T extends TreeTask>(branch: TaskBranch<T>): boolean {
  return branch.task.stage === 'done' && branch.children.every(isTreeDone);
}

// 整棵母子树的有效日期桶：只要母任务或任一活跃子任务已逾期/今天开始，整棵树就按最紧迫的活跃桶浮现，既不漏看今天任务，也不拆散母子挂载。
const ACTIVE_BUCKET_RANK: DateBucket[] = ['overdue', 'today', 'tomorrow', 'week', 'later', 'none', 'past'];
export function treeDateBucket<T extends TreeTask>(branch: TaskBranch<T>, today = todayIso(), nowIso?: string): DateBucket {
  const all = subtreeTasks(branch);
  const active = all.filter((t) => t.stage !== 'done' && !isTerminalWorkflowStatus(resolveWorkflowStatus(t.workflowStatus, t.stage, t, today)));
  if (active.length > 0) {
    let best: DateBucket = 'none';
    for (const t of active) {
      const b = scheduleBucketOf(t, today, nowIso);
      if (ACTIVE_BUCKET_RANK.indexOf(b) < ACTIVE_BUCKET_RANK.indexOf(best)) best = b;
    }
    return best;
  }
  const buckets = all.map((t) => scheduleBucketOf(t, today, nowIso));
  if (buckets.includes('today')) return 'today';
  if (buckets.includes('past')) return 'past';
  return buckets[0] ?? 'none';
}

export function treeTurnOf<T extends TreeTask>(branch: TaskBranch<T>): Turn {
  const all = subtreeTasks(branch);
  if (all.some((t) => turnOf(t.stage) === 'mine')) return 'mine';
  if (all.some((t) => turnOf(t.stage) === 'ai')) return 'ai';
  return 'done';
}

// 按整棵母子树把已完成树与未完成树分开，避免把进行中母任务名下已完成的子任务强行拆出去。
export function partitionTreesByDone<T extends TreeTask>(tasks: T[]): { active: T[]; done: T[] } {
  const forest = buildTaskForest(tasks);
  const active: T[] = [];
  const done: T[] = [];
  for (const b of forest) {
    if (isTreeDone(b)) done.push(...subtreeTasks(b));
    else active.push(...subtreeTasks(b));
  }
  return { active, done };
}

export interface Group<T> { key: string; label: string; tasks: T[] }
export function groupTasks<T extends TreeTask>(tasks: T[], view: View, today = todayIso(), nowIso?: string): Group<T>[] {
  const sorted = sortTasks(tasks);
  // 全视图统一先认母子血缘、再按整棵树归组：跨日期/跨状态/跨项目绝不拆散已挂载的子任务，同时保证总数零漏零重。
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
  // 按项目：有事等我的项目在前，未归类永远在最后。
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

// 多个条件依次分组：先按第一个分，再在每组里按下一个分。每一层可以单独倒序；“未归类 / 未排期”始终排在最后。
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

// 任务清单默认只回答一个问题：现在轮到谁。等我确认、等我决定、停住的都算“等我处理”。
export type Turn = 'mine' | 'ai' | 'done';
export const TURNS: Turn[] = ['mine', 'ai', 'done'];
export const TURN_LABEL: Record<Turn, string> = { mine: '等我处理', ai: 'AI 在做', done: '已完成' };
export const turnOf = (stage: Stage): Turn => (stage === 'done' ? 'done' : stage === 'running' ? 'ai' : 'mine');
// 每一段里默认按最近变动排，也支持按统一排序键排；按整棵母子树归段，与任务树/甘特保持同一套挂载逻辑。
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
  project?: string | undefined; // '' = 全部，'__ungrouped__' = 未归类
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
  // 兼容早期单条平铺规则：只迁入对应 viewKind，不污染其他视图。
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

// 任务清单的几种看法：list = 默认清单（现在轮到谁）；tree = 任务树（可整理）；gallery = 画册；table = 表格；gantt = 甘特图。
// 分组和每层的正倒序对画册、表格与甘特都生效；表格另外可以点列头排序（只在各组内部排）。
export const MODES = ['gallery', 'table', 'gantt'] as const;
export type Mode = (typeof MODES)[number];
export const parseMode = (v: unknown): Mode | undefined => MODES.find((m) => m === v);

export const GANTT_WIDTH_BOUNDS = {
  leftMin: 220,
  leftMax: 640,
  leftDefault: 340,
  dayMin: 48,
  dayMax: 220,
  dayDefault: 76,
  hourMin: 38,
  hourMax: 160,
  hourDefault: 56,
} as const;

export interface GanttLayoutWidths {
  leftWidth: number;
  dayColWidth: number;
  hourColWidth: number;
}

export function clampGanttWidths(input?: Partial<GanttLayoutWidths> | null): GanttLayoutWidths {
  const clamp = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;
  return {
    leftWidth: clamp(input?.leftWidth, GANTT_WIDTH_BOUNDS.leftMin, GANTT_WIDTH_BOUNDS.leftMax, GANTT_WIDTH_BOUNDS.leftDefault),
    dayColWidth: clamp(input?.dayColWidth, GANTT_WIDTH_BOUNDS.dayMin, GANTT_WIDTH_BOUNDS.dayMax, GANTT_WIDTH_BOUNDS.dayDefault),
    hourColWidth: clamp(input?.hourColWidth, GANTT_WIDTH_BOUNDS.hourMin, GANTT_WIDTH_BOUNDS.hourMax, GANTT_WIDTH_BOUNDS.hourDefault),
  };
}

export type GanttScale = 'day' | 'hour';
export interface GanttCol { key: string; label: string; sub: string; isToday: boolean; startMs: number; endMs: number }
export interface GanttWindow { scale: GanttScale; anchorDate: string; startDate: string; endDate: string; startMs: number; endMs: number; cols: GanttCol[] }
export type GanttBar =
  | { visible: true; leftPct: number; widthPct: number; clampedLeft: boolean; clampedRight: boolean; startMs: number; endMs: number }
  | { visible: false; side: 'left' | 'right'; startMs: number; endMs: number };

export function parseLocalDateTimeMs(dt?: string | null, fallbackHour = 9): number | null {
  const dp = datePartOf(dt);
  if (!dp) return null;
  const hp = hourPartOf(dt);
  const hh = hp ? Number(hp) : fallbackHour;
  const mm = dt && dt.length >= 16 && dt[10] === 'T' ? Number(dt.slice(14, 16)) || 0 : 0;
  return new Date(Number(dp.slice(0, 4)), Number(dp.slice(5, 7)) - 1, Number(dp.slice(8, 10)), hh, mm, 0, 0).getTime();
}

const WEEKDAY_ZH = ['日', '一', '二', '三', '四', '五', '六'] as const;
export function ganttWindow(
  _tasks: readonly Pick<Layout, 'startAt' | 'dueDate'>[],
  scale: GanttScale,
  anchorDate: string,
  today = todayIso(),
): GanttWindow {
  const anchor = datePartOf(anchorDate) || today;
  if (scale === 'hour') {
    const startMs = parseLocalDateTimeMs(`${anchor}T00:00`, 0)!;
    const cols: GanttCol[] = HOURS.map((h, i) => ({
      key: `${anchor}-${h}`,
      label: `${h}:00`,
      sub: '',
      isToday: anchor === today,
      startMs: startMs + i * 3_600_000,
      endMs: startMs + (i + 1) * 3_600_000,
    }));
    return { scale, anchorDate: anchor, startDate: anchor, endDate: anchor, startMs, endMs: startMs + 24 * 3_600_000, cols };
  }
  const startDate = addDaysIso(anchor, -2);
  const cols: GanttCol[] = Array.from({ length: 14 }, (_, i) => {
    const d = addDaysIso(startDate, i);
    const s = parseLocalDateTimeMs(`${d}T00:00`, 0)!;
    const e = parseLocalDateTimeMs(`${addDaysIso(d, 1)}T00:00`, 0)!;
    const wd = new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))).getDay();
    return { key: d, label: d.slice(5), sub: `周${WEEKDAY_ZH[wd]}`, isToday: d === today, startMs: s, endMs: e };
  });
  return { scale, anchorDate: anchor, startDate, endDate: addDaysIso(startDate, 13), startMs: cols[0]!.startMs, endMs: cols[13]!.endMs, cols };
}

export function ganttBarOf(task: Pick<Layout, 'startAt' | 'dueDate'>, startMs: number, endMs: number): GanttBar | null {
  const ONE_HOUR = 3_600_000;
  const hasStart = !!datePartOf(task.startAt);
  const hasDue = !!datePartOf(task.dueDate);
  if (!hasStart && !hasDue) return null;
  let sMs: number;
  let eMs: number;
  if (hasStart && hasDue) {
    sMs = parseLocalDateTimeMs(task.startAt, 9)!;
    eMs = Math.max(parseLocalDateTimeMs(task.dueDate, 18)!, sMs + ONE_HOUR);
  } else if (hasDue) {
    eMs = parseLocalDateTimeMs(task.dueDate, 18)!;
    sMs = eMs - ONE_HOUR;
  } else {
    sMs = parseLocalDateTimeMs(task.startAt, 9)!;
    eMs = sMs + ONE_HOUR;
  }
  if (eMs <= startMs) return { visible: false, side: 'left', startMs: sMs, endMs: eMs };
  if (sMs >= endMs) return { visible: false, side: 'right', startMs: sMs, endMs: eMs };
  const span = Math.max(1, endMs - startMs);
  const clampedLeft = sMs < startMs;
  const clampedRight = eMs > endMs;
  const visS = Math.max(sMs, startMs);
  const visE = Math.min(eMs, endMs);
  const leftPct = ((visS - startMs) / span) * 100;
  const widthPct = Math.max(2.5, Math.min(100 - leftPct, ((visE - visS) / span) * 100));
  return { visible: true, leftPct, widthPct, clampedLeft, clampedRight, startMs: sMs, endMs: eMs };
}

export function flattenForest<T extends TreeTask>(
  forest: TaskBranch<T>[],
  collapsedIds?: ReadonlySet<string>,
): { task: T; depth: number; stats: TaskBranch<T>['stats']; hasChildren: boolean; subtreeIds: string[] }[] {
  const collectIds = (b: TaskBranch<T>): string[] => [b.task.id, ...b.children.flatMap(collectIds)];
  const walk = (b: TaskBranch<T>): { task: T; depth: number; stats: TaskBranch<T>['stats']; hasChildren: boolean; subtreeIds: string[] }[] => [
    { task: b.task, depth: b.depth, stats: b.stats, hasChildren: b.children.length > 0, subtreeIds: collectIds(b).slice(1) },
    ...(collapsedIds?.has(b.task.id) ? [] : b.children.flatMap(walk)),
  ];
  return forest.flatMap(walk);
}

// 成果严格挂回对应 SOP 步骤之下，并按产出原始顺序（state.outputs[].items）正序排列；旧数据缺少 stepId 时按标题回推，仍无法匹配的兜底归入 unmapped 不丢失。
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

// 批次母任务（L1）根据名下子任务（L2）的只读进度联动：
// 1. 绝不覆盖机主已手动设定的终态（已完成/已取消）；
// 2. 任一子任务已启动推进或有子任务完成时，L1 自动呈现推进中；
// 3. 全部子任务均到达终态（已完成/已取消）时，返回 ready_to_close 提示机主收口，绝不静默代完结。
export interface ParentRollup {
  childCount: number;
  doneCount: number;
  canceledCount: number;
  terminalCount: number;
  activeCount: number;
  state: 'none' | 'unstarted' | 'active' | 'ready_to_close';
  effectiveStatus?: WorkflowStatus;
}

export function parentRollupOf<T extends TreeTask>(
  tasks: readonly T[],
  parentId: string,
  today = todayIso(),
): ParentRollup {
  const empty: ParentRollup = { childCount: 0, doneCount: 0, canceledCount: 0, terminalCount: 0, activeCount: 0, state: 'none' };
  const parent = tasks.find((t) => t.id === parentId);
  if (!parent) return empty;
  const descIds = descendantIds(tasks, parentId);
  if (!descIds.length) return empty;
  const descSet = new Set(descIds);
  const children = tasks.filter((t) => descSet.has(t.id));
  let doneCount = 0;
  let canceledCount = 0;
  let activeCount = 0;
  for (const c of children) {
    const ws = resolveWorkflowStatus(c.workflowStatus, c.stage, c, today);
    const isCanceled = ws === 'canceled';
    const isDone = !isCanceled && (c.stage === 'done' || ws === 'done');
    if (isDone) doneCount += 1;
    else if (isCanceled) canceledCount += 1;
    else {
      const actuallyStarted =
        c.stage === 'running' ||
        c.stage === 'decide' ||
        c.stage === 'paused' ||
        c.workflowStatus === 'in_progress' ||
        c.workflowStatus === 'testing' ||
        c.workflowStatus === 'review';
      if (actuallyStarted) activeCount += 1;
    }
  }
  const terminalCount = doneCount + canceledCount;
  // 尊重母任务已有的终态（包括机主手动设为已完成/已取消）
  if (parent.stage === 'done' || parent.workflowStatus === 'done' || parent.workflowStatus === 'canceled') {
    return { childCount: children.length, doneCount, canceledCount, terminalCount, activeCount, state: 'none' };
  }
  if (terminalCount === children.length) {
    const keepActive = parent.workflowStatus === 'in_progress' || parent.workflowStatus === 'testing' || parent.workflowStatus === 'review';
    return {
      childCount: children.length,
      doneCount,
      canceledCount,
      terminalCount,
      activeCount,
      state: 'ready_to_close',
      effectiveStatus: keepActive ? parent.workflowStatus! : 'review',
    };
  }
  if (activeCount > 0 || doneCount > 0) {
    const keepExplicitActive = parent.workflowStatus === 'testing' || parent.workflowStatus === 'review';
    return {
      childCount: children.length,
      doneCount,
      canceledCount,
      terminalCount,
      activeCount,
      state: 'active',
      effectiveStatus: keepExplicitActive ? parent.workflowStatus! : 'in_progress',
    };
  }
  return { childCount: children.length, doneCount, canceledCount, terminalCount, activeCount, state: 'unstarted' };
}

// 解析含母子联动在内的有效展示状态：L1 受 L2 活跃进度拉升为「进行中」，但始终尊重人工终态覆盖。
export function effectiveTaskWorkflowStatus<T extends TreeTask>(
  task: T,
  allTasks: readonly T[],
  today = todayIso(),
): WorkflowStatus {
  if (task.workflowStatus === 'done' || task.workflowStatus === 'canceled' || task.stage === 'done') {
    return resolveWorkflowStatus(task.workflowStatus, task.stage, task, today);
  }
  const rollup = parentRollupOf(allTasks, task.id, today);
  if (rollup.state === 'active' && rollup.effectiveStatus) return rollup.effectiveStatus;
  if (rollup.state === 'ready_to_close' && rollup.effectiveStatus) return rollup.effectiveStatus;
  return resolveWorkflowStatus(task.workflowStatus, task.stage, task, today);
}

// 今日待开工提醒：抓取排期落入「今天」或「已逾期」、且尚未真正进入执行的任务（含 L1 与 L2）。
// 注意：即使任务到达开始日后工作流标签自动呈「进行中」，只要仍停在对齐理解（stage==='confirm'）且非已有活跃子任务的 L1，依然会浮出防漏看。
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

// 一键顺延到明天：保留原有起止小时与跨度，把未开工任务平滑推后到明天开始。
export function deferScheduleToTomorrow(
  task: Pick<Layout, 'startAt' | 'dueDate'>,
  today = todayIso(),
): { startAt: string | null; dueDate: string | null } {
  const tomorrow = addDaysIso(today, 1);
  const sh = hourPartOf(task.startAt) || '09';
  const dh = hourPartOf(task.dueDate) || '18';
  const sd = datePartOf(task.startAt);
  const dd = datePartOf(task.dueDate);
  if (sd && dd) {
    const spanDays = Math.max(
      0,
      Math.round(
        (Date.UTC(Number(dd.slice(0, 4)), Number(dd.slice(5, 7)) - 1, Number(dd.slice(8, 10))) -
          Date.UTC(Number(sd.slice(0, 4)), Number(sd.slice(5, 7)) - 1, Number(sd.slice(8, 10)))) /
          86_400_000,
      ),
    );
    const nextDueDay = addDaysIso(tomorrow, spanDays);
    const safeDh = spanDays === 0 && Number(dh) < Number(sh) ? sh : dh;
    return { startAt: `${tomorrow}T${sh}:00`, dueDate: `${nextDueDay}T${safeDh}:00` };
  }
  if (sd) return { startAt: `${tomorrow}T${sh}:00`, dueDate: null };
  const safeDh = Number(dh) < Number(sh) ? sh : dh;
  return { startAt: `${tomorrow}T${sh}:00`, dueDate: `${tomorrow}T${safeDh}:00` };
}
// 把一层套一层的分组摊平成“最里面一层”的小组，带上一路的组名，画册和表格按它一段一段排。
export function flattenGroups<T>(groups: NestedGroup<T>[], path: string[] = []): { key: string; path: string[]; tasks: T[] }[] {
  return groups.flatMap((g) => { const here = [...path, g.label]; return g.children.length ? flattenGroups(g.children, here) : [{ key: here.join(' / '), path: here, tasks: g.tasks }]; });
}
// 点列头排序：未归类的项目与未排期日期始终排在最后。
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

// AI 在任务清单里提的“新建 / 删除”方案：只是清单，机主逐项点了才做。删除只认清单里真有的任务，同一件不重复。
export const TASK_NEW_LIMIT = 3; export const TASK_DELETE_LIMIT = 20;
export function settleTaskProposal(out: { task_new: string[]; task_delete: number[] }, ids: string[]): { create: string[]; remove: string[] } {
  const create = [...new Set(out.task_new.map((x) => x.trim().slice(0, 2000)).filter((x) => x.length >= 4))].slice(0, TASK_NEW_LIMIT);
  const remove = [...new Set(out.task_delete.flatMap((n) => { const id = Number.isInteger(n) ? ids[n - 1] : undefined; return id ? [id] : []; }))].slice(0, TASK_DELETE_LIMIT);
  return { create, remove };
}
