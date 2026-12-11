// 知识库成果智能命名纯规则（零 I/O）：
// 1. 从任务标题、排期、正文与归档时间提取真实日期（YYYY-MM-DD）与具体场次/场景，杜绝「本场」「文案一」「哪天海报」等脱离上下文的模糊命名；
// 2. 自动为日更朋友圈、直播备课、海报 PPT 等任务成果生成可按时间排序且不重复前缀的标准标题；
// 3. 诊断已有知识库里的缺日期/模糊指代标题，驱动 AI 智能命名与工作台健康自检。

const ISO_DATE_RE = /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/;
const CN_YMD_RE = /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/;
const CN_MD_RE = /(?:^|[^\d])(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/;
const SLASH_MD_RE = /(?:^|[\s（(【[\-_|｜])(\d{1,2})[/.](\d{1,2})(?=$|[\s）)】\]\-_|｜\u4e00-\u9fff])/;
const SHORT_DASH_MD_RE = /^(0?\d|1[0-2])-(0?\d|[12]\d|3[01])(?=$|[\s｜|·\-_])/;

const VAGUE_DEICTIC_RE = /(?:^|[\s｜|·：:])(本场|本次|今日|今天|当前|这一场|这条|这份)(?=[\s｜|·：:\u4e00-\u9fff]|$)/;
const GENERIC_CARD_PREFIX_RE = /^(?:文案[一二三四五六七八九十\d]+|定稿说明|建议\s*\d{1,2}:\d{2}\s*发|初稿|终稿|修改稿|改稿)(?:[\s｜|·：:]|$)/;
const TIME_SLOT_PREFIX_RE = /^建议\s*(\d{1,2}:\d{2})\s*发\s*[｜|·\-:：]?\s*/;

const SESSION_PATTERNS: readonly RegExp[] = [
  /(行动营\s*Day\s*\d+)/i,
  /(训练营\s*Day\s*\d+)/i,
  /\b(Day\s*\d+)\b/i,
  /(第\s*[一二三四五六七八九十\d]+\s*[天场期轮讲课])/,
  /((?:杭州|上海|北京|深圳|广州|成都|苏州|南京|武汉)?线下沙龙)/,
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function validMonthDay(month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

function fallbackYear(scheduleDate?: string | null, filedAtIso?: string | null): number {
  const src = (scheduleDate || filedAtIso || '').trim();
  const m = /^(20\d{2})/.exec(src);
  return m?.[1] ? Number(m[1]) : new Date().getFullYear();
}

export function extractDateFromText(text: string, yearHint: number): string | null {
  const s = text.trim();
  if (!s) return null;

  const iso = ISO_DATE_RE.exec(s);
  if (iso?.[1] && iso[2] && iso[3]) {
    const mo = Number(iso[2]);
    const dy = Number(iso[3]);
    if (validMonthDay(mo, dy)) return `${iso[1]}-${pad2(mo)}-${pad2(dy)}`;
  }

  const cnYmd = CN_YMD_RE.exec(s);
  if (cnYmd?.[1] && cnYmd[2] && cnYmd[3]) {
    const mo = Number(cnYmd[2]);
    const dy = Number(cnYmd[3]);
    if (validMonthDay(mo, dy)) return `${cnYmd[1]}-${pad2(mo)}-${pad2(dy)}`;
  }

  const cnMd = CN_MD_RE.exec(s);
  if (cnMd?.[1] && cnMd[2]) {
    const mo = Number(cnMd[1]);
    const dy = Number(cnMd[2]);
    if (validMonthDay(mo, dy)) return `${yearHint}-${pad2(mo)}-${pad2(dy)}`;
  }

  const slashMd = SLASH_MD_RE.exec(s);
  if (slashMd?.[1] && slashMd[2]) {
    const mo = Number(slashMd[1]);
    const dy = Number(slashMd[2]);
    if (validMonthDay(mo, dy)) return `${yearHint}-${pad2(mo)}-${pad2(dy)}`;
  }

  const dashMd = SHORT_DASH_MD_RE.exec(s);
  if (dashMd?.[1] && dashMd[2]) {
    const mo = Number(dashMd[1]);
    const dy = Number(dashMd[2]);
    if (validMonthDay(mo, dy)) return `${yearHint}-${pad2(mo)}-${pad2(dy)}`;
  }

  return null;
}

export function hasExplicitDate(text: string): boolean {
  return extractDateFromText(text, 2026) !== null;
}

export function extractNormalizedDate(input: {
  title?: string | undefined;
  taskTitle?: string | undefined;
  scheduleDate?: string | null | undefined;
  content?: string | undefined;
  filedAtIso?: string | null | undefined;
}): string {
  const year = fallbackYear(input.scheduleDate, input.filedAtIso);
  const fromTitle = input.title ? extractDateFromText(input.title, year) : null;
  if (fromTitle) return fromTitle;

  const fromTask = input.taskTitle ? extractDateFromText(input.taskTitle, year) : null;
  if (fromTask) return fromTask;

  if (input.scheduleDate) {
    const fromSched = extractDateFromText(input.scheduleDate, year);
    if (fromSched) return fromSched;
  }

  if (input.content) {
    const head = input.content.slice(0, 600);
    const fromContent = extractDateFromText(head, year);
    if (fromContent) return fromContent;
  }

  const iso = (input.filedAtIso ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(iso)) return iso.slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}

export function extractSessionTag(text: string): string {
  const s = text.trim();
  if (!s) return '';
  for (const re of SESSION_PATTERNS) {
    const m = re.exec(s);
    if (m?.[1]) {
      return m[1].replace(/\s+/g, '').replace(/day(\d+)/i, 'Day$1');
    }
  }
  return '';
}

export function extractSceneTag(input: {
  playbookTitle?: string | undefined;
  taskTitle?: string | undefined;
  stepOutputName?: string | undefined;
  category?: string | undefined;
}): string {
  const combined = `${input.playbookTitle ?? ''} ${input.taskTitle ?? ''} ${input.stepOutputName ?? ''} ${input.category ?? ''}`;
  if (/朋友圈/.test(combined)) return '朋友圈';
  if (/直播.{0,6}(?:PPT|大纲|课件|逐页)/i.test(combined)) return '直播PPT';
  if (/直播.{0,6}(?:备课|逐字稿|话术|预热)/.test(combined)) return '直播备课';
  if (/小红书/.test(combined)) return '小红书';
  if (/短视频|视频脚本|口播/.test(combined)) return '短视频';
  if (/群公告|围观群|群通知|社群/.test(combined)) return '社群';
  if (/闲鱼/.test(combined)) return '闲鱼';
  if (/沙龙/.test(combined)) return '线下沙龙';

  const cleanPb = (input.playbookTitle ?? '')
    .replace(/SOP$/i, '')
    .replace(/(?:标准)?流程$/, '')
    .replace(/日更$/, '')
    .trim();
  if (cleanPb && cleanPb !== '临时任务' && cleanPb.length <= 12) return cleanPb;

  const cleanOut = (input.stepOutputName ?? '').trim();
  if (cleanOut && !/^(?:文档|内容|文案定稿|成果)$/.test(cleanOut) && cleanOut.length <= 10) {
    return cleanOut;
  }
  return '';
}

function normalizeForContains(s: string): string {
  return s.replace(/[\s\-_·｜|()（）【】[\]：:]+/g, '').toLowerCase();
}

export interface FileOutputNamingInput {
  rawTitle: string;
  taskTitle?: string | undefined;
  playbookTitle?: string | undefined;
  stepOutputName?: string | undefined;
  category?: string | undefined;
  content?: string | undefined;
  scheduleDate?: string | null | undefined;
  filedAtIso?: string | null | undefined;
}

// 为归档到知识库的任务成果智能补全「日期 + 场景/场次」：
// - 已经带明确日期且不含模糊指代词（本场/今日/文案一等）的标题原样保留，保证幂等且不破坏用户或已有测试的明确标题；
// - 缺日期或含模糊指代词的标题，自动整形为「YYYY-MM-DD｜场景·时段/场次｜核心标题」。
export function formatFiledTaskOutputTitle(input: FileOutputNamingInput): string {
  const raw = input.rawTitle.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!raw) return '任务成果';

  const alreadyHasDate = hasExplicitDate(raw);
  const hasVagueDeictic = VAGUE_DEICTIC_RE.test(raw);
  const hasGenericPrefix = GENERIC_CARD_PREFIX_RE.test(raw);

  if (alreadyHasDate && !hasVagueDeictic && !hasGenericPrefix) {
    return raw.slice(0, 120);
  }

  const dateTag = extractNormalizedDate({
    title: raw,
    taskTitle: input.taskTitle,
    scheduleDate: input.scheduleDate,
    content: input.content,
    filedAtIso: input.filedAtIso,
  });

  const session =
    extractSessionTag(raw) ||
    extractSessionTag(input.taskTitle ?? '') ||
    extractSessionTag((input.content ?? '').slice(0, 600));
  const scene = extractSceneTag({
    playbookTitle: input.playbookTitle,
    taskTitle: input.taskTitle,
    stepOutputName: input.stepOutputName,
    category: input.category,
  });

  let bodyTitle = raw;

  // 提取「建议 14:00 发｜…」里的具体时段，放到场景标签里，确保一天多条朋友圈按时间顺序排齐
  let timeSlot = '';
  const timeMatch = TIME_SLOT_PREFIX_RE.exec(bodyTitle);
  if (timeMatch?.[1]) {
    timeSlot = timeMatch[1];
    bodyTitle = bodyTitle.slice(timeMatch[0].length).trim() || bodyTitle;
  }

  // 把开头的模糊指代词「本场」「本次」「今日」替换为清晰核心词，避免出现「2026-12-08｜行动营Day2｜本场备课素材汇总」
  if (session && /^(?:本场|本次|今日|今天)/.test(bodyTitle)) {
    const stripped = bodyTitle.replace(/^(?:本场|本次|今日|今天)[的\s]*/, '').trim();
    if (stripped.length >= 3) bodyTitle = stripped;
  }

  const bodyNorm = normalizeForContains(bodyTitle);
  const prefixParts: string[] = [];

  if (!alreadyHasDate && dateTag) {
    prefixParts.push(dateTag);
  }

  const contextTokens: string[] = [];
  if (scene) {
    const sceneLabel = timeSlot ? `${scene}·${timeSlot}` : scene;
    if (!bodyNorm.includes(normalizeForContains(scene)) || timeSlot) {
      contextTokens.push(sceneLabel);
    }
  } else if (timeSlot) {
    contextTokens.push(timeSlot);
  }

  if (session && !bodyNorm.includes(normalizeForContains(session))) {
    const alreadyInScene = contextTokens.some((t) =>
      normalizeForContains(t).includes(normalizeForContains(session)),
    );
    if (!alreadyInScene) contextTokens.push(session);
  }

  if (contextTokens.length) {
    prefixParts.push(contextTokens.join('·'));
  }

  if (!prefixParts.length) return bodyTitle.slice(0, 120);
  return `${prefixParts.join('｜')}｜${bodyTitle}`.slice(0, 120);
}

export function isTaskOutputMaterial(doc: { source?: string | null | undefined; taskId?: string | null | undefined }): boolean {
  if (doc.taskId) return true;
  const src = (doc.source ?? '').trim();
  return src.startsWith('任务成果：') || src.startsWith('task-output:');
}

// 诊断单份知识库资料的标题是否存在「缺日期 / 缺场次 / 缺业务场景」的模糊问题
export function detectAmbiguousTitleReason(doc: {
  title: string;
  source?: string | null | undefined;
  taskId?: string | null | undefined;
  category?: string | null | undefined;
}): string | null {
  const title = (doc.title ?? '').trim();
  if (!title) return '缺少标题';
  const dated = hasExplicitDate(title);
  const session = extractSessionTag(title);
  const isOutput = isTaskOutputMaterial(doc);

  if (VAGUE_DEICTIC_RE.test(title) && !dated && !session) {
    return '含「本场/今日/本次」等模糊指代，脱离原任务后看不清是哪一天或哪一场';
  }
  if (GENERIC_CARD_PREFIX_RE.test(title) && !dated) {
    return '缺少发布日期与场景标识，跨天归档容易弄混';
  }
  if (isOutput && !dated && !session) {
    return '任务成果缺少日期与对应场次，后续难以判断归属与时效';
  }
  if (isOutput && !dated && /朋友圈|日更/.test(`${doc.category ?? ''} ${title} ${doc.source ?? ''}`)) {
    return '日更类成果缺少具体日期（YYYY-MM-DD），每天归档容易混淆';
  }
  return null;
}
