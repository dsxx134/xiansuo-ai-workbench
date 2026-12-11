// 任务 6 层母子森林、级联挂载校验、子任务汇总联动（L1/L2 Rollup）与无损重组纯规则。
import {
  MAX_TASK_DEPTH,
  cleanProject,
  isTerminalWorkflowStatus,
  resolveWorkflowStatus,
  scheduleBucketOf,
  todayIso,
  type DateBucket,
  type Layout,
  type LayoutChange,
  type Stage,
  type TreeTask,
  type WorkflowStatus,
} from './task-schedule';

export type Turn = 'mine' | 'ai' | 'done';
export const TURNS: Turn[] = ['mine', 'ai', 'done'];
export const TURN_LABEL: Record<Turn, string> = { mine: '等我处理', ai: 'AI 在做', done: '已完成' };
export const turnOf = (stage: Stage): Turn => (stage === 'done' ? 'done' : stage === 'running' ? 'ai' : 'mine');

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
