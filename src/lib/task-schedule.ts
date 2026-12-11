// 任务基础类型、状态映射、日期排期分桶与甘特图时间轴纯规则。
import { z } from 'zod';

export const PRIORITIES = ['high', 'medium', 'low'] as const;
export const HORIZONS = ['short', 'long'] as const;
export const VIEWS = ['project', 'status', 'priority', 'horizon', 'date'] as const;
export const MAX_TASK_DEPTH = 6;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const DATETIME_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/;
export const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
export const MAX_ATOMIC_SCHEDULE_HOURS = 3;
export const DEFAULT_ATOMIC_SCHEDULE_HOURS = 2;
export const ACTIVE_DAY_START_HOUR = 9;
export const ACTIVE_DAY_END_HOUR = 23;
export const MAX_DAILY_FOCUS_HOURS = 7;
export const HARD_ANCHOR_BUFFER_HOURS = 1;
export const LATE_NIGHT_HEAVY_START_HOUR = 21;
export const HARD_ANCHOR_RE = /(直播|开播|沙龙|发售|发布会|讲座|课程|公开课|路演|宣讲)/;
export const HEAVY_COGNITIVE_RE = /(架构|方案|定稿|备课|逐字稿|脚本|策划|创作|深度|复盘|设计)/;
export const DAY_PERIODS = ['morning', 'afternoon', 'evening'] as const;
export type DayPeriod = (typeof DAY_PERIODS)[number];
export const DAY_PERIOD_META: Record<DayPeriod, { label: string; range: string; startHour: number; endHour: number }> = {
  morning: { label: '上午', range: '09:00–12:00', startHour: 9, endHour: 12 },
  afternoon: { label: '下午', range: '14:00–18:00', startHour: 14, endHour: 18 },
  evening: { label: '晚间', range: '19:00–23:00', startHour: 19, endHour: 23 },
};
export const TASK_SCHEDULE_RULES_PROMPT =
  '排期小时颗粒度规范：单张原子执行卡必须成对设定精确小时起止（YYYY-MM-DDTHH:00），常规拆成 1–2 小时，硬上限不超过 3 小时；严禁给单张执行卡笼统排 09:00–23:00 或 09:00–18:00 整天大块，超过 3 小时的事必须按上午（09–12）/ 下午（14–18）/ 晚间（19–23）拆成多张独立小时卡或挂为 L1 母任务下的 L2 小时子任务（L1 母任务允许跨时段汇总下级），且同日并行执行卡错峰不撞车。' +
  '同时遵循 5 条排期合理性规则：①单日原子专注工时上限 7 小时，超载顺延低优先级任务到次日；②直播/沙龙/发售等硬锚点前至少留足 1 小时缓冲，筹备/备课/PPT/逐字稿/海报不得贴边或重叠；③同父任务下前后置步骤按顺序排期不倒挂；④逾期或顺延任务不扎堆堆在今日上午 09:00–12:00，按今/明/后三天剩余容量分摊；⑤架构/方案/定稿/备课/逐字稿/复盘等高脑力任务避免排在 21:00 后，优先上午/下午黄金专注时段。';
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

export type Stage = 'confirm' | 'decide' | 'running' | 'paused' | 'done';
export const STAGES: Stage[] = ['confirm', 'decide', 'running', 'paused', 'done'];
export const STAGE_LABEL: Record<Stage, string> = { confirm: '等我确认理解', decide: '等我决定', running: '进行中', paused: '已暂停', done: '已完成' };
export function stageOf(s: { status: string; paused?: boolean; error?: unknown }): Stage {
  if (s.status === 'done') return 'done';
  if (s.status === 'confirming' || s.status === 'draft') return 'confirm';
  if (s.status === 'waiting') return 'decide';
  return s.paused || s.error ? 'paused' : 'running';
}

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

export interface TreeTask extends Layout { stage: Stage; updatedAt: string; title?: string; sop?: string; done?: number; total?: number }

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

export function defaultWorkflowStatus(
  stage: Stage,
  schedule?: Pick<Layout, 'startAt' | 'dueDate'> | null,
  today = todayIso(),
): WorkflowStatus {
  if (stage === 'done') return 'done';
  if (stage === 'decide') return 'review';
  if (stage === 'running') return 'in_progress';
  if (stage === 'confirm') {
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
  opts?: { startHour?: number | undefined; endHour?: number | undefined },
): GanttWindow {
  const anchor = datePartOf(anchorDate) || today;
  if (scale === 'hour') {
    const rawStart = opts?.startHour ?? 0;
    const rawEnd = opts?.endHour ?? 23;
    const startHour = Math.max(0, Math.min(23, Math.floor(rawStart)));
    const endHour = Math.max(startHour, Math.min(23, Math.floor(rawEnd)));
    const dayZeroMs = parseLocalDateTimeMs(`${anchor}T00:00`, 0)!;
    const startMs = dayZeroMs + startHour * 3_600_000;
    const cols: GanttCol[] = [];
    for (let h = startHour; h <= endHour; h += 1) {
      const hh = String(h).padStart(2, '0');
      const sub = h === 9 ? '上午' : h === 14 ? '下午' : h === 19 ? '晚间' : '';
      cols.push({
        key: `${anchor}-${hh}`,
        label: `${hh}:00`,
        sub,
        isToday: anchor === today,
        startMs: dayZeroMs + h * 3_600_000,
        endMs: dayZeroMs + (h + 1) * 3_600_000,
      });
    }
    return {
      scale,
      anchorDate: anchor,
      startDate: anchor,
      endDate: anchor,
      startMs,
      endMs: dayZeroMs + (endHour + 1) * 3_600_000,
      cols,
    };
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

export function deferScheduleToTomorrow(
  task: Pick<Layout, 'startAt' | 'dueDate'>,
  today = todayIso(),
): { startAt: string | null; dueDate: string | null } {
  const tomorrow = addDaysIso(today, 1);
  const sh = hourPartOf(task.startAt) || '09';
  const defaultDueHour = String(Math.min(23, Number(sh) + DEFAULT_ATOMIC_SCHEDULE_HOURS)).padStart(2, '0');
  const dh = hourPartOf(task.dueDate) || defaultDueHour;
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

// ── 小时颗粒度排期校验、时段归类与同日撞车检测（纯规则） ────────────────────────

export type ScheduleGranularityIssueCode = 'missing_hour' | 'too_broad' | 'invalid_range';

export interface ScheduleGranularityCheck {
  ok: boolean;
  issue: ScheduleGranularityIssueCode | null;
  durationHours: number | null;
  reasonText: string;
}

export interface ScheduleAuditCandidate {
  id: string;
  title: string;
  status?: string | undefined;
  workflowStatus?: string | null | undefined;
  parentId?: string | null | undefined;
  startAt?: string | null | undefined;
  dueDate?: string | null | undefined;
  isSample?: boolean | undefined;
  priority?: string | undefined;
  createdAt?: string | null | undefined;
  updatedAt?: string | null | undefined;
}

export interface ScheduleRationalityIssue {
  kind: 'daily_overload' | 'anchor_no_buffer' | 'dependency_inverted' | 'stale_pileup' | 'late_heavy_work';
  severity: 'warn' | 'info';
  dateKey: string;
  taskIds: string[];
  titles: string[];
  detail: string;
  suggestion: string;
}

export interface TaskScheduleIssue {
  id: string;
  title: string;
  startAt: string | null;
  dueDate: string | null;
  issue: ScheduleGranularityIssueCode;
  durationHours: number | null;
  reasonText: string;
}

export interface TaskScheduleOverlap {
  key: string;
  dateKey: string;
  overlapWindow: string;
  a: { id: string; title: string; startAt: string; dueDate: string };
  b: { id: string; title: string; startAt: string; dueDate: string };
}

export interface HourlyPreset {
  id: string;
  label: string;
  startAt: string;
  dueDate: string;
}

export function buildHourlyPresets(today = todayIso(), now = new Date()): HourlyPreset[] {
  const tomorrow = addDaysIso(today, 1);
  return [
    { id: 'now-1h', label: '现在起 1h', startAt: nextHourIso(now, 0), dueDate: nextHourIso(now, 1) },
    { id: 'now-2h', label: '现在起 2h', startAt: nextHourIso(now, 0), dueDate: nextHourIso(now, 2) },
    { id: 'today-am', label: '今日上午 09–11', startAt: `${today}T09:00`, dueDate: `${today}T11:00` },
    { id: 'today-pm', label: '今日下午 14–16', startAt: `${today}T14:00`, dueDate: `${today}T16:00` },
    { id: 'today-eve', label: '今晚 20–22', startAt: `${today}T20:00`, dueDate: `${today}T22:00` },
    { id: 'tmrw-am', label: '明日上午 09–11', startAt: `${tomorrow}T09:00`, dueDate: `${tomorrow}T11:00` },
    { id: 'tmrw-pm', label: '明日下午 14–16', startAt: `${tomorrow}T14:00`, dueDate: `${tomorrow}T16:00` },
    { id: 'tmrw-eve', label: '明晚 20–22', startAt: `${tomorrow}T20:00`, dueDate: `${tomorrow}T22:00` },
  ];
}

export function scheduleDurationHours(startAt?: string | null, dueDate?: string | null): number | null {
  if (!startAt || !dueDate) return null;
  if (!hourPartOf(startAt) || !hourPartOf(dueDate)) return null;
  const sMs = parseLocalDateTimeMs(startAt, 0);
  const eMs = parseLocalDateTimeMs(dueDate, 0);
  if (sMs === null || eMs === null) return null;
  return Math.round(((eMs - sMs) / 3_600_000) * 10) / 10;
}

export function dayPeriodOf(dt?: string | null): DayPeriod | null {
  const hp = hourPartOf(dt);
  if (!hp) return null;
  const h = Number(hp);
  if (h < 13) return 'morning';
  if (h < 19) return 'afternoon';
  return 'evening';
}

export function assessTaskScheduleGranularity(
  task: {
    startAt?: string | null | undefined;
    dueDate?: string | null | undefined;
    workflowStatus?: string | null | undefined;
    status?: string | undefined;
    isSample?: boolean | undefined;
  },
  opts?: { hasChildren?: boolean | undefined; maxAtomicHours?: number | undefined },
): ScheduleGranularityCheck {
  const maxHours = opts?.maxAtomicHours ?? MAX_ATOMIC_SCHEDULE_HOURS;
  if (task.isSample) return { ok: true, issue: null, durationHours: null, reasonText: '' };
  if (task.status === 'done' || task.workflowStatus === 'done' || task.workflowStatus === 'canceled') {
    return { ok: true, issue: null, durationHours: null, reasonText: '' };
  }
  const hasStart = Boolean(datePartOf(task.startAt));
  const hasDue = Boolean(datePartOf(task.dueDate));
  if (!hasStart && !hasDue) return { ok: true, issue: null, durationHours: null, reasonText: '' };

  const dur = scheduleDurationHours(task.startAt, task.dueDate);
  // L1 母任务（名下挂有子任务）允许按日或跨时段汇总下级，不按原子 3h 红线扣分
  if (opts?.hasChildren) {
    if (dur !== null && dur <= 0) {
      return { ok: false, issue: 'invalid_range', durationHours: dur, reasonText: '截止时间早于或等于开始时间' };
    }
    return { ok: true, issue: null, durationHours: dur, reasonText: '' };
  }

  if (!hasStart || !hasDue || !hourPartOf(task.startAt) || !hourPartOf(task.dueDate)) {
    return {
      ok: false,
      issue: 'missing_hour',
      durationHours: null,
      reasonText: '只填了日期或缺少成对小时起止，请细化到具体 HH:00–HH:00',
    };
  }
  if (dur === null || dur <= 0) {
    return {
      ok: false,
      issue: 'invalid_range',
      durationHours: dur,
      reasonText: '截止小时必须晚于开始小时',
    };
  }
  if (dur > maxHours) {
    return {
      ok: false,
      issue: 'too_broad',
      durationHours: dur,
      reasonText: `单卡跨度 ${dur} 小时（超过 ${maxHours} 小时上限），请按时段拆成 1–2 小时执行卡或子任务`,
    };
  }
  return { ok: true, issue: null, durationHours: dur, reasonText: '' };
}

function activeParentIdSet(tasks: readonly ScheduleAuditCandidate[]): Set<string> {
  const parents = new Set<string>();
  const existing = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    if (t.isSample) continue;
    if (t.status === 'done' || t.workflowStatus === 'done' || t.workflowStatus === 'canceled') continue;
    if (t.parentId && existing.has(t.parentId)) parents.add(t.parentId);
  }
  return parents;
}

export function detectCoarseSchedules(
  tasks: readonly ScheduleAuditCandidate[],
  opts?: { maxAtomicHours?: number | undefined },
): TaskScheduleIssue[] {
  const parents = activeParentIdSet(tasks);
  const out: TaskScheduleIssue[] = [];
  for (const t of tasks) {
    const check = assessTaskScheduleGranularity(t, {
      hasChildren: parents.has(t.id),
      maxAtomicHours: opts?.maxAtomicHours,
    });
    if (!check.ok && check.issue) {
      out.push({
        id: t.id,
        title: t.title,
        startAt: t.startAt ?? null,
        dueDate: t.dueDate ?? null,
        issue: check.issue,
        durationHours: check.durationHours,
        reasonText: check.reasonText,
      });
    }
  }
  return out;
}

function fmtHourMinFromMs(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function detectScheduleOverlaps(
  tasks: readonly ScheduleAuditCandidate[],
  opts?: { maxAtomicHours?: number | undefined },
): TaskScheduleOverlap[] {
  const maxHours = opts?.maxAtomicHours ?? MAX_ATOMIC_SCHEDULE_HOURS;
  const parents = activeParentIdSet(tasks);
  type Slot = { id: string; title: string; dateKey: string; startAt: string; dueDate: string; sMs: number; eMs: number };
  const byDay = new Map<string, Slot[]>();

  for (const t of tasks) {
    if (t.isSample || parents.has(t.id)) continue;
    if (t.status === 'done' || t.workflowStatus === 'done' || t.workflowStatus === 'canceled') continue;
    const dur = scheduleDurationHours(t.startAt, t.dueDate);
    if (dur === null || dur <= 0 || dur > maxHours) continue;
    const sd = datePartOf(t.startAt);
    const dd = datePartOf(t.dueDate);
    if (!sd || sd !== dd) continue;
    const sMs = parseLocalDateTimeMs(t.startAt, 0);
    const eMs = parseLocalDateTimeMs(t.dueDate, 0);
    if (sMs === null || eMs === null || eMs <= sMs) continue;
    const list = byDay.get(sd) ?? [];
    list.push({ id: t.id, title: t.title, dateKey: sd, startAt: t.startAt!, dueDate: t.dueDate!, sMs, eMs });
    byDay.set(sd, list);
  }

  const overlaps: TaskScheduleOverlap[] = [];
  for (const [dateKey, list] of byDay.entries()) {
    list.sort((a, b) => a.sMs - b.sMs || a.id.localeCompare(b.id));
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      for (let j = i + 1; j < list.length; j += 1) {
        const b = list[j]!;
        if (b.sMs >= a.eMs) break;
        const ovStart = Math.max(a.sMs, b.sMs);
        const ovEnd = Math.min(a.eMs, b.eMs);
        overlaps.push({
          key: `${dateKey}:${a.id}:${b.id}`,
          dateKey,
          overlapWindow: `${fmtHourMinFromMs(ovStart)}–${fmtHourMinFromMs(ovEnd)}`,
          a: { id: a.id, title: a.title, startAt: a.startAt, dueDate: a.dueDate },
          b: { id: b.id, title: b.title, startAt: b.startAt, dueDate: b.dueDate },
        });
      }
    }
  }
  return overlaps;
}

const ANCHOR_PREP_RE = /(备课|PPT|逐字稿|海报)/i;
const ANCHOR_EVENT_TAIL_RE = /(直播|开播|沙龙|发售|发布会|讲座|课程|公开课|路演|宣讲)[\s\d（）()第场期\-·]*$/;

function isHardAnchorTitle(title: string): boolean {
  if (!HARD_ANCHOR_RE.test(title)) return false;
  if (ANCHOR_EVENT_TAIL_RE.test(title)) return true;
  return !ANCHOR_PREP_RE.test(title) && !HEAVY_COGNITIVE_RE.test(title);
}

function stepOrderOf(title: string): { stepNum: number | null; phase: number | null } {
  const body = title.trim().replace(/^(?:\d{4}[-/.])?\d{1,2}[-/.]\d{1,2}\s*[｜|·\-:\s]*/, '');
  const m = /^(?:第\s*([1-9]\d?)\s*[步阶段环节]|[Ss]tep\s*([1-9]\d?)\b|([1-9]\d?)\s*[.、)\）])/.exec(body);
  const stepNum = m ? Number(m[1] || m[2] || m[3]) : null;
  let phase: number | null = null;
  if (/(复盘|总结|归档|结案)/.test(body)) phase = 5;
  else if (/(准备|筹备|采集|收集|调研|搜集|选品|选题|大纲)/.test(body)) phase = 1;
  else if (/(定稿|终稿|审校|审核|验收|彩排)/.test(body)) phase = 3;
  else if (/(出稿|初稿|成稿|撰写|起草|制作|剪辑|排版|备课|脚本)/.test(body)) phase = 2;
  else if (/(发布|推送|上线|群发|开播|直播|投放)/.test(body)) phase = 4;
  return { stepNum, phase };
}

function isTitleDateBeforeToday(title: string, today: string): boolean {
  const m = /^(\d{2})-(\d{2})(?:\s*[｜|·\-:\s]|$)/.exec(title.trim());
  if (!m) return false;
  const titleMd = `${m[1]}-${m[2]}`;
  const todayMd = today.slice(5, 10);
  if (todayMd.startsWith('01-') && titleMd.startsWith('12-')) return true;
  if (todayMd.startsWith('12-') && titleMd.startsWith('01-')) return false;
  return titleMd < todayMd;
}

export function detectScheduleRationalityIssues(
  tasks: readonly ScheduleAuditCandidate[],
  nowMs?: number,
  opts?: { maxDailyHours?: number | undefined },
): ScheduleRationalityIssue[] {
  const maxDailyHours = opts?.maxDailyHours ?? MAX_DAILY_FOCUS_HOURS;
  const now = new Date(nowMs ?? Date.now());
  const today = todayIso(now);
  const nowIso = nowHourIso(now);
  const parents = activeParentIdSet(tasks);
  const active = tasks.filter(
    (t) => !t.isSample && t.status !== 'done' && t.workflowStatus !== 'done' && t.workflowStatus !== 'canceled',
  );
  const atomic = active.filter((t) => !parents.has(t.id));

  type AtomicSlot = {
    task: ScheduleAuditCandidate;
    dateKey: string;
    startHour: number;
    dur: number;
    sMs: number;
    eMs: number;
  };
  const byDay = new Map<string, AtomicSlot[]>();
  const dayHours = new Map<string, number>();

  for (const t of atomic) {
    const sd = datePartOf(t.startAt);
    const dd = datePartOf(t.dueDate);
    const sh = hourPartOf(t.startAt);
    const dur = scheduleDurationHours(t.startAt, t.dueDate);
    if (!sd || sd !== dd || !sh || dur === null || dur <= 0) continue;
    const sMs = parseLocalDateTimeMs(t.startAt, 0);
    const eMs = parseLocalDateTimeMs(t.dueDate, 0);
    if (sMs === null || eMs === null || eMs <= sMs) continue;
    const list = byDay.get(sd) ?? [];
    list.push({ task: t, dateKey: sd, startHour: Number(sh), dur, sMs, eMs });
    byDay.set(sd, list);
  }

  const issues: ScheduleRationalityIssue[] = [];
  const sortedDays = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b));

  // 1. 单日专注工时超载（daily_overload）
  for (const [dateKey, list] of sortedDays) {
    list.sort((a, b) => a.sMs - b.sMs || a.task.id.localeCompare(b.task.id));
    const totalHours = Math.round(list.reduce((sum, x) => sum + x.dur, 0) * 10) / 10;
    dayHours.set(dateKey, totalHours);
    if (totalHours > maxDailyHours) {
      const nextDay = addDaysIso(dateKey, 1);
      issues.push({
        kind: 'daily_overload',
        severity: 'warn',
        dateKey,
        taskIds: list.map((x) => x.task.id),
        titles: list.map((x) => x.task.title),
        detail: `${dateKey} 累计排期 ${totalHours} 小时（共 ${list.length} 项，超出每日 ${maxDailyHours} 小时专注上限）`,
        suggestion: `建议将低优先级任务顺延至 ${nextDay} 或后续空闲日，把当日专注工时控制在 ${maxDailyHours} 小时以内`,
      });
    }
  }

  // 2. 硬锚点前缺少缓冲（anchor_no_buffer）
  const bufferMs = HARD_ANCHOR_BUFFER_HOURS * 3_600_000;
  for (const [dateKey, list] of sortedDays) {
    const anchors = list.filter((x) => isHardAnchorTitle(x.task.title));
    for (const anchor of anchors) {
      const safeDeadlineMs = anchor.sMs - bufferMs;
      const offenders = list.filter((other) => {
        if (other.task.id === anchor.task.id) return false;
        if (isHardAnchorTitle(other.task.title)) return false;
        const sameParent = Boolean(anchor.task.parentId && other.task.parentId === anchor.task.parentId);
        const isPrep = ANCHOR_PREP_RE.test(other.task.title);
        if (!sameParent && !isPrep) return false;
        if (other.sMs < anchor.eMs) return other.eMs > safeDeadlineMs;
        return isPrep;
      });
      if (offenders.length > 0) {
        issues.push({
          kind: 'anchor_no_buffer',
          severity: 'warn',
          dateKey,
          taskIds: [anchor.task.id, ...offenders.map((o) => o.task.id)],
          titles: [anchor.task.title, ...offenders.map((o) => o.task.title)],
          detail: `硬锚点「${anchor.task.title}」（${fmtHourMinFromMs(anchor.sMs)} 开始）前缺少 ${HARD_ANCHOR_BUFFER_HOURS} 小时缓冲，关联/筹备任务「${offenders.map((o) => o.task.title).join('」「')}」截止过晚或重叠`,
          suggestion: `建议将筹备任务提前至 ${fmtHourMinFromMs(safeDeadlineMs)} 前完成，为硬锚点留足至少 ${HARD_ANCHOR_BUFFER_HOURS} 小时缓冲与调试时间`,
        });
      }
    }
  }

  // 3. 同父任务前后置倒挂（dependency_inverted）
  const byParent = new Map<string, ScheduleAuditCandidate[]>();
  for (const t of active) {
    if (!t.parentId) continue;
    const list = byParent.get(t.parentId) ?? [];
    list.push(t);
    byParent.set(t.parentId, list);
  }
  for (const siblings of byParent.values()) {
    if (siblings.length < 2) continue;
    const ordered = siblings.map((t) => ({
      task: t,
      ord: stepOrderOf(t.title),
      startMs: t.startAt ? parseLocalDateTimeMs(t.startAt, 9) : null,
      endMs: t.dueDate ? parseLocalDateTimeMs(t.dueDate, 18) : null,
    }));
    const seenPairs = new Set<string>();
    for (let i = 0; i < ordered.length; i += 1) {
      const a = ordered[i]!;
      for (let j = 0; j < ordered.length; j += 1) {
        if (i === j) continue;
        const b = ordered[j]!;
        const upstream =
          a.ord.stepNum !== null && b.ord.stepNum !== null
            ? a.ord.stepNum < b.ord.stepNum
            : a.ord.phase !== null && b.ord.phase !== null
              ? a.ord.phase < b.ord.phase
              : false;
        if (!upstream) continue;
        if (a.endMs === null || b.startMs === null) continue;
        if (b.startMs < a.endMs) {
          const pairKey = `${a.task.id}:${b.task.id}`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          const dateKey = datePartOf(b.task.startAt) || datePartOf(a.task.dueDate) || today;
          issues.push({
            kind: 'dependency_inverted',
            severity: 'warn',
            dateKey,
            taskIds: [a.task.id, b.task.id],
            titles: [a.task.title, b.task.title],
            detail: `同父任务前后置倒挂：下游「${b.task.title}」（${b.task.startAt} 开始）早于上游「${a.task.title}」（${a.task.dueDate} 截止）`,
            suggestion: `建议将「${b.task.title}」的开始时间调整至「${a.task.title}」截止（${a.task.dueDate}）之后，或提前完成上游任务`,
          });
        }
      }
    }
  }

  // 4. 逾期/顺延任务扎堆（stale_pileup）
  const todayMorningStartMs = parseLocalDateTimeMs(`${today}T09:00`, 9)!;
  const todayMorningEndMs = parseLocalDateTimeMs(`${today}T12:00`, 12)!;
  const isOverdueOrCarried = (t: ScheduleAuditCandidate): boolean => {
    const sd = datePartOf(t.startAt);
    const dd = datePartOf(t.dueDate);
    if (dd && dd < today) return true;
    if (!dd && sd && sd < today) return true;
    if (dd === today && t.dueDate?.includes('T') && t.dueDate < nowIso) return true;
    if (sd && sd < today) return true;
    if (t.createdAt && datePartOf(t.createdAt) && datePartOf(t.createdAt) < today) return true;
    if (isTitleDateBeforeToday(t.title, today)) return true;
    return false;
  };
  const morningStacked: ScheduleAuditCandidate[] = [];
  const pastStartedWindows: { task: ScheduleAuditCandidate; sMs: number; eMs: number }[] = [];
  const pastOverdue: ScheduleAuditCandidate[] = [];
  for (const t of atomic) {
    const sd = datePartOf(t.startAt);
    const dd = datePartOf(t.dueDate);
    const sMs = t.startAt ? parseLocalDateTimeMs(t.startAt, 9) : null;
    const eMs = t.dueDate ? parseLocalDateTimeMs(t.dueDate, 18) : null;
    if ((dd && dd < today) || (!dd && sd && sd < today)) {
      pastOverdue.push(t);
    }
    if (sd && sd < today && sMs !== null) {
      const endMs = eMs !== null && eMs > sMs ? eMs : sMs + DEFAULT_ATOMIC_SCHEDULE_HOURS * 3_600_000;
      pastStartedWindows.push({ task: t, sMs, eMs: endMs });
    }
    const inTodayMorning =
      sd === today &&
      sMs !== null &&
      sMs >= todayMorningStartMs &&
      sMs < todayMorningEndMs;
    if (inTodayMorning && isOverdueOrCarried(t)) {
      morningStacked.push(t);
    }
  }
  const overlappingPastIds = new Set<string>();
  const overlappingPast: ScheduleAuditCandidate[] = [];
  for (let i = 0; i < pastStartedWindows.length; i += 1) {
    const a = pastStartedWindows[i]!;
    for (let j = i + 1; j < pastStartedWindows.length; j += 1) {
      const b = pastStartedWindows[j]!;
      if (a.sMs < b.eMs && b.sMs < a.eMs) {
        if (!overlappingPastIds.has(a.task.id)) {
          overlappingPastIds.add(a.task.id);
          overlappingPast.push(a.task);
        }
        if (!overlappingPastIds.has(b.task.id)) {
          overlappingPastIds.add(b.task.id);
          overlappingPast.push(b.task);
        }
      }
    }
  }
  const pileupMap = new Map<string, ScheduleAuditCandidate>();
  if (morningStacked.length >= 3) for (const t of morningStacked) pileupMap.set(t.id, t);
  if (overlappingPast.length >= 2) for (const t of overlappingPast) pileupMap.set(t.id, t);
  if (pastOverdue.length >= 3) for (const t of pastOverdue) pileupMap.set(t.id, t);
  if (pileupMap.size > 0) {
    const pileupTasks = [...pileupMap.values()];
    const tomorrow = addDaysIso(today, 1);
    const day2 = addDaysIso(today, 2);
    const rem = (d: string) => Math.max(0, Math.round((maxDailyHours - (dayHours.get(d) ?? 0)) * 10) / 10);
    issues.push({
      kind: 'stale_pileup',
      severity: 'warn',
      dateKey: today,
      taskIds: pileupTasks.map((t) => t.id),
      titles: pileupTasks.map((t) => t.title),
      detail: `发现 ${pileupTasks.length} 项逾期/顺延任务扎堆挤压，容易冲垮今日上午（09:00–12:00）节奏`,
      suggestion: `建议按剩余容量分摊到今/明/后三天：今日(${today})余 ${rem(today)}h、明日(${tomorrow})余 ${rem(tomorrow)}h、后日(${day2})余 ${rem(day2)}h`,
    });
  }

  // 5. 晚间 21:00 后安排高脑力任务（late_heavy_work）
  for (const t of atomic) {
    const sd = datePartOf(t.startAt);
    const sh = hourPartOf(t.startAt);
    if (!sd || !sh) continue;
    const startHour = Number(sh);
    if (startHour >= LATE_NIGHT_HEAVY_START_HOUR && HEAVY_COGNITIVE_RE.test(t.title) && !isHardAnchorTitle(t.title)) {
      issues.push({
        kind: 'late_heavy_work',
        severity: 'info',
        dateKey: sd,
        taskIds: [t.id],
        titles: [t.title],
        detail: `高脑力任务「${t.title}」排在 ${sh}:00 晚间低精力时段`,
        suggestion: '建议移至上午（09:00–12:00）或下午（14:00–17:00）高专注黄金时段执行',
      });
    }
  }

  return issues.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'warn' ? -1 : 1;
    return a.dateKey.localeCompare(b.dateKey);
  });
}

export function parentScheduleEnvelopeOf(
  tasks: readonly Pick<Layout, 'id' | 'parentId' | 'startAt' | 'dueDate' | 'workflowStatus'>[],
  parentId: string,
): { startAt: string | null; dueDate: string | null; childCount: number } {
  const children = tasks.filter(
    (t) => t.parentId === parentId && t.workflowStatus !== 'canceled',
  );
  if (!children.length) return { startAt: null, dueDate: null, childCount: 0 };
  let minStart: { raw: string; ms: number } | null = null;
  let maxDue: { raw: string; ms: number } | null = null;
  for (const c of children) {
    if (c.startAt) {
      const ms = parseLocalDateTimeMs(c.startAt, 9);
      if (ms !== null && (!minStart || ms < minStart.ms)) minStart = { raw: c.startAt, ms };
    }
    if (c.dueDate) {
      const ms = parseLocalDateTimeMs(c.dueDate, 18);
      if (ms !== null && (!maxDue || ms > maxDue.ms)) maxDue = { raw: c.dueDate, ms };
    }
  }
  return {
    startAt: minStart?.raw ?? null,
    dueDate: maxDue?.raw ?? null,
    childCount: children.length,
  };
}
