// 任务清单的纯规则：共同状态、分组视图、排序，以及“整理只改归属、不丢任务”的保证。不依赖浏览器或服务端。
import { z } from 'zod';

export const PRIORITIES = ['high', 'medium', 'low'] as const;
export const HORIZONS = ['short', 'long'] as const;
export const VIEWS = ['project', 'status', 'priority', 'horizon'] as const;
export type Priority = (typeof PRIORITIES)[number];
export type Horizon = (typeof HORIZONS)[number];
export type View = (typeof VIEWS)[number];
export const UNGROUPED = '未归类';
export const PRIORITY_LABEL: Record<Priority, string> = { high: '高', medium: '中', low: '低' };
export const HORIZON_LABEL: Record<Horizon, string> = { short: '短期', long: '长期' };

// 所有任务共用的五种状态。
export type Stage = 'confirm' | 'decide' | 'running' | 'paused' | 'done';
export const STAGES: Stage[] = ['confirm', 'decide', 'running', 'paused', 'done'];
export const STAGE_LABEL: Record<Stage, string> = { confirm: '等我确认理解', decide: '等我决定', running: '进行中', paused: '已暂停', done: '已完成' };
export function stageOf(s: { status: string; paused?: boolean; error?: unknown }): Stage {
  if (s.status === 'done') return 'done';
  if (s.status === 'confirming' || s.status === 'draft') return 'confirm';
  if (s.status === 'waiting') return 'decide';
  return s.paused || s.error ? 'paused' : 'running';
}
// 等我处理的排最前，其次进行中，最后已完成。
const RANK: Record<Stage, number> = { confirm: 0, decide: 0, paused: 1, running: 1, done: 2 };

export const cleanProject = (name: string) => { const p = name.replace(/\s+/g, ' ').trim().slice(0, 40); return p === UNGROUPED ? '' : p; };

export const layoutSchema = z.object({ id: z.string().uuid(), project: z.string().max(200), priority: z.enum(PRIORITIES), horizon: z.enum(HORIZONS) });
export type Layout = z.infer<typeof layoutSchema>;
// 一次整理只能动这三项，别的字段一律拒绝。
export const layoutChangeSchema = z.object({ id: z.string().uuid(), project: z.string().max(200).optional(), priority: z.enum(PRIORITIES).optional(), horizon: z.enum(HORIZONS).optional() }).strict();
export type LayoutChange = z.infer<typeof layoutChangeSchema>;

// 套用一份整理方案：任务一件不多、一件不少，顺序不变；方案里不认识的任务直接忽略。
export function applyChanges(layout: Layout[], changes: LayoutChange[]): Layout[] {
  const byId = new Map(changes.map((c) => [c.id, c]));
  return layout.map((t) => {
    const c = byId.get(t.id);
    if (!c) return t;
    return { id: t.id, project: c.project !== undefined ? cleanProject(c.project) : t.project, priority: c.priority ?? t.priority, horizon: c.horizon ?? t.horizon };
  });
}
export const changedIds = (before: Layout[], after: Layout[]) => {
  const prev = new Map(before.map((t) => [t.id, t]));
  return after.filter((t) => { const p = prev.get(t.id); return !p || p.project !== t.project || p.priority !== t.priority || p.horizon !== t.horizon; }).map((t) => t.id);
};

export interface TreeTask extends Layout { stage: Stage; updatedAt: string }
export function sortTasks<T extends TreeTask>(tasks: T[]): T[] {
  return [...tasks].sort((a, b) => RANK[a.stage] - RANK[b.stage] || b.updatedAt.localeCompare(a.updatedAt));
}
export interface Group<T> { key: string; label: string; tasks: T[] }
export function groupTasks<T extends TreeTask>(tasks: T[], view: View): Group<T>[] {
  const sorted = sortTasks(tasks);
  const fixed = (keys: readonly string[], label: (k: string) => string, keyOf: (t: T) => string) =>
    keys.map((k) => ({ key: k, label: label(k), tasks: sorted.filter((t) => keyOf(t) === k) })).filter((g) => g.tasks.length);
  if (view === 'status') return fixed(STAGES, (k) => STAGE_LABEL[k as Stage], (t) => t.stage);
  if (view === 'priority') return fixed(PRIORITIES, (k) => `优先级 ${PRIORITY_LABEL[k as Priority]}`, (t) => t.priority);
  if (view === 'horizon') return fixed(HORIZONS, (k) => HORIZON_LABEL[k as Horizon], (t) => t.horizon);
  // 按项目：有事等我的项目在前，未归类永远在最后。
  const groups = new Map<string, T[]>();
  for (const t of sorted) groups.set(t.project, [...(groups.get(t.project) ?? []), t]);
  return [...groups.entries()].filter(([k]) => k).map(([k, ts]) => ({ key: k, label: k, tasks: ts }))
    .concat(groups.has('') ? [{ key: '', label: UNGROUPED, tasks: groups.get('') ?? [] }] : []);
}

// 多个条件依次分组：先按第一个分，再在每组里按下一个分。每一层可以单独倒序；“未归类”始终排在最后。
export const parseDims = (by: unknown): View[] => { const out = [...new Set(String(by ?? '').split(',').flatMap((x) => VIEWS.filter((v) => v === x.trim())))]; return out.length ? out : ['project']; };
export function groupOrdered<T extends TreeTask>(tasks: T[], view: View, desc: boolean): Group<T>[] {
  const groups = groupTasks(tasks, view);
  if (!desc) return groups;
  const last = groups.filter((g) => view === 'project' && !g.key);
  return [...groups.filter((g) => !last.includes(g)).reverse(), ...last];
}
export interface NestedGroup<T> extends Group<T> { dim: View; children: NestedGroup<T>[] }
export function groupNested<T extends TreeTask>(tasks: T[], dims: View[], desc: View[]): NestedGroup<T>[] {
  const [dim, ...rest] = dims;
  if (!dim) return [];
  return groupOrdered(tasks, dim, desc.includes(dim)).map((g) => ({ ...g, dim, children: groupNested(g.tasks, rest, desc) }));
}
