// 知识库超大文件（最高 50 MB / 200 万字符）本地结构体检、100% 原文精准切片与预览构建（纯函数，零网络与 Node 依赖）。
import { MAX_CHARS, cleanCategory } from './knowledge';

export const LARGE_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const LARGE_FILE_MAX_CHARS = 2_000_000;
export const MAX_SPLIT_PARTS = 40;

export type LargeFileArchetype = 'wechat_chat' | 'markdown_doc' | 'plain_long_text';

export interface ChatSpeakerSummary {
  name: string;
  count: number;
  chars: number;
}

export interface ChatMonthSummary {
  month: string;
  count: number;
  chars: number;
  lineStart: number;
  lineEnd: number;
}

export interface DocSectionSummary {
  heading: string;
  level: number;
  lineStart: number;
  lineEnd: number;
  charCount: number;
}

export interface FileSegmentSample {
  index: number;
  lineStart: number;
  lineEnd: number;
  chars: number;
  label: string;
  sample: string;
}

export interface LargeFileInspection {
  fileName: string;
  totalChars: number;
  totalLines: number;
  archetype: LargeFileArchetype;
  dateSpan: { start: string; end: string } | null;
  speakers: ChatSpeakerSummary[];
  months: ChatMonthSummary[];
  sections: DocSectionSummary[];
  segments: FileSegmentSample[];
  suggestedPrompts: string[];
}

export type SplitRule =
  | { type: 'line_range'; lineStart: number; lineEnd: number }
  | { type: 'date_range'; startDate: string; endDate: string }
  | { type: 'speakers'; speakers: string[] }
  | { type: 'keywords'; keywords: string[]; contextLines?: number | undefined }
  | {
      type: 'combined';
      lineStart?: number | undefined;
      lineEnd?: number | undefined;
      startDate?: string | undefined;
      endDate?: string | undefined;
      speakers?: string[] | undefined;
      keywords?: string[] | undefined;
    };

export interface SplitSpec {
  id: string;
  title: string;
  category: string;
  reason: string;
  rule: SplitRule;
}

export interface SplitSlicePreview {
  spec: SplitSpec;
  content: string;
  charCount: number;
  itemCount: number;
  lineRange: string;
  headExcerpt: string;
  tailExcerpt: string;
  overCap: boolean;
  empty: boolean;
}

export function normalizeLargeText(raw: string): string {
  const clean = raw.replace(/\u0000/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return clean.length > LARGE_FILE_MAX_CHARS ? clean.slice(0, LARGE_FILE_MAX_CHARS) : clean;
}

interface ParsedChatHeader {
  date?: string | undefined;
  speaker: string;
}

// 识别常见微信导出、企业微信导出、会议逐字稿说话行格式：
// 1) 2026-12-01 14:23(:05) 张三   2) 张三 2026-12-01 14:23(:05)
// 3) [2026-12-01 14:23] 张三:   4) 张三 00:01:23 / 03:23：
const CHAT_RE_DATE_FIRST = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2})\s+\d{1,2}:\d{2}(?::\d{2})?\s+([^\s:：][^:：\n]{0,40})(?:[:：]\s*)?$/;
const CHAT_RE_NAME_FIRST = /^([^\s:：][^:：\n]{0,40})\s+(\d{4}[-/]\d{1,2}[-/]\d{1,2})\s+\d{1,2}:\d{2}(?::\d{2})?(?:[:：]\s*)?$/;
const CHAT_RE_BRACKET = /^\[(\d{4}[-/]\d{1,2}[-/]\d{1,2})\s+\d{1,2}:\d{2}(?::\d{2})?\]\s*([^:：\n]{1,40})[:：]?\s*$/;
const CHAT_RE_TIMECODE = /^([^\s:：][^:：\n]{0,30})\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?[：:]\s*/;

function normDateStr(raw: string): string {
  const parts = raw.replace(/\//g, '-').split('-');
  if (parts.length !== 3) return raw;
  return `${parts[0]}-${parts[1]!.padStart(2, '0')}-${parts[2]!.padStart(2, '0')}`;
}

function parseChatHeader(line: string): ParsedChatHeader | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 140) return null;
  let m = CHAT_RE_DATE_FIRST.exec(trimmed);
  if (m?.[1] && m[2]) return { date: normDateStr(m[1]), speaker: m[2].trim() };
  m = CHAT_RE_NAME_FIRST.exec(trimmed);
  if (m?.[1] && m[2]) return { date: normDateStr(m[2]), speaker: m[1].trim() };
  m = CHAT_RE_BRACKET.exec(trimmed);
  if (m?.[1] && m[2]) return { date: normDateStr(m[1]), speaker: m[2].trim() };
  m = CHAT_RE_TIMECODE.exec(trimmed);
  if (m?.[1]) return { speaker: m[1].trim() };
  return null;
}

const MD_HEADING_RE = /^(#{1,3})\s+(.{1,120})$/;
const CN_CHAPTER_RE = /^第[一二三四五六七八九十百千0-9]{1,6}[章节部分讲篇回]\s*(.*)$/;

function parseHeading(line: string): { level: number; heading: string } | null {
  const trimmed = line.trim();
  const md = MD_HEADING_RE.exec(trimmed);
  if (md?.[1] && md[2]) return { level: md[1].length, heading: md[2].trim() };
  const cn = CN_CHAPTER_RE.exec(trimmed);
  if (cn) return { level: 1, heading: trimmed.slice(0, 80) };
  return null;
}

interface ChatBlock {
  startLine: number; // 1-based
  endLine: number; // 1-based inclusive
  date?: string | undefined;
  speaker?: string | undefined;
  text: string;
}

function extractChatBlocks(lines: string[]): ChatBlock[] {
  const blocks: ChatBlock[] = [];
  let current: { startLine: number; date?: string | undefined; speaker?: string | undefined; buf: string[] } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i]!;
    const header = parseChatHeader(line);
    if (header) {
      if (current) {
        blocks.push({
          startLine: current.startLine,
          endLine: lineNo - 1,
          date: current.date,
          speaker: current.speaker,
          text: current.buf.join('\n'),
        });
      }
      current = { startLine: lineNo, date: header.date, speaker: header.speaker, buf: [line] };
    } else if (current) {
      current.buf.push(line);
    } else if (line.trim()) {
      current = { startLine: lineNo, buf: [line] };
    }
  }
  if (current) {
    blocks.push({
      startLine: current.startLine,
      endLine: lines.length,
      date: current.date,
      speaker: current.speaker,
      text: current.buf.join('\n'),
    });
  }
  return blocks;
}

export function inspectLargeFile(name: string, rawText: string): LargeFileInspection {
  const text = normalizeLargeText(rawText);
  const lines = text.split('\n');
  const totalChars = text.length;
  const totalLines = lines.length;

  const speakerMap = new Map<string, { count: number; chars: number }>();
  const monthMap = new Map<string, { count: number; chars: number; lineStart: number; lineEnd: number }>();
  const sections: DocSectionSummary[] = [];

  let headerHits = 0;
  let minDate = '';
  let maxDate = '';

  const blocks = extractChatBlocks(lines);
  for (const b of blocks) {
    if (b.speaker) {
      headerHits += 1;
      const cur = speakerMap.get(b.speaker) ?? { count: 0, chars: 0 };
      cur.count += 1;
      cur.chars += b.text.length;
      speakerMap.set(b.speaker, cur);
    }
    if (b.date) {
      if (!minDate || b.date < minDate) minDate = b.date;
      if (!maxDate || b.date > maxDate) maxDate = b.date;
      const ym = b.date.slice(0, 7);
      const m = monthMap.get(ym) ?? { count: 0, chars: 0, lineStart: b.startLine, lineEnd: b.endLine };
      m.count += 1;
      m.chars += b.text.length;
      m.lineStart = Math.min(m.lineStart, b.startLine);
      m.lineEnd = Math.max(m.lineEnd, b.endLine);
      monthMap.set(ym, m);
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const h = parseHeading(lines[i]!);
    if (h) {
      if (sections.length > 0) {
        const prev = sections[sections.length - 1]!;
        prev.lineEnd = i;
        prev.charCount = lines.slice(prev.lineStart - 1, prev.lineEnd).join('\n').length;
      }
      sections.push({
        heading: h.heading,
        level: h.level,
        lineStart: i + 1,
        lineEnd: totalLines,
        charCount: 0,
      });
    }
  }
  if (sections.length > 0) {
    const last = sections[sections.length - 1]!;
    last.lineEnd = totalLines;
    last.charCount = lines.slice(last.lineStart - 1, last.lineEnd).join('\n').length;
  }

  const archetype: LargeFileArchetype =
    headerHits >= 4 && speakerMap.size >= 1
      ? 'wechat_chat'
      : sections.length >= 2
        ? 'markdown_doc'
        : 'plain_long_text';

  const speakers: ChatSpeakerSummary[] = [...speakerMap.entries()]
    .map(([sName, stat]) => ({ name: sName, count: stat.count, chars: stat.chars }))
    .sort((a, b) => b.count - a.count || b.chars - a.chars)
    .slice(0, 30);

  const months: ChatMonthSummary[] = [...monthMap.entries()]
    .map(([month, stat]) => ({ month, ...stat }))
    .sort((a, b) => a.month.localeCompare(b.month));

  // 生成最多 16 段均匀结构索引样本，供 AI 在低 token 下规划边界。
  const segCount = Math.min(16, Math.max(1, Math.ceil(totalLines / Math.max(1, Math.floor(totalLines / 16)))));
  const step = Math.max(1, Math.ceil(totalLines / segCount));
  const segments: FileSegmentSample[] = [];
  for (let start = 1, idx = 1; start <= totalLines && segments.length < 16; start += step, idx += 1) {
    const end = Math.min(totalLines, start + step - 1);
    const segText = lines.slice(start - 1, end).join('\n');
    const secHit = sections.find((s) => s.lineStart >= start && s.lineStart <= end);
    const monthHit = months.find((m) => m.lineStart <= end && m.lineEnd >= start);
    const label = secHit?.heading ?? (monthHit ? `${monthHit.month} 对话` : `第 ${start}–${end} 行`);
    segments.push({
      index: idx,
      lineStart: start,
      lineEnd: end,
      chars: segText.length,
      label,
      sample: segText.trim().slice(0, 200),
    });
  }

  const suggestedPrompts =
    archetype === 'wechat_chat'
      ? [
          '按月份拆成独立文件',
          '按主要联系人拆，每人一份完整聊天记录',
          '只把有报价、异议处理、成交结果的沟通拆出来',
          '提炼成客户常见顾虑 Q&A',
        ]
      : archetype === 'markdown_doc'
        ? ['按文档一二级章节拆', '把超过 4 万字的章节再细分', '按 3 万字左右均匀切成连续分段']
        : ['按 3 万字左右均匀切成连续分段', '按核心话题主题自动切分', '提炼出可直接复用的方法要点'];

  return {
    fileName: name,
    totalChars,
    totalLines,
    archetype,
    dateSpan: minDate && maxDate ? { start: minDate, end: maxDate } : null,
    speakers,
    months,
    sections: sections.slice(0, 60),
    segments,
    suggestedPrompts,
  };
}

export function sliceVerbatim(
  rawText: string,
  rule: SplitRule,
): { content: string; itemCount: number; lineRange: string } {
  const text = normalizeLargeText(rawText);
  const lines = text.split('\n');
  const clamp = (n: number) => Math.max(1, Math.min(lines.length, Math.round(n)));

  if (rule.type === 'line_range') {
    const s = clamp(rule.lineStart);
    const e = Math.max(s, clamp(rule.lineEnd));
    const sliced = lines.slice(s - 1, e).join('\n');
    return {
      content: sliced,
      itemCount: e - s + 1,
      lineRange: `${s}-${e}`,
    };
  }

  const blocks = extractChatBlocks(lines);
  const useLineBlocks = blocks.length >= 2;
  const units: ChatBlock[] = useLineBlocks
    ? blocks
    : lines.map((l, idx) => ({ startLine: idx + 1, endLine: idx + 1, text: l }));

  const normKws = (rule.type === 'keywords' || rule.type === 'combined' ? (rule.keywords ?? []) : [])
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  const speakerSet = new Set(
    (rule.type === 'speakers' || rule.type === 'combined' ? (rule.speakers ?? []) : [])
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const startDate = rule.type === 'date_range' ? rule.startDate : rule.type === 'combined' ? rule.startDate : undefined;
  const endDate = rule.type === 'date_range' ? rule.endDate : rule.type === 'combined' ? rule.endDate : undefined;
  const minLine = rule.type === 'combined' && rule.lineStart ? clamp(rule.lineStart) : 1;
  const maxLine = rule.type === 'combined' && rule.lineEnd ? clamp(rule.lineEnd) : lines.length;
  const ctx = rule.type === 'keywords' ? Math.max(0, Math.min(10, rule.contextLines ?? 0)) : 0;

  const pickedIdx = new Set<number>();
  for (let i = 0; i < units.length; i += 1) {
    const u = units[i]!;
    if (u.endLine < minLine || u.startLine > maxLine) continue;
    if (startDate && (!u.date || u.date < startDate)) continue;
    if (endDate && (!u.date || u.date > endDate)) continue;
    if (speakerSet.size > 0 && (!u.speaker || !speakerSet.has(u.speaker.toLowerCase()))) continue;
    if (normKws.length > 0) {
      const low = u.text.toLowerCase();
      if (!normKws.some((k) => low.includes(k))) continue;
    }
    const from = Math.max(0, i - ctx);
    const to = Math.min(units.length - 1, i + ctx);
    for (let j = from; j <= to; j += 1) pickedIdx.add(j);
  }

  const ordered = [...pickedIdx].sort((a, b) => a - b).map((idx) => units[idx]!);
  if (!ordered.length) return { content: '', itemCount: 0, lineRange: '' };
  const firstLine = ordered[0]!.startLine;
  const lastLine = ordered[ordered.length - 1]!.endLine;
  return {
    content: ordered.map((u) => u.text).join('\n'),
    itemCount: ordered.length,
    lineRange: `${firstLine}-${lastLine}`,
  };
}

export function buildDeterministicPlan(
  inspection: LargeFileInspection,
  preset: 'by_month' | 'by_speaker' | 'by_section' | 'even_chunks',
  baseCategory = '客户资料',
): SplitSpec[] {
  const cat = cleanCategory(baseCategory) || '其他';
  const stem = inspection.fileName.replace(/\.[^.]+$/, '').slice(0, 40) || '长文件';

  if (preset === 'by_month' && inspection.months.length > 0) {
    return inspection.months.slice(0, MAX_SPLIT_PARTS).map((m, idx) => ({
      id: `month-${idx + 1}`,
      title: `【聊天记录】${stem}（${m.month}）`.slice(0, 120),
      category: cat,
      reason: `按月切分 ${m.month}（约 ${m.count} 条发言）`,
      rule: { type: 'date_range', startDate: `${m.month}-01`, endDate: `${m.month}-31` },
    }));
  }

  if (preset === 'by_speaker' && inspection.speakers.length > 0) {
    return inspection.speakers.slice(0, MAX_SPLIT_PARTS).map((sp, idx) => ({
      id: `speaker-${idx + 1}`,
      title: `【客户沟通】${sp.name} · ${stem}`.slice(0, 120),
      category: cat,
      reason: `按说话人「${sp.name}」提取（${sp.count} 条发言）`,
      rule: { type: 'speakers', speakers: [sp.name] },
    }));
  }

  if (preset === 'by_section' && inspection.sections.length > 0) {
    return inspection.sections.slice(0, MAX_SPLIT_PARTS).map((sec, idx) => ({
      id: `sec-${idx + 1}`,
      title: `${sec.heading}`.slice(0, 120),
      category: cleanCategory(baseCategory) || '流程方法',
      reason: `按原文第 ${sec.lineStart}–${sec.lineEnd} 行章节切分`,
      rule: { type: 'line_range', lineStart: sec.lineStart, lineEnd: sec.lineEnd },
    }));
  }

  // even_chunks：按每段目标 <= 35,000 字均匀划行区间
  const segs = inspection.segments;
  const specs: SplitSpec[] = [];
  let curStart = 1;
  let curEnd = 1;
  let curChars = 0;
  const target = 35_000;
  for (const s of segs) {
    if (curChars > 0 && curChars + s.chars > target) {
      specs.push({
        id: `chunk-${specs.length + 1}`,
        title: `${stem}（第 ${specs.length + 1} 段）`.slice(0, 120),
        category: cat,
        reason: `连续片段 第 ${curStart}–${curEnd} 行`,
        rule: { type: 'line_range', lineStart: curStart, lineEnd: curEnd },
      });
      curStart = s.lineStart;
      curEnd = s.lineEnd;
      curChars = s.chars;
    } else {
      curEnd = s.lineEnd;
      curChars += s.chars;
    }
  }
  if (curChars > 0 || specs.length === 0) {
    specs.push({
      id: `chunk-${specs.length + 1}`,
      title: `${stem}（第 ${specs.length + 1} 段）`.slice(0, 120),
      category: cat,
      reason: `连续片段 第 ${curStart}–${inspection.totalLines} 行`,
      rule: { type: 'line_range', lineStart: curStart, lineEnd: inspection.totalLines },
    });
  }
  return specs.slice(0, MAX_SPLIT_PARTS);
}

// 当某张预览卡超过 4 万字上限时，在段落/行边界自动再细分成多个不超过 maxChars 的子片段。
export function subdivideSpecByChars(rawText: string, spec: SplitSpec, maxChars = 35_000): SplitSpec[] {
  const sliced = sliceVerbatim(rawText, spec.rule);
  if (!sliced.content || sliced.content.length <= maxChars) return [spec];

  const baseStart =
    spec.rule.type === 'line_range'
      ? Math.max(1, spec.rule.lineStart)
      : Number(sliced.lineRange.split('-')[0] || 1);

  const sliceLines = sliced.content.split('\n');
  const out: SplitSpec[] = [];
  let startIdx = 0;
  let chars = 0;

  for (let i = 0; i < sliceLines.length; i += 1) {
    const lineLen = sliceLines[i]!.length + 1;
    if (chars > 0 && chars + lineLen > maxChars) {
      const partNo = out.length + 1;
      const absStart = baseStart + startIdx;
      const absEnd = baseStart + i - 1;
      out.push({
        id: `${spec.id}-p${partNo}`,
        title: `${spec.title}（${partNo}）`.slice(0, 120),
        category: spec.category,
        reason: `${spec.reason} · 第 ${partNo} 部分`,
        rule:
          spec.rule.type === 'line_range'
            ? { type: 'line_range', lineStart: absStart, lineEnd: absEnd }
            : { type: 'combined', ...(spec.rule.type === 'date_range' ? { startDate: spec.rule.startDate, endDate: spec.rule.endDate } : {}), ...(spec.rule.type === 'speakers' ? { speakers: spec.rule.speakers } : {}), lineStart: absStart, lineEnd: absEnd },
      });
      startIdx = i;
      chars = lineLen;
    } else {
      chars += lineLen;
    }
  }
  if (startIdx < sliceLines.length) {
    const partNo = out.length + 1;
    const absStart = baseStart + startIdx;
    const absEnd = baseStart + sliceLines.length - 1;
    out.push({
      id: `${spec.id}-p${partNo}`,
      title: `${spec.title}（${partNo}）`.slice(0, 120),
      category: spec.category,
      reason: `${spec.reason} · 第 ${partNo} 部分`,
      rule:
        spec.rule.type === 'line_range'
          ? { type: 'line_range', lineStart: absStart, lineEnd: absEnd }
          : { type: 'combined', ...(spec.rule.type === 'date_range' ? { startDate: spec.rule.startDate, endDate: spec.rule.endDate } : {}), ...(spec.rule.type === 'speakers' ? { speakers: spec.rule.speakers } : {}), lineStart: absStart, lineEnd: absEnd },
    });
  }
  return out;
}

export function buildSplitPreviews(rawText: string, specs: SplitSpec[]): SplitSlicePreview[] {
  return specs.slice(0, MAX_SPLIT_PARTS).map((spec) => {
    const res = sliceVerbatim(rawText, spec.rule);
    const trimmed = res.content.trim();
    return {
      spec,
      content: res.content,
      charCount: res.content.length,
      itemCount: res.itemCount,
      lineRange: res.lineRange,
      headExcerpt: trimmed.slice(0, 160),
      tailExcerpt: trimmed.length > 180 ? trimmed.slice(-120) : '',
      overCap: res.content.length > MAX_CHARS,
      empty: !trimmed,
    };
  });
}

export function formatProvenanceNote(originName: string, lineRange: string, mode: 'verbatim' | 'distill'): string {
  const tag = mode === 'verbatim' ? '原文精准切片' : 'AI 提炼整理';
  return `> 出处：《${originName}》${lineRange ? `第 ${lineRange} 行` : ''}（${tag}）`;
}
