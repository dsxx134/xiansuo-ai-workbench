// 业务 SOP 与 Skill 板块通用的纯筛选、排序、多层分组与展示规则保存 schema（不依赖浏览器或服务端）。
import { z } from 'zod';

export const BOARD_MODES = ['gallery', 'table'] as const;
export type BoardMode = (typeof BOARD_MODES)[number];
export const BOARD_MODE_LABEL: Record<BoardMode, string> = { gallery: '画册', table: '表格' };
export const NO_SKILL_FILTER = '__none__';

export interface BoardViewRuleBase<
  TDim extends string = string,
  TSortKey extends string = string,
  TFilter = Record<string, unknown>,
> {
  by: TDim[];
  desc: TDim[];
  sortKey: TSortKey;
  sortDesc: boolean;
  filter: TFilter;
}

export function normalizeBoardFilter<TFilter extends object>(f: TFilter): TFilter {
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(f as Record<string, unknown>)) {
    if (typeof raw === 'string') {
      const val = key === 'q' ? raw.trim() : raw;
      if (val && val !== 'all') out[key] = val;
    } else if (typeof raw === 'boolean') {
      if (raw) out[key] = true;
    } else if (raw !== undefined && raw !== null) {
      out[key] = raw;
    }
  }
  return out as TFilter;
}

function createByViewPrefSchema<TRule extends z.ZodTypeAny>(
  ruleSchema: TRule,
  legacyModeKey = 'view',
) {
  const v2Schema = z.object({
    byView: z.object({
      gallery: ruleSchema.optional(),
      table: ruleSchema.optional(),
    }).default({}),
  });
  return z.preprocess((raw) => {
    if (!raw || typeof raw !== 'object') return { byView: {} };
    const obj = raw as Record<string, unknown>;
    if ('byView' in obj && obj['byView'] && typeof obj['byView'] === 'object') return obj;
    const bm = BOARD_MODES.find((k) => k === obj[legacyModeKey]);
    if (bm) {
      const parsedRule = ruleSchema.safeParse(obj);
      if (parsedRule.success) return { byView: { [bm]: parsedRule.data } };
    }
    return { byView: {} };
  }, v2Schema);
}

export interface CreateBoardViewPrefOptions<
  TFilter extends object,
  TMode extends string = BoardMode,
  TRule extends BoardViewRuleBase<any, any, TFilter> = BoardViewRuleBase<string, string, TFilter>,
  TPref = { byView: Partial<Record<TMode, TRule>> },
> {
  defaultMode?: TMode;
  defaultRule: TRule;
  countFilters?: (filter: TFilter) => number;
  normalizeFilter?: (filter: TFilter) => TFilter;
  normalizeRule?: (rule: TRule) => TRule;
  getRule?: (pref: TPref | null | undefined, mode: TMode) => TRule | null;
  setRule?: (pref: TPref | null | undefined, mode: TMode, rule: TRule | null) => TPref | null;
}

export interface BoardViewPrefConfig<
  TFilter extends object,
  TMode extends string = BoardMode,
  TRule extends BoardViewRuleBase<any, any, TFilter> = BoardViewRuleBase<string, string, TFilter>,
  TPref = { byView: Partial<Record<TMode, TRule>> },
> {
  storageKey: string;
  defaultMode: TMode;
  defaultRule: TRule;
  countFilters: (filter: TFilter) => number;
  normalizeFilter: (filter: TFilter) => TFilter;
  normalizeRule: (rule: TRule) => TRule;
  getRule: (pref: TPref | null | undefined, mode: TMode) => TRule | null;
  setRule: (pref: TPref | null | undefined, mode: TMode, rule: TRule | null) => TPref | null;
}

export function createBoardViewPref<
  TFilter extends object,
  TMode extends string = BoardMode,
  TRule extends BoardViewRuleBase<any, any, TFilter> = BoardViewRuleBase<string, string, TFilter>,
  TPref = { byView: Partial<Record<TMode, TRule>> },
>(
  storageKey: string,
  defaults: CreateBoardViewPrefOptions<TFilter, TMode, TRule, TPref>,
): BoardViewPrefConfig<TFilter, TMode, TRule, TPref> {
  const normalizeFilter = defaults.normalizeFilter ?? ((f: TFilter) => normalizeBoardFilter(f));
  const countFilters = defaults.countFilters ?? ((f: TFilter) => Object.keys(normalizeFilter(f)).length);
  const normalizeRule = defaults.normalizeRule ?? ((rule: TRule) => ({
    ...rule,
    desc: rule.desc.filter((d: string) => rule.by.includes(d)),
    filter: normalizeFilter((rule.filter ?? {}) as TFilter),
  }));
  const getRule = defaults.getRule ?? ((pref: TPref | null | undefined, mode: TMode): TRule | null => {
    const bag = pref as { byView?: Partial<Record<TMode, TRule>> } | null | undefined;
    return bag?.byView?.[mode] ?? null;
  });
  const setRule = defaults.setRule ?? ((pref: TPref | null | undefined, mode: TMode, rule: TRule | null): TPref | null => {
    const bag = pref as { byView?: Partial<Record<TMode, TRule>> } | null | undefined;
    const nextByView: Partial<Record<TMode, TRule>> = { ...(bag?.byView ?? {}) };
    if (rule === null) delete nextByView[mode];
    else nextByView[mode] = rule;
    return Object.values(nextByView).some(Boolean) ? ({ byView: nextByView } as TPref) : null;
  });

  return {
    storageKey,
    defaultMode: (defaults.defaultMode ?? 'gallery') as TMode,
    defaultRule: defaults.defaultRule,
    countFilters,
    normalizeFilter,
    normalizeRule,
    getRule,
    setRule,
  };
}

export interface NestedBoardGroup<D extends string, T> {
  dim: D;
  key: string;
  label: string;
  items: T[];
  children: NestedBoardGroup<D, T>[];
}

function groupByDim<D extends string, T>(
  items: T[],
  dim: D,
  bucketsFor: (dim: D, list: T[]) => { key: string; label: string; items: T[] }[],
  desc: boolean,
  pinLastKeys: readonly string[] = [],
): { key: string; label: string; items: T[] }[] {
  const groups = bucketsFor(dim, items).filter((g) => g.items.length > 0);
  if (!desc) return groups;
  const pinned = groups.filter((g) => pinLastKeys.includes(g.key));
  const body = groups.filter((g) => !pinLastKeys.includes(g.key)).reverse();
  return [...body, ...pinned];
}

function groupNestedGeneric<D extends string, T>(
  items: T[],
  dims: readonly D[],
  desc: readonly D[],
  bucketsFor: (dim: D, list: T[]) => { key: string; label: string; items: T[] }[],
  pinLastKeys: readonly string[] = [],
): NestedBoardGroup<D, T>[] {
  const [dim, ...rest] = dims;
  if (!dim) return [];
  return groupByDim(items, dim, bucketsFor, desc.includes(dim), pinLastKeys).map((g) => ({
    dim,
    key: g.key,
    label: g.label,
    items: g.items,
    children: groupNestedGeneric(g.items, rest, desc, bucketsFor, pinLastKeys),
  }));
}

export function flattenBoardGroups<D extends string, T>(
  groups: NestedBoardGroup<D, T>[],
  path: string[] = [],
): { key: string; path: string[]; items: T[] }[] {
  return groups.flatMap((g) => {
    const here = [...path, g.label];
    return g.children.length
      ? flattenBoardGroups(g.children, here)
      : [{ key: here.join(' / '), path: here, items: g.items }];
  });
}

// ============================================================================
// 业务 SOP（Playbooks）
// ============================================================================

export const SOP_GROUP_DIMS = ['status', 'usage', 'tuning'] as const;
export type SopGroupDim = (typeof SOP_GROUP_DIMS)[number];
export const SOP_GROUP_LABEL: Record<SopGroupDim, string> = {
  status: '状态',
  usage: '使用情况',
  tuning: '待调优',
};

export const SOP_SORT_KEYS = ['smart', 'updated', 'runs', 'steps', 'version', 'title'] as const;
export type SopSortKey = (typeof SOP_SORT_KEYS)[number];
export const SOP_SORT_LABEL: Record<SopSortKey, string> = {
  smart: '智能默认',
  updated: '最近更新',
  runs: '跑完次数',
  steps: '步骤数',
  version: '版本号',
  title: '名称',
};

export type SopStatusFilter = 'all' | 'fixed' | 'trial';
export type SopUsageFilter = 'all' | 'active' | 'ran' | 'unused';

export interface SopFilter {
  q?: string | undefined;
  status?: SopStatusFilter | undefined;
  usage?: SopUsageFilter | undefined;
  skill?: string | undefined;
  onlyTunable?: boolean | undefined;
  onlyFixable?: boolean | undefined;
}

export const sopFilterSchema = z.object({
  q: z.string().max(120).optional(),
  status: z.enum(['all', 'fixed', 'trial']).optional(),
  usage: z.enum(['all', 'active', 'ran', 'unused']).optional(),
  skill: z.string().max(160).optional(),
  onlyTunable: z.boolean().optional(),
  onlyFixable: z.boolean().optional(),
}).catch({});

export const singleSopViewRuleSchema = z.object({
  by: z.array(z.enum(SOP_GROUP_DIMS)).max(SOP_GROUP_DIMS.length).default([]),
  desc: z.array(z.enum(SOP_GROUP_DIMS)).max(SOP_GROUP_DIMS.length).default([]),
  sortKey: z.enum(SOP_SORT_KEYS).default('smart'),
  sortDesc: z.boolean().default(false),
  filter: sopFilterSchema.default({}),
});
export type SingleSopViewRule = z.infer<typeof singleSopViewRuleSchema>;
export const DEFAULT_SOP_VIEW_RULE: SingleSopViewRule = {
  by: [],
  desc: [],
  sortKey: 'smart',
  sortDesc: false,
  filter: {},
};
export const sopViewPrefSchema = createByViewPrefSchema(singleSopViewRuleSchema);
export type SopViewPref = z.infer<typeof sopViewPrefSchema>;

export function countSopFilters(f: SopFilter): number {
  let n = 0;
  if (f.q?.trim()) n += 1;
  if (f.status && f.status !== 'all') n += 1;
  if (f.usage && f.usage !== 'all') n += 1;
  if (f.skill) n += 1;
  if (f.onlyTunable) n += 1;
  if (f.onlyFixable) n += 1;
  return n;
}

export const sopBoardViewPref = createBoardViewPref<SopFilter, BoardMode, SingleSopViewRule, SopViewPref>('playbooks', {
  defaultMode: 'gallery',
  defaultRule: DEFAULT_SOP_VIEW_RULE,
  countFilters: countSopFilters,
});
export const getSopViewRule = sopBoardViewPref.getRule;
export const setSopViewRule = sopBoardViewPref.setRule;

export interface SopRowMeta {
  id: string;
  title: string;
  purpose: string;
  status: 'trial' | 'fixed';
  currentVersion: number;
  updatedAt: string;
  stepCount: number;
  runs: number;
  activeTasks: number;
  totalTasks: number;
  pendingTuning: number;
  skillKeys: string[];
  skillNames: string[];
}

export function filterSops<T extends SopRowMeta>(items: T[], f: SopFilter): T[] {
  const q = f.q?.trim().toLowerCase() ?? '';
  return items.filter((item) => {
    if (f.status && f.status !== 'all' && item.status !== f.status) return false;
    if (f.usage && f.usage !== 'all') {
      if (f.usage === 'active' && item.activeTasks === 0) return false;
      if (f.usage === 'ran' && item.runs === 0) return false;
      if (f.usage === 'unused' && item.totalTasks > 0) return false;
    }
    if (f.skill) {
      if (f.skill === NO_SKILL_FILTER) {
        if (item.skillKeys.length > 0) return false;
      } else if (!item.skillKeys.includes(f.skill) && !item.skillNames.includes(f.skill)) {
        return false;
      }
    }
    if (f.onlyTunable && item.pendingTuning === 0) return false;
    if (f.onlyFixable && (item.status === 'fixed' || item.runs === 0)) return false;
    if (q) {
      const hay = `${item.title} ${item.purpose} ${item.skillNames.join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function sortSops<T extends SopRowMeta>(items: T[], sortKey: SopSortKey = 'smart', desc = false): T[] {
  const dir = desc ? -1 : 1;
  return [...items].sort((a, b) => {
    switch (sortKey) {
      case 'updated':
        return dir * b.updatedAt.localeCompare(a.updatedAt);
      case 'runs':
        return dir * (b.runs - a.runs) || b.updatedAt.localeCompare(a.updatedAt);
      case 'steps':
        return dir * (b.stepCount - a.stepCount) || b.updatedAt.localeCompare(a.updatedAt);
      case 'version':
        return dir * (b.currentVersion - a.currentVersion) || b.updatedAt.localeCompare(a.updatedAt);
      case 'title':
        return dir * a.title.localeCompare(b.title, 'zh');
      case 'smart':
      default: {
        // 先待调优、再已固化/有试跑、再最近更新
        const score = (x: SopRowMeta) =>
          (x.pendingTuning > 0 ? 4 : 0) + (x.activeTasks > 0 ? 2 : 0) + (x.status === 'fixed' ? 1 : 0);
        const s = score(b) - score(a);
        if (s) return dir * s;
        return dir * b.updatedAt.localeCompare(a.updatedAt);
      }
    }
  });
}

function sopBuckets(dim: SopGroupDim, list: SopRowMeta[]): { key: string; label: string; items: SopRowMeta[] }[] {
  if (dim === 'status') {
    return [
      { key: 'fixed', label: '已固化', items: list.filter((x) => x.status === 'fixed') },
      { key: 'trial', label: '试跑中', items: list.filter((x) => x.status !== 'fixed') },
    ];
  }
  if (dim === 'usage') {
    return [
      { key: 'active', label: '有任务正在用', items: list.filter((x) => x.activeTasks > 0) },
      { key: 'ran', label: '完整跑完过', items: list.filter((x) => x.activeTasks === 0 && x.runs > 0) },
      { key: 'unused', label: '暂未使用', items: list.filter((x) => x.activeTasks === 0 && x.runs === 0) },
    ];
  }
  return [
    { key: 'tunable', label: '有待确认调优', items: list.filter((x) => x.pendingTuning > 0) },
    { key: 'clean', label: '无待确认调优', items: list.filter((x) => x.pendingTuning === 0) },
  ];
}

export function groupSopsNested<T extends SopRowMeta>(
  items: T[],
  dims: readonly SopGroupDim[],
  desc: readonly SopGroupDim[] = [],
): NestedBoardGroup<SopGroupDim, T>[] {
  return groupNestedGeneric(
    items,
    dims,
    desc,
    (dim, list) => sopBuckets(dim, list) as { key: string; label: string; items: T[] }[],
    ['unused', 'clean'],
  );
}

// ============================================================================
// Skill 板块
// ============================================================================

export const SKILL_GROUP_DIMS = ['usage', 'sop', 'tuning'] as const;
export type SkillGroupDim = (typeof SKILL_GROUP_DIMS)[number];
export const SKILL_GROUP_LABEL: Record<SkillGroupDim, string> = {
  usage: '引用情况',
  sop: '关联 SOP',
  tuning: '待调优',
};

export const SKILL_SORT_KEYS = ['smart', 'updated', 'usage', 'chars', 'name'] as const;
export type SkillSortKey = (typeof SKILL_SORT_KEYS)[number];
export const SKILL_SORT_LABEL: Record<SkillSortKey, string> = {
  smart: '智能默认',
  updated: '最近更新',
  usage: '被引用数',
  chars: '篇幅字数',
  name: '名称',
};

export type SkillSizeFilter = 'all' | 'short' | 'medium' | 'long';

export interface SkillFilter {
  q?: string | undefined;
  usage?: 'all' | 'used' | 'unused' | undefined;
  sop?: string | undefined;
  size?: SkillSizeFilter | undefined;
  onlyTunable?: boolean | undefined;
}

export const skillFilterSchema = z.object({
  q: z.string().max(120).optional(),
  usage: z.enum(['all', 'used', 'unused']).optional(),
  sop: z.string().max(160).optional(),
  size: z.enum(['all', 'short', 'medium', 'long']).optional(),
  onlyTunable: z.boolean().optional(),
}).catch({});

export const singleSkillViewRuleSchema = z.object({
  by: z.array(z.enum(SKILL_GROUP_DIMS)).max(SKILL_GROUP_DIMS.length).default([]),
  desc: z.array(z.enum(SKILL_GROUP_DIMS)).max(SKILL_GROUP_DIMS.length).default([]),
  sortKey: z.enum(SKILL_SORT_KEYS).default('smart'),
  sortDesc: z.boolean().default(false),
  filter: skillFilterSchema.default({}),
});
export type SingleSkillViewRule = z.infer<typeof singleSkillViewRuleSchema>;
export const DEFAULT_SKILL_VIEW_RULE: SingleSkillViewRule = {
  by: [],
  desc: [],
  sortKey: 'smart',
  sortDesc: false,
  filter: {},
};
export const skillViewPrefSchema = createByViewPrefSchema(singleSkillViewRuleSchema);
export type SkillViewPref = z.infer<typeof skillViewPrefSchema>;

export function countSkillFilters(f: SkillFilter): number {
  let n = 0;
  if (f.q?.trim()) n += 1;
  if (f.usage && f.usage !== 'all') n += 1;
  if (f.sop) n += 1;
  if (f.size && f.size !== 'all') n += 1;
  if (f.onlyTunable) n += 1;
  return n;
}

export const skillBoardViewPref = createBoardViewPref<SkillFilter, BoardMode, SingleSkillViewRule, SkillViewPref>('skills', {
  defaultMode: 'gallery',
  defaultRule: DEFAULT_SKILL_VIEW_RULE,
  countFilters: countSkillFilters,
});
export const getSkillViewRule = skillBoardViewPref.getRule;
export const setSkillViewRule = skillBoardViewPref.setRule;

export interface SkillRowMeta {
  id: string;
  name: string;
  description: string;
  chars: number;
  updatedAt: string;
  usedBySteps: string[];
  usedBySops: string[];
  pendingTuning: number;
}

export function filterSkills<T extends SkillRowMeta>(items: T[], f: SkillFilter): T[] {
  const q = f.q?.trim().toLowerCase() ?? '';
  return items.filter((item) => {
    if (f.usage === 'used' && item.usedBySteps.length === 0) return false;
    if (f.usage === 'unused' && item.usedBySteps.length > 0) return false;
    if (f.sop) {
      if (f.sop === NO_SKILL_FILTER) {
        if (item.usedBySops.length > 0) return false;
      } else if (!item.usedBySops.includes(f.sop)) {
        return false;
      }
    }
    if (f.size && f.size !== 'all') {
      if (f.size === 'short' && item.chars >= 1500) return false;
      if (f.size === 'medium' && (item.chars < 1500 || item.chars > 8000)) return false;
      if (f.size === 'long' && item.chars <= 8000) return false;
    }
    if (f.onlyTunable && item.pendingTuning === 0) return false;
    if (q) {
      const hay = `${item.name} ${item.description} ${item.usedBySteps.join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function sortSkills<T extends SkillRowMeta>(items: T[], sortKey: SkillSortKey = 'smart', desc = false): T[] {
  const dir = desc ? -1 : 1;
  return [...items].sort((a, b) => {
    switch (sortKey) {
      case 'updated':
        return dir * b.updatedAt.localeCompare(a.updatedAt);
      case 'usage':
        return dir * (b.usedBySteps.length - a.usedBySteps.length) || b.updatedAt.localeCompare(a.updatedAt);
      case 'chars':
        return dir * (b.chars - a.chars) || b.updatedAt.localeCompare(a.updatedAt);
      case 'name':
        return dir * a.name.localeCompare(b.name, 'zh');
      case 'smart':
      default: {
        const score = (x: SkillRowMeta) =>
          (x.pendingTuning > 0 ? 4 : 0) + (x.usedBySteps.length > 0 ? 2 : 0);
        const s = score(b) - score(a);
        if (s) return dir * s;
        if (b.usedBySteps.length !== a.usedBySteps.length) {
          return dir * (b.usedBySteps.length - a.usedBySteps.length);
        }
        return dir * b.updatedAt.localeCompare(a.updatedAt);
      }
    }
  });
}

function skillBuckets(dim: SkillGroupDim, list: SkillRowMeta[]): { key: string; label: string; items: SkillRowMeta[] }[] {
  if (dim === 'usage') {
    return [
      { key: 'used', label: '已被 SOP 引用', items: list.filter((x) => x.usedBySteps.length > 0) },
      { key: 'unused', label: '暂未被引用', items: list.filter((x) => x.usedBySteps.length === 0) },
    ];
  }
  if (dim === 'tuning') {
    return [
      { key: 'tunable', label: '有待确认调优', items: list.filter((x) => x.pendingTuning > 0) },
      { key: 'clean', label: '无待确认调优', items: list.filter((x) => x.pendingTuning === 0) },
    ];
  }
  // 按关联 SOP 分组（一个 Skill 若被多套 SOP 引用，挂在第一套主 SOP 下，确保每个分组视图总数严格守恒）
  const groups = new Map<string, SkillRowMeta[]>();
  for (const item of list) {
    const k = item.usedBySops[0] ?? '';
    groups.set(k, [...(groups.get(k) ?? []), item]);
  }
  return [...groups.entries()]
    .filter(([k]) => k)
    .sort(([a], [b]) => a.localeCompare(b, 'zh'))
    .map(([k, items]) => ({ key: k, label: k, items }))
    .concat(groups.has('') ? [{ key: NO_SKILL_FILTER, label: '未关联 SOP', items: groups.get('') ?? [] }] : []);
}

export function groupSkillsNested<T extends SkillRowMeta>(
  items: T[],
  dims: readonly SkillGroupDim[],
  desc: readonly SkillGroupDim[] = [],
): NestedBoardGroup<SkillGroupDim, T>[] {
  return groupNestedGeneric(
    items,
    dims,
    desc,
    (dim, list) => skillBuckets(dim, list) as { key: string; label: string; items: T[] }[],
    ['unused', 'clean', NO_SKILL_FILTER],
  );
}
