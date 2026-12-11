// SOP 与 Skill 分层纯规则：泛化命名清洗、多 Skill 合并、SOP 转 Skill Markdown、以及 L1→L2 扇出草稿构造与严格日期提取。
// 零副作用、不依赖浏览器或服务端。
import { skillRefKey, type SkillRef } from './skills';
import { normalizeTaskTitle } from './task-naming';
import {
  addDaysIso,
  datePartOf,
  isTerminalWorkflowStatus,
  resolveWorkflowStatus,
  scheduleBucketOf,
  scheduleSortKeyOf,
  todayIso,
  type DateBucket,
  type Stage,
  type WorkflowStatus,
} from './task-schedule';

const DATE_PREFIX_RE = /^(?:【[^】]*】\s*)*(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}[-/.月]\d{1,2}日?|Day\s*\d+|D\d+|第\s*\d+\s*[天周场期轮]|今天|明天|本周|下周)\s*[｜|:：\-—·]*\s*/iu;
const BRACKET_DATE_PREFIX_RE = /^【[^】]*(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}[/.\-月]\d{1,2}日?|Day\s*\d+|D\d+|第\s*[0-9一二三四五六七八九十]+\s*[天周场期轮次]|今天|明天|本周|下周)[^】]*】\s*/iu;
const SPECIFIC_DATE_RE = /(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\b\d{1,2}\/\d{1,2}\b|\d{1,2}月\d{1,2}日|\bDay\s*\d+\b)/i;
const SPECIFIC_ROUND_RE = /第\s*[0-9一二三四五六七八九十]+\s*[场期轮次]/;
// 仅剥离具体某个人名/合作方（英文名或“某总/某老师/某同学”），绝不误删“给新客户”这类通用角色词。
const SPECIFIC_PARTY_PREFIX_RE = /^(?:与|跟|和)(?:[A-Za-z][A-Za-z0-9_.-]{1,20}|[\u4e00-\u9fa5]{1,3}(?:总|老师|同学))\s*/;

// 去掉一次性任务标题里的日期、场次、特定合作人前缀，生成可跨场景复用的通用名称。
export function generalizeSopName(raw: string): { suggested: string; changed: boolean } {
  let s = raw.trim().replace(/\s+/g, ' ');
  if (!s) return { suggested: '', changed: false };
  const orig = s;
  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(BRACKET_DATE_PREFIX_RE, '')
      .replace(DATE_PREFIX_RE, '')
      .replace(SPECIFIC_PARTY_PREFIX_RE, '')
      .replace(SPECIFIC_ROUND_RE, '')
      .replace(/^[｜|:：\-—·\s]+/, '')
      .trim();
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\s{2,}/g, ' ').trim();
  const suggested = s.length >= 2 ? s.slice(0, 80) : orig.slice(0, 80);
  return { suggested, changed: suggested !== orig };
}

// 检测名称是否还残留一次性日期、场次或具体人名，用于界面温和提醒（不硬拦机主手动起名）。
export function detectSpecificSopNameWarning(name: string): string | null {
  const clean = name.trim();
  if (!clean) return null;
  if (SPECIFIC_DATE_RE.test(clean) || SPECIFIC_ROUND_RE.test(clean) || SPECIFIC_PARTY_PREFIX_RE.test(clean)) {
    return '名称里带有具体日期、场次或人名，建议改成以后同类场景也能复用的通用名称';
  }
  return null;
}

// 统一读取某一步挂载的全部 Skill（兼容旧版单字段 skill 与新版多选 skills）。
export function stepSkillsOf(step: { skill?: SkillRef | null | undefined; skills?: readonly SkillRef[] | undefined }): SkillRef[] {
  const seen = new Set<string>();
  const out: SkillRef[] = [];
  const push = (ref?: SkillRef | null) => {
    if (!ref) return;
    const key = skillRefKey(ref);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };
  for (const r of step.skills ?? []) push(r);
  push(step.skill);
  return out;
}

// 把一套存量单点 SOP 转换成干净的可复用 SKILL.md 文本（用于「转为 Skill」功能）。
export function buildSkillMarkdownFromSop(input: {
  title: string;
  purpose?: string | undefined;
  steps: readonly { title: string; detail: string; ask?: string | undefined; output?: string | undefined }[];
}): { name: string; content: string } {
  const cleanTitle = generalizeSopName(input.title).suggested.replace(/\s*SOP$/i, '').trim() || input.title.trim();
  const name = cleanTitle.slice(0, 120);
  const desc = (input.purpose?.trim() || `围绕「${name}」的标准执行与产出规范。`).slice(0, 260);
  const lines: string[] = [
    '---',
    `name: ${name}`,
    `description: ${desc.replace(/\r?\n/g, ' ')}`,
    '---',
    '',
    `# ${name}`,
    '',
    '## 适用场景',
    desc,
    '',
    '## 执行与产出要求',
  ];
  input.steps.forEach((s, i) => {
    lines.push(`### ${i + 1}. ${s.title.trim() || `要点 ${i + 1}`}`);
    if (s.ask?.trim()) lines.push(`- 开始前确认：${s.ask.trim()}`);
    if (s.detail.trim()) lines.push(s.detail.trim());
    if (s.output) lines.push(`- 交付形态：${s.output}`);
    lines.push('');
  });
  return { name, content: lines.join('\n').trim() };
}

// 严格提取 L2 卡片的计划发布日期：只认显式日期字段行（如「建议发布日期：12/10」）或卡片标题开头日期前缀，
// 绝不扫描正文里提到的历史日期（如「12/5 杭州沙龙」）。
const EXPLICIT_DATE_LINE_RE = /(?:建议发布日期|计划发布日期|发布日期|计划日期|排期日期|发布时间|执行日期|排期)\s*[：:]\s*([^\r\n]{1,40})/gi;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function parseDateToken(raw: string, today: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^今天/.test(s)) return today;
  if (/^明天/.test(s)) return addDaysIso(today, 1);
  if (/^后天/.test(s)) return addDaysIso(today, 2);
  const full = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(s);
  if (full) {
    const y = Number(full[1]);
    const m = Number(full[2]);
    const d = Number(full[3]);
    if (!isValidCalendarDate(y, m, d)) return null;
    const iso = `${full[1]}-${full[2]!.padStart(2, '0')}-${full[3]!.padStart(2, '0')}`;
    return datePartOf(iso) || null;
  }
  const md = /(?:^|[^\d])(\d{1,2})[/.\-月](\d{1,2})日?(?:[^\d]|$)/.exec(s);
  if (md) {
    const month = Number(md[1]);
    const day = Number(md[2]);
    const baseYear = Number(today.slice(0, 4));
    const todayMonth = Number(today.slice(5, 7));
    const year = todayMonth >= 11 && month <= 2 ? baseYear + 1 : baseYear;
    if (!isValidCalendarDate(year, month, day)) return null;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  return null;
}

export function extractCardScheduleDate(title: string, body: string, today = todayIso()): string | null {
  EXPLICIT_DATE_LINE_RE.lastIndex = 0;
  let lineMatch: RegExpExecArray | null;
  while ((lineMatch = EXPLICIT_DATE_LINE_RE.exec(body)) !== null) {
    if (lineMatch[1]) {
      const parsed = parseDateToken(lineMatch[1], today);
      if (parsed) return parsed;
    }
  }
  const titleHead = title.trim().slice(0, 28);
  // 若标题开头带方括号前缀（如「【12/10】短视频」或「【阶段｜12/11】直播」），先检查括号内日期，再检查括号后前缀。
  const bracketHead = /^【([^】]{1,20})】/.exec(titleHead);
  if (bracketHead?.[1]) {
    const inside = parseDateToken(bracketHead[1], today);
    if (inside) return inside;
  }
  const prefixMatch = /^(?:【[^】]*】\s*)?(今天|明天|后天|\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}[/.\-月]\d{1,2}日?)/.exec(titleHead);
  if (prefixMatch?.[1]) {
    const parsed = parseDateToken(prefixMatch[1], today);
    if (parsed) return parsed;
  }
  return null;
}

export interface FanOutOrigin {
  sourceTaskId: string;
  sourceStepId: string;
  sourceItemId: string;
}

export function fanOutOriginKey(o: FanOutOrigin): string {
  return `${o.sourceTaskId}:${o.sourceStepId}:${o.sourceItemId}`;
}

export interface FanOutDraftItem {
  itemId: string;
  title: string;
  body: string;
  scheduleDate: string; // YYYY-MM-DD or ''
  alreadyDispatched: boolean;
  existingChildId?: string;
}

export function buildFanOutDrafts(input: {
  sourceTaskId: string;
  sourceStepId: string;
  items: readonly { id: string; title: string; body: string }[];
  existingChildren: readonly { id: string; title: string; fanOutOrigin?: FanOutOrigin | null | undefined }[];
  extractSchedule: boolean;
  today?: string;
}): FanOutDraftItem[] {
  const today = input.today ?? todayIso();
  const byOriginKey = new Map<string, string>();
  const byTitle = new Map<string, string>();
  for (const ch of input.existingChildren) {
    if (ch.fanOutOrigin) {
      byOriginKey.set(fanOutOriginKey(ch.fanOutOrigin), ch.id);
    }
    const normTitle = ch.title.trim().slice(0, 40);
    if (normTitle && !byTitle.has(normTitle)) byTitle.set(normTitle, ch.id);
  }
  return input.items.map((it) => {
    const key = fanOutOriginKey({
      sourceTaskId: input.sourceTaskId,
      sourceStepId: input.sourceStepId,
      sourceItemId: it.id,
    });
    const cleanTitle = it.title.trim();
    const matchedId = byOriginKey.get(key) ?? byTitle.get(cleanTitle.slice(0, 40));
    const extracted = input.extractSchedule ? extractCardScheduleDate(cleanTitle, it.body, today) : null;
    const normalizedDraftTitle =
      normalizeTaskTitle(cleanTitle, {
        startAt: extracted ? `${extracted}T09:00` : null,
        now: new Date(`${today}T12:00:00Z`),
      }).title || cleanTitle;
    return {
      itemId: it.id,
      title: normalizedDraftTitle.slice(0, 120) || '未命名子任务',
      body: it.body,
      scheduleDate: extracted ?? '',
      alreadyDispatched: !!matchedId,
      ...(matchedId ? { existingChildId: matchedId } : {}),
    };
  });
}

export interface FanOutChildInput {
  id: string;
  stage: Stage;
  workflowStatus?: WorkflowStatus | null | undefined;
  startAt?: string | null | undefined;
  dueDate?: string | null | undefined;
  updatedAt: string;
  title?: string | undefined;
}

export interface PartitionedFanOutChildren<T extends FanOutChildInput> {
  actionableNow: T[];
  todayOrOverdue: T[];
  upcoming: T[];
  done: T[];
  primaryActionTask: T | null;
  primaryActionBucket: DateBucket | null;
  upcomingDateSpan: string;
}

const ACTIONABLE_BUCKET_RANK: Record<DateBucket, number> = {
  overdue: 0,
  today: 1,
  past: 2,
  tomorrow: 3,
  week: 4,
  later: 5,
  none: 6,
};

const formatMd = (iso: string): string => {
  const d = datePartOf(iso);
  if (!d) return '';
  return `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
};

// 母任务名下 L2 子任务按日聚焦分桶：
// 1. 已完成/已取消统一收入 done（默认折叠）；
// 2. 已逾期、今天、未排期，以及虽排在未来但已进入执行或被手动标为活跃态的子任务归入 actionableNow（置顶展开）；
// 3. todayOrOverdue 严格只包含已逾期与今天，用于约束「批量开工今日」绝不误启未排期或未来任务；
// 4. 尚未开工的未来排期归入 upcoming（默认折叠，按最早排期升序排列并生成日期区间摘要）。
export function partitionFanOutChildren<T extends FanOutChildInput>(
  children: readonly T[],
  today = todayIso(),
): PartitionedFanOutChildren<T> {
  const actionableNow: T[] = [];
  const todayOrOverdue: T[] = [];
  const upcoming: T[] = [];
  const done: T[] = [];
  const bucketMap = new Map<string, DateBucket>();

  for (const ch of children) {
    const ws = resolveWorkflowStatus(ch.workflowStatus, ch.stage, { startAt: ch.startAt, dueDate: ch.dueDate }, today);
    if (isTerminalWorkflowStatus(ws)) {
      done.push(ch);
      continue;
    }
    const bucket = scheduleBucketOf(ch, today);
    bucketMap.set(ch.id, bucket);
    const isFuture = bucket === 'tomorrow' || bucket === 'week' || bucket === 'later';
    const manuallyActive =
      ch.workflowStatus === 'in_progress' || ch.workflowStatus === 'testing' || ch.workflowStatus === 'review';
    if (isFuture && ch.stage === 'confirm' && !manuallyActive) {
      upcoming.push(ch);
    } else {
      actionableNow.push(ch);
      if (bucket === 'overdue' || bucket === 'today') {
        todayOrOverdue.push(ch);
      }
    }
  }

  const cmpBySchedule = (a: T, b: T): number => {
    const ka = scheduleSortKeyOf(a);
    const kb = scheduleSortKeyOf(b);
    if (ka && kb && ka !== kb) return ka.localeCompare(kb);
    if (ka && !kb) return -1;
    if (!ka && kb) return 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  };

  actionableNow.sort((a, b) => {
    const ba = ACTIONABLE_BUCKET_RANK[bucketMap.get(a.id) ?? 'none'];
    const bb = ACTIONABLE_BUCKET_RANK[bucketMap.get(b.id) ?? 'none'];
    if (ba !== bb) return ba - bb;
    return cmpBySchedule(a, b);
  });

  todayOrOverdue.sort((a, b) => {
    const ba = ACTIONABLE_BUCKET_RANK[bucketMap.get(a.id) ?? 'none'];
    const bb = ACTIONABLE_BUCKET_RANK[bucketMap.get(b.id) ?? 'none'];
    if (ba !== bb) return ba - bb;
    return cmpBySchedule(a, b);
  });

  upcoming.sort(cmpBySchedule);
  done.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const upcomingDates = upcoming
    .map((u) => datePartOf(u.startAt) || datePartOf(u.dueDate))
    .filter(Boolean)
    .sort();
  const firstMd = upcomingDates[0] ? formatMd(upcomingDates[0]) : '';
  const lastMd = upcomingDates.length > 1 ? formatMd(upcomingDates[upcomingDates.length - 1]!) : '';
  const upcomingDateSpan = firstMd && lastMd && firstMd !== lastMd ? `${firstMd} – ${lastMd}` : firstMd;

  const primaryActionTask = actionableNow[0] ?? null;
  const primaryActionBucket = primaryActionTask ? (bucketMap.get(primaryActionTask.id) ?? 'none') : null;

  return {
    actionableNow,
    todayOrOverdue,
    upcoming,
    done,
    primaryActionTask,
    primaryActionBucket,
    upcomingDateSpan,
  };
}

// 只要所有扇出草稿卡片都已派发（无待派项），自动隐藏扇出预览卡，避免与下方的「名下 L2 子任务」联动条双份重复展示。
export function shouldShowFanOutDispatchCard<T extends Pick<FanOutDraftItem, 'alreadyDispatched'>>(drafts: readonly T[]): boolean {
  return drafts.some((d) => !d.alreadyDispatched);
}

export interface InheritedBrief {
  parentTitle: string;
  topicTitle: string;
  body: string;
}

const INHERITED_HEADER_RE = /^【来自母任务「(.{1,120})」派发】\s*(?:\r?\n|$)(?:主题[：:]\s*([^\r\n]{1,160})\s*(?:\r?\n|$))?([\s\S]*)$/;

// 解析由母任务扇出写入 L2 的标准前置交接说明，供第 0 步对齐理解页收成可展开卡片。
export function extractInheritedBrief(input: string): InheritedBrief | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const m = INHERITED_HEADER_RE.exec(trimmed);
  if (!m) return null;
  const parentTitle = (m[1] ?? '').trim();
  const topicTitle = (m[2] ?? '').trim();
  const body = (m[3] ?? '').trim();
  if (!parentTitle) return null;
  return { parentTitle, topicTitle, body };
}

// 统一解析 L2 任务第 0 步展示的「来自母任务交接内容」：仅对含标准派发头或显式 fanOutOrigin 的子任务启用，
// 绝不把普通手动挂靠子任务误标成扇出交接，也不会在正文为空时泄露原始派发头标记。
export function resolveInheritedBrief(
  input: string,
  opts?: { parentTitle?: string | undefined; isFanOut?: boolean | undefined },
): InheritedBrief | null {
  const parsed = extractInheritedBrief(input);
  if (parsed) {
    return parsed.body || parsed.topicTitle ? parsed : null;
  }
  const body = input.trim();
  if (opts?.isFanOut && body) {
    return { parentTitle: opts.parentTitle?.trim() || '母任务', topicTitle: '', body };
  }
  return null;
}
