// 全工作台任务统一命名与重复旧任务识别纯规则（零 I/O）：
// 1. 统一公式：按日任务 `MM-DD｜主题`（跨年 `YYYY-MM-DD｜主题`），按周任务 `MM-DD周｜主题`，长期/持续任务不带日期与方括号前缀；
// 2. 入口自动换算「今天/明天/昨天/昨晚/本周/下周/上周/本场」等相对时间词为绝对日期，清理换行、末尾截断与未闭合括号；
// 3. 识别存量任务里的不规范标题与同日同主题重复旧卡，始终推荐保留最新/推进最深的一条。

export type TaskNamingIssueCode =
  | 'relative_time'
  | 'multiline_or_truncated'
  | 'inconsistent_date_format'
  | 'redundant_bracket_prefix'
  | 'missing_date_on_scheduled';

export interface NormalizeTaskTitleOptions {
  startAt?: string | null | undefined;
  dueDate?: string | null | undefined;
  createdAt?: string | null | undefined;
  updatedAt?: string | null | undefined;
  horizon?: 'short' | 'long' | string | null | undefined;
  isSample?: boolean | undefined;
  /** 是否源自未显式指定标题的原始口述输入（为 true 时收紧到 <= 28 字） */
  fromRawInput?: boolean | undefined;
  now?: Date | undefined;
}

export interface NormalizedTaskTitleResult {
  title: string;
  changed: boolean;
  reasons: TaskNamingIssueCode[];
  /** 提取到的锚点日期 YYYY-MM-DD（无日期任务为 null） */
  dateKey: string | null;
  /** 是否按周任务 */
  isWeekly: boolean;
}

export interface TaskNamingAuditCandidate {
  id: string;
  title: string;
  status: string;
  workflowStatus?: string | null | undefined;
  parentId?: string | null | undefined;
  startAt?: string | null | undefined;
  dueDate?: string | null | undefined;
  horizon?: 'short' | 'long' | string | null | undefined;
  updatedAt?: string | null | undefined;
  createdAt?: string | null | undefined;
  outputsCount?: number | undefined;
  isSample?: boolean | undefined;
}

export interface TaskTitleIssue {
  id: string;
  title: string;
  suggestedTitle: string;
  reasons: TaskNamingIssueCode[];
  reasonText: string;
}

export interface DuplicateTaskEntry {
  id: string;
  title: string;
  suggestedTitle: string;
  status: string;
  workflowStatus: string | null;
  updatedAt: string;
  outputsCount: number;
  hasOutputs: boolean;
}

export interface DuplicateTaskGroup {
  key: string;
  topic: string;
  dateLabel: string;
  keep: DuplicateTaskEntry & { reason: string };
  duplicates: DuplicateTaskEntry[];
}

export const TASK_NAMING_ISSUE_LABEL: Record<TaskNamingIssueCode, string> = {
  relative_time: '含相对时间词（今天/本周等）',
  multiline_or_truncated: '含换行或截断残缺',
  inconsistent_date_format: '日期前缀格式不统一',
  redundant_bracket_prefix: '含冗余【阶段/长期】前缀',
  missing_date_on_scheduled: '有明确排期但缺日期前缀',
};

export const TASK_NAMING_RULES_PROMPT =
  '任务标题统一规范：按日任务用「MM-DD｜主题」（跨年用「YYYY-MM-DD｜主题」），按周任务用「MM-DD周｜主题」，长期持续任务不加日期与【阶段/长期】方括号前缀；严禁保留「今天/昨天/明天/今晚/本周/下周/本场」等相对时间词，严禁含换行或截断半截括号，控制在 28 字以内。';

const PAD2 = (n: number) => String(n).padStart(2, '0');

function localDateIso(d: Date): string {
  // 统一按北京时间（UTC+8）换算，避免服务器 UTC 跨午夜把 00:00–08:00 算错一天
  const cst = new Date(d.getTime() + 8 * 3600_000);
  return `${cst.getUTCFullYear()}-${PAD2(cst.getUTCMonth() + 1)}-${PAD2(cst.getUTCDate())}`;
}

function parseIsoDateParts(iso: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const dy = Number(m[3]);
  if (mo < 1 || mo > 12 || dy < 1 || dy > 31) return null;
  return { y, m: mo, d: dy };
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const p = parseIsoDateParts(iso);
  if (!p) return iso;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + deltaDays));
  return `${dt.getUTCFullYear()}-${PAD2(dt.getUTCMonth() + 1)}-${PAD2(dt.getUTCDate())}`;
}

function mondayOfWeekIso(iso: string): string {
  const p = parseIsoDateParts(iso);
  if (!p) return iso;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const dow = dt.getUTCDay(); // 0=Sun, 1=Mon...
  const diff = dow === 0 ? -6 : 1 - dow;
  return shiftIsoDate(iso, diff);
}

function extractIsoFromField(v?: string | null): string | null {
  if (!v) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function formatPrefixDate(iso: string, currentYear: number, weekly: boolean): string {
  const p = parseIsoDateParts(iso);
  if (!p) return '';
  const base = p.y === currentYear ? `${PAD2(p.m)}-${PAD2(p.d)}` : `${p.y}-${PAD2(p.m)}-${PAD2(p.d)}`;
  return weekly ? `${base}周｜` : `${base}｜`;
}

function stripUnbalancedTail(s: string): { text: string; fixed: boolean } {
  let out = s.trim();
  let fixed = false;
  const pairs: readonly [string, string][] = [
    ['（', '）'],
    ['(', ')'],
    ['【', '】'],
    ['[', ']'],
    ['「', '」'],
    ['《', '》'],
  ];
  for (let round = 0; round < 3; round++) {
    let changedThisRound = false;
    for (const [open, close] of pairs) {
      const openIdx = out.lastIndexOf(open);
      if (openIdx < 0) continue;
      const closeAfter = out.indexOf(close, openIdx + 1);
      if (closeAfter < 0) {
        // 末尾出现未闭合括号：如果括号前已有足够主体（>= 4 字），直接裁掉残缺括号后缀；否则仅去掉孤立开括号
        const before = out.slice(0, openIdx).trim();
        out = before.length >= 4 ? before : `${before}${out.slice(openIdx + 1)}`.trim();
        fixed = true;
        changedThisRound = true;
      }
    }
    if (!changedThisRound) break;
  }
  const cleaned = out.replace(/[：:，,、\-—|｜]+$/, '').trim();
  if (cleaned !== out) fixed = true;
  return { text: cleaned, fixed };
}

function clampCleanTitle(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  let cut = s.slice(0, maxLen).trim();
  cut = stripUnbalancedTail(cut).text;
  // 若末尾恰好停在逗号/冒号/虚词，回退到最后一个自然分隔
  if (cut.length > 10) {
    const lastSep = Math.max(cut.lastIndexOf('：'), cut.lastIndexOf('，'), cut.lastIndexOf('、'));
    if (lastSep >= Math.floor(maxLen * 0.55)) {
      cut = cut.slice(0, lastSep).trim();
    }
  }
  return stripUnbalancedTail(cut).text || s.slice(0, maxLen).trim();
}

const ENG_PREFIX_RE = /^(?:研发\s*P[0-3]|研发需求)\s*[｜|:：]\s*/i;
const STAGE_BRACKET_RE = /^【(?:阶段|节点|里程碑)[｜|:\s]*([^】]*)】\s*/;
const LONG_BRACKET_RE = /^【(?:长期|日常|持续|专项)[｜|:\s]*[^】]*】\s*/;

const EXPLICIT_DATE_PREFIX_RE =
  /^(?:(20\d{2})[-/.年])?(\d{1,2})([-/.月])(\d{1,2})[日号]?(周)?\s*(?:([｜|:：\s\-—·]+)|(?=[\u4e00-\u9fffA-Za-z]))/;

const RELATIVE_WEEK_RE = /(本周|这周|下周|上周)(?:的)?/;
const RELATIVE_DAY_RE = /(今天|今日|今晚|当天|本日|昨天|昨日|昨晚|明天|明日|明晚|后天|本场|本次)(?:的)?/;

const VERBOSE_BUILD_SOP_RE = /^建一套[^《]*业务\s*SOP[，,\s]*(?:建议叫)?(《[^》]+》)/i;
const VERBOSE_COLON_DETAIL_RE = /^([^：:]{6,26})[：:]\s*.{12,}$/;

function isAlreadyCanonicalDatePrefix(raw: string, currentYear: number): { iso: string; weekly: boolean } | null {
  const sameYear = /^(\d{2})-(\d{2})(周)?｜/.exec(raw);
  if (sameYear) {
    const mo = Number(sameYear[1]);
    const dy = Number(sameYear[2]);
    if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
      return { iso: `${currentYear}-${sameYear[1]}-${sameYear[2]}`, weekly: Boolean(sameYear[3]) };
    }
  }
  const fullYear = /^(20\d{2})-(\d{2})-(\d{2})(周)?｜/.exec(raw);
  if (fullYear) {
    const mo = Number(fullYear[2]);
    const dy = Number(fullYear[3]);
    if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
      return { iso: `${fullYear[1]}-${fullYear[2]}-${fullYear[3]}`, weekly: Boolean(fullYear[4]) };
    }
  }
  return null;
}

export function normalizeTaskTitle(rawTitle: string, opts: NormalizeTaskTitleOptions = {}): NormalizedTaskTitleResult {
  const original = rawTitle ?? '';
  const trimmed = original.trim();
  if (!trimmed) {
    return { title: '', changed: false, reasons: [], dateKey: null, isWeekly: false };
  }
  if (opts.isSample || /^【示例】/.test(trimmed)) {
    return { title: trimmed, changed: false, reasons: [], dateKey: null, isWeekly: false };
  }

  const now = opts.now ?? new Date();
  const todayIso = localDateIso(now);
  const currentYear = Number(todayIso.slice(0, 4));
  const startIso = extractIsoFromField(opts.startAt);
  const dueIso = extractIsoFromField(opts.dueDate);
  const createdIso = extractIsoFromField(opts.createdAt) ?? extractIsoFromField(opts.updatedAt);
  const anchorIso = startIso ?? dueIso ?? createdIso ?? todayIso;
  const anchorYear = Number(anchorIso.slice(0, 4));

  const reasons = new Set<TaskNamingIssueCode>();
  let work = trimmed;

  // 1. 清理换行与多行口述附带正文（例如 "\n\n做什么：..." 或末尾 "\n1"）
  if (/[\r\n]/.test(work)) {
    reasons.add('multiline_or_truncated');
    const lines = work
      .split(/\r?\n+/)
      .map((l) => l.trim())
      .filter(Boolean);
    work = lines[0] ?? '';
  }
  work = work.replace(/\s+/g, ' ').trim();

  // 清理未闭合括号 / 末尾截断标点
  const balanced = stripUnbalancedTail(work);
  if (balanced.fixed) {
    reasons.add('multiline_or_truncated');
    work = balanced.text;
  }

  // 2. 清理冗长口述建 SOP 句式与超长冒号附注（例如 "12/26 飞回家（元旦假期亲戚婚礼）：26 号出发，航班..."）
  const sopSentence = VERBOSE_BUILD_SOP_RE.exec(work);
  if (sopSentence?.[1]) {
    reasons.add('multiline_or_truncated');
    work = `搭建${sopSentence[1]}SOP`;
  }

  // 3. 处理工程前缀（研发P0｜...）保留但不强加日期
  const isEngineering = ENG_PREFIX_RE.test(work);
  let dateKey: string | null = null;
  let isWeekly = false;

  // 4. 剥离冗余【阶段｜12/10】与【长期｜...】前缀
  const stageMatch = STAGE_BRACKET_RE.exec(work);
  if (stageMatch) {
    reasons.add('redundant_bracket_prefix');
    const inner = (stageMatch[1] ?? '').trim();
    work = work.slice(stageMatch[0].length).trim();
    if (inner) {
      const dm = EXPLICIT_DATE_PREFIX_RE.exec(`${inner} `);
      if (dm) {
        const y = dm[1] ? Number(dm[1]) : anchorYear;
        const mo = Number(dm[2]);
        const dy = Number(dm[4]);
        if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
          dateKey = `${y}-${PAD2(mo)}-${PAD2(dy)}`;
          isWeekly = Boolean(dm[5]);
        }
      }
    }
  } else if (LONG_BRACKET_RE.test(work)) {
    reasons.add('redundant_bracket_prefix');
    work = work.replace(LONG_BRACKET_RE, '').trim();
    // 长期母卡常在标题里附带一长串括号子项清单，去掉超长括号列表保持干净主题
    work = work.replace(/（[^）]{14,}）$/, '').trim();
  }

  // 5. 提取或校验显式日期前缀
  if (!isEngineering && !dateKey) {
    const canonical = isAlreadyCanonicalDatePrefix(work, currentYear);
    if (canonical) {
      dateKey = canonical.iso;
      isWeekly = canonical.weekly;
      work = work.replace(/^(?:20\d{2}-)?\d{2}-\d{2}周?｜\s*/, '').trim();
    } else {
      const dm = EXPLICIT_DATE_PREFIX_RE.exec(work);
      if (dm) {
        const y = dm[1] ? Number(dm[1]) : anchorYear;
        const mo = Number(dm[2]);
        const dy = Number(dm[4]);
        if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
          dateKey = `${y}-${PAD2(mo)}-${PAD2(dy)}`;
          isWeekly = Boolean(dm[5]);
          reasons.add('inconsistent_date_format');
          work = work.slice(dm[0].length).trim();
        }
      }
    }
  }

  // 6. 换算相对时间词（本周/下周/上周 → 按周绝对日期；今天/昨天/明天/昨晚/今晚/本场 → 按日绝对日期）
  if (!isEngineering) {
    const relWeek = RELATIVE_WEEK_RE.exec(work);
    if (relWeek) {
      reasons.add('relative_time');
      const token = relWeek[1]!;
      isWeekly = true;
      if (!dateKey) {
        if (token === '本周' || token === '这周') {
          // 若已有明确排期开始日则直接用开始日定锚（如 12-09周），否则锚定该周周一
          dateKey = startIso ?? mondayOfWeekIso(anchorIso);
        } else if (token === '下周') {
          dateKey = shiftIsoDate(mondayOfWeekIso(anchorIso), 7);
        } else {
          dateKey = shiftIsoDate(mondayOfWeekIso(anchorIso), -7);
        }
      }
      work = work.replace(RELATIVE_WEEK_RE, '').trim();
    } else {
      const relDay = RELATIVE_DAY_RE.exec(work);
      if (relDay) {
        reasons.add('relative_time');
        const token = relDay[1]!;
        if (!dateKey) {
          if (token === '昨天' || token === '昨日' || token === '昨晚') {
            dateKey = shiftIsoDate(anchorIso, -1);
          } else if (token === '明天' || token === '明日' || token === '明晚') {
            dateKey = shiftIsoDate(anchorIso, 1);
          } else if (token === '后天') {
            dateKey = shiftIsoDate(anchorIso, 2);
          } else {
            dateKey = anchorIso;
          }
        }
        work = work.replace(RELATIVE_DAY_RE, '').trim();
        // 清理剥离相对时间词后残留的口语动词开头（如「写今天的朋友圈」→「写朋友圈」→「朋友圈」）
        if (/^(?:帮我|请帮我|写一下|写一条|写|发一条|发|做一下|做)\s*朋友圈/.test(work)) {
          work = work.replace(/^(?:帮我|请帮我|写一下|写一条|写|发一条|发|做一下|做)\s*/, '');
        } else if (/^(?:帮我|请帮我)/.test(work)) {
          work = work.replace(/^(?:帮我|请帮我)\s*/, '');
        }
      }
    }
  }

  // 7. 清理常见技术后缀（如「（L1）」）与超长冒号附注
  if (/（L[12]）|\(L[12]\)$/.test(work)) {
    work = work.replace(/\s*(?:（L[12]）|\(L[12]\))$/i, '').trim();
  }
  const colonDetail = VERBOSE_COLON_DETAIL_RE.exec(work);
  if (colonDetail?.[1] && !isEngineering) {
    reasons.add('multiline_or_truncated');
    work = colonDetail[1].trim();
  }

  // 8. 若是明确单日排期的短期任务、未带日期且非长期/工程/周更常驻类，补上开始日绝对日期前缀
  const isOngoingHabitTitle = /(?:日更|周更|月更|日常|维护|巡检|回访|长期|定期|矩阵|复盘与跨年)/.test(work) && !/朋友圈/.test(work);
  const isSingleDayScheduled = Boolean(startIso && (!dueIso || dueIso === startIso));
  if (
    !isEngineering &&
    !dateKey &&
    opts.horizon !== 'long' &&
    isSingleDayScheduled &&
    !isOngoingHabitTitle
  ) {
    dateKey = startIso;
    reasons.add('missing_date_on_scheduled');
  }

  // 若主体被清空，回退原干净首行
  if (!work) {
    work = stripUnbalancedTail(trimmed.split(/\r?\n/)[0] ?? trimmed).text || trimmed.slice(0, 28);
  }

  // 9. 组装统一前缀 + 安全字数收敛
  const prefix = !isEngineering && dateKey ? formatPrefixDate(dateKey, currentYear, isWeekly) : '';
  const maxTotal = opts.fromRawInput ? 28 : 40;
  const maxBody = Math.max(8, maxTotal - prefix.length);
  const clampedBody = clampCleanTitle(work, maxBody);
  const finalTitle = `${prefix}${clampedBody}`.trim();

  // 如果原标题仅因为长度裁剪被清理且未触发任何已记录原因，补标 multiline_or_truncated
  if (finalTitle !== trimmed && reasons.size === 0) {
    reasons.add('inconsistent_date_format');
  }

  return {
    title: finalTitle,
    changed: finalTitle !== trimmed,
    reasons: [...reasons],
    dateKey,
    isWeekly,
  };
}

export function detectTaskTitleIssues(
  task: TaskNamingAuditCandidate,
  now = new Date(),
): TaskTitleIssue | null {
  if (task.isSample || /^【示例】/.test(task.title.trim())) return null;
  if (task.workflowStatus === 'canceled') return null;

  const res = normalizeTaskTitle(task.title, {
    startAt: task.startAt,
    dueDate: task.dueDate,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    horizon: task.horizon,
    isSample: task.isSample,
    now,
  });
  if (!res.changed || !res.title || res.title === task.title.trim()) return null;

  const reasonText = res.reasons.map((r) => TASK_NAMING_ISSUE_LABEL[r]).join('、') || '格式可对齐统一规范';
  return {
    id: task.id,
    title: task.title,
    suggestedTitle: res.title,
    reasons: res.reasons,
    reasonText,
  };
}

function canonicalTopicForDedupe(normalizedTitle: string): string {
  // 去掉日期前缀、工程前缀、括号附注与常见修饰词，仅用于同日期桶内判定是否同一件事
  let body = normalizedTitle
    .replace(/^(?:20\d{2}-)?\d{2}-\d{2}周?｜/, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/[《》「」【】[\]｜|:：·\-—\s，,、。！？!?]/g, '')
    .toLowerCase();

  // 同日朋友圈同义收敛：「写今天的朋友圈」「朋友圈日更」「朋友圈」归为同一主题键
  if (/^(?:写|发)?朋友圈(?:日更|文案|成稿)?$/.test(body)) {
    return '朋友圈日更';
  }
  // 去掉常见动词/名次尾巴差异（如「…制作」与「…」）
  body = body.replace(/(?:制作|任务|草稿)$/, '');
  return body;
}

function taskKeepRank(
  t: TaskNamingAuditCandidate & { suggestedTitle: string; cleanScore: number; childrenCount: number },
): number {
  let score = 0;
  // 已完成或已推进出产出的真实任务权重最高，绝不误删有真实产出的卡
  if (t.status === 'done' || t.workflowStatus === 'done') score += 500;
  if ((t.outputsCount ?? 0) > 0) score += 400 + Math.min(100, (t.outputsCount ?? 0) * 20);
  if (t.status === 'waiting' || t.status === 'running') score += 250;
  // 已挂载活跃子任务的 L1 母卡优先保留，避免拆散母子树
  if (t.childrenCount > 0) score += 220 + Math.min(80, t.childrenCount * 20);
  if (t.workflowStatus === 'in_progress' || t.workflowStatus === 'testing' || t.workflowStatus === 'review') score += 180;
  // 标题本身已干净/不带截断的略加分
  score += t.cleanScore;
  return score;
}

export function detectDuplicateTaskGroups(
  tasks: readonly TaskNamingAuditCandidate[],
  now = new Date(),
): DuplicateTaskGroup[] {
  const active = tasks.filter(
    (t) => !t.isSample && !/^【示例】/.test(t.title.trim()) && t.workflowStatus !== 'canceled',
  );
  if (active.length < 2) return [];

  const childCounts = new Map<string, number>();
  for (const t of active) {
    if (t.parentId) childCounts.set(t.parentId, (childCounts.get(t.parentId) ?? 0) + 1);
  }

  const enriched = active.map((t) => {
    const norm = normalizeTaskTitle(t.title, {
      startAt: t.startAt,
      dueDate: t.dueDate,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      horizon: t.horizon,
      now,
    });
    const startIso = extractIsoFromField(t.startAt);
    const dueIso = extractIsoFromField(t.dueDate);
    const isSingleDay = Boolean(startIso && (!dueIso || dueIso === startIso));
    const dateBucket = norm.dateKey ?? (isSingleDay ? startIso! : '');
    const topic = canonicalTopicForDedupe(norm.title);
    const cleanScore = norm.changed ? 0 : 10;
    return {
      ...t,
      suggestedTitle: norm.title,
      dateBucket,
      topic,
      cleanScore,
      childrenCount: childCounts.get(t.id) ?? 0,
    };
  });

  const groups = new Map<string, typeof enriched>();
  for (const item of enriched) {
    if (!item.topic || item.topic.length < 3) continue;
    // 同日同主题，或均为无日期长期/常驻同主题才归组；绝不跨不同日期合并（如 12-09 与 12-10 朋友圈绝不混淆）
    const key = `${item.dateBucket || 'undated'}::${item.topic}`;
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }

  // 若两条之间存在父子关系，不视为重复
  const result: DuplicateTaskGroup[] = [];
  for (const [key, list] of groups.entries()) {
    if (list.length < 2) continue;
    const idsInGroup = new Set(list.map((x) => x.id));
    const independent = list.filter((x) => !x.parentId || !idsInGroup.has(x.parentId));
    if (independent.length < 2) continue;

    // 排序：推进最深 / 有产出 > 最新 updatedAt > 标题更干净
    const sorted = [...independent].sort((a, b) => {
      const rankDiff = taskKeepRank(b) - taskKeepRank(a);
      if (rankDiff !== 0) return rankDiff;
      const timeDiff = Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? '');
      if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
      return b.title.length - a.title.length;
    });

    const keepRaw = sorted[0]!;
    const dupRaw = sorted.slice(1);
    const keepReason =
      (keepRaw.outputsCount ?? 0) > 0
        ? `已有 ${keepRaw.outputsCount} 步产出且最新更新`
        : keepRaw.childrenCount > 0
          ? `已挂载 ${keepRaw.childrenCount} 个活跃子任务`
          : keepRaw.workflowStatus === 'in_progress'
            ? '当前正在推进中'
            : keepRaw.status !== 'confirming'
              ? '已启动执行且最新更新'
              : '最新更新且命名更完整';

    const toEntry = (x: (typeof sorted)[number]): DuplicateTaskEntry => ({
      id: x.id,
      title: x.title,
      suggestedTitle: x.suggestedTitle,
      status: x.status,
      workflowStatus: x.workflowStatus ?? null,
      updatedAt: x.updatedAt ?? '',
      outputsCount: x.outputsCount ?? 0,
      hasOutputs: (x.outputsCount ?? 0) > 0,
    });

    result.push({
      key,
      topic: keepRaw.suggestedTitle.replace(/^(?:20\d{2}-)?\d{2}-\d{2}周?｜/, ''),
      dateLabel: keepRaw.dateBucket ? keepRaw.dateBucket.slice(5) : '无固定日期',
      keep: { ...toEntry(keepRaw), reason: keepReason },
      duplicates: dupRaw.map(toEntry),
    });
  }

  return result.sort((a, b) => b.duplicates.length - a.duplicates.length || a.key.localeCompare(b.key));
}
