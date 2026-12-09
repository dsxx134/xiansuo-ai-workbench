// SOP 与 Skill 分层纯规则：泛化命名清洗、多 Skill 合并、SOP 转 Skill Markdown、以及 L1→L2 扇出草稿构造与严格日期提取。
// 零副作用、不依赖浏览器或服务端。
import { skillRefKey, type SkillRef } from './skills';
import { addDaysIso, datePartOf, todayIso } from './task-tree';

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
    return {
      itemId: it.id,
      title: cleanTitle.slice(0, 120) || '未命名子任务',
      body: it.body,
      scheduleDate: extracted ?? '',
      alreadyDispatched: !!matchedId,
      ...(matchedId ? { existingChildId: matchedId } : {}),
    };
  });
}
