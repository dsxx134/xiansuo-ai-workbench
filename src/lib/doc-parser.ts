// 浏览器与服务端通用的纯 JS 多格式文档解析器：
// 支持纯文本(.md/.txt/.csv/.json)、HTML(.html/.htm)、PDF(.pdf)、Word(.docx)、PPT(.pptx)、Excel(.xlsx)；
// 绝不保存原始二进制文件，只提取干净纯文字；不依赖任何原生 C++ Addon 或外网 CDN。
import { strFromU8, unzipSync } from 'fflate';
import { Parser as HtmlParser } from 'htmlparser2';
import readXlsxFile from 'read-excel-file/universal-single-thread';
import { Parser as XmlParser } from 'saxen';
import {
  LEGACY_OFFICE_HINT,
  MAX_CHARS,
  isHtmlFile,
  isImageFileName,
  isLegacyOfficeFile,
  isOfficeFile,
  isTextFile,
} from './knowledge';

export type DocFormat = 'text' | 'html' | 'pdf' | 'docx' | 'pptx' | 'xlsx';

export type ParsedDocResult =
  | {
      kind: 'ok';
      text: string;
      format: DocFormat;
      pages?: number | undefined;
      totalChars: number;
      overCap: boolean;
    }
  | { kind: 'legacy'; message: string }
  | { kind: 'scanned_pdf'; pages: number; message: string }
  | { kind: 'image' }
  | { kind: 'unsupported'; message: string }
  | { kind: 'empty'; message: string };

const stripNull = (text: string) => text.replace(/\u0000/g, '');

export function normalizeExtractedText(raw: string): string {
  return stripNull(raw)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function decodeTextBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try { return stripNull(new TextDecoder('utf-16le').decode(bytes.subarray(2))); } catch { /* 退回 UTF-8 */ }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try { return stripNull(new TextDecoder('utf-16be').decode(bytes.subarray(2))); } catch { /* 退回 UTF-8 */ }
  }
  try { return stripNull(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch {
    try { return stripNull(new TextDecoder('gbk').decode(bytes)); }
    catch { return stripNull(new TextDecoder().decode(bytes)); }
  }
}

const HTML_SKIP = new Set(['script', 'style', 'noscript', 'svg', 'template']);
const HTML_BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'div', 'dl', 'dt',
  'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr',
  'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tr', 'ul',
]);

export function parseHtmlText(html: string): string {
  const parts: string[] = [];
  let skipDepth = 0;
  let inCellRow = false;

  const parser = new HtmlParser(
    {
      onopentag(name) {
        const tag = name.toLowerCase();
        if (HTML_SKIP.has(tag)) {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0) return;
        if (tag === 'tr') inCellRow = false;
        if (tag === 'td' || tag === 'th') {
          if (inCellRow) parts.push(' | ');
          inCellRow = true;
          return;
        }
        if (HTML_BLOCK.has(tag)) parts.push('\n');
      },
      ontext(text) {
        if (skipDepth > 0) return;
        const clean = text.replace(/[ \t\r\n]+/g, ' ');
        if (clean === ' ' && parts[parts.length - 1]?.endsWith('\n')) return;
        parts.push(clean);
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (HTML_SKIP.has(tag)) {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth > 0) return;
        if (HTML_BLOCK.has(tag)) parts.push('\n');
      },
    },
    { decodeEntities: true },
  );
  parser.write(stripNull(html));
  parser.end();
  return normalizeExtractedText(parts.join(''));
}

const localTagName = (tag: string): string => {
  const i = tag.indexOf(':');
  return i >= 0 ? tag.slice(i + 1) : tag;
};

function extractOoxmlText(xml: string): string {
  const parts: string[] = [];
  let inText = false;
  let cellDepth = 0;
  let cellStarted = false;
  let cellHasPara = false;

  const parser = new XmlParser();
  parser
    .on('openTag', (name) => {
      const local = localTagName(name);
      if (local === 't') inText = true;
      else if (local === 'tab') parts.push('\t');
      else if (local === 'br' || local === 'cr') parts.push('\n');
      else if (local === 'tr') cellStarted = false;
      else if (local === 'tc') {
        cellDepth += 1;
        cellHasPara = false;
        if (cellStarted) parts.push(' | ');
        cellStarted = true;
      } else if (local === 'p' && cellDepth > 0) {
        if (cellHasPara) parts.push(' ');
        cellHasPara = true;
      }
    })
    .on('text', (value, decode) => {
      if (inText) parts.push(decode(value));
    })
    .on('closeTag', (name) => {
      const local = localTagName(name);
      if (local === 't') inText = false;
      else if (local === 'tc') cellDepth = Math.max(0, cellDepth - 1);
      else if (local === 'p') {
        if (cellDepth === 0) parts.push('\n');
      } else if (local === 'tr') parts.push('\n');
    })
    .on('error', () => {
      // OOXML 局部注释或非法转义字符尽量容错继续。
    });
  parser.parse(xml);
  return normalizeExtractedText(parts.join(''));
}

function safeUnzip(bytes: Uint8Array, label: string): Record<string, Uint8Array> {
  try {
    return unzipSync(bytes);
  } catch {
    throw new Error(`这个 ${label} 文件打不开，可能已损坏或设置了打开密码`);
  }
}

export function parseDocxBytes(bytes: Uint8Array): string {
  const entries = safeUnzip(bytes, 'Word (.docx)');
  const docBytes = entries['word/document.xml'];
  if (!docBytes) throw new Error('这份 .docx 文件缺少正文结构，可能不是标准的 Word 文档');

  const chunks: string[] = [];
  const mainText = extractOoxmlText(strFromU8(docBytes));
  if (mainText) chunks.push(mainText);

  for (const [key, sectionName] of [
    ['word/footnotes.xml', '脚注'],
    ['word/comments.xml', '批注'],
  ] as const) {
    const extra = entries[key];
    if (!extra) continue;
    const text = extractOoxmlText(strFromU8(extra));
    if (text) chunks.push(`[${sectionName}]\n${text}`);
  }
  return normalizeExtractedText(chunks.join('\n\n'));
}

function findLinkedNotesEntry(entries: Record<string, Uint8Array>, slideNum: number): string | null {
  const relsBytes = entries[`ppt/slides/_rels/slide${slideNum}.xml.rels`];
  if (relsBytes) {
    const relsXml = strFromU8(relsBytes);
    const m = /Target="([^"]*notesSlide\d+\.xml)"/i.exec(relsXml);
    if (m?.[1]) {
      const cleaned = m[1].replace(/^(\.\.\/)+/, 'ppt/').replace(/^\/+/, '');
      if (entries[cleaned]) return cleaned;
    }
  }
  const direct = `ppt/notesSlides/notesSlide${slideNum}.xml`;
  return entries[direct] ? direct : null;
}

export function parsePptxBytes(bytes: Uint8Array): string {
  const entries = safeUnzip(bytes, 'PPT (.pptx)');
  const slideEntries = Object.keys(entries)
    .map((key) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(key);
      return m ? { num: Number(m[1]), key } : null;
    })
    .filter((x): x is { num: number; key: string } => x !== null)
    .sort((a, b) => a.num - b.num);

  if (!slideEntries.length) {
    throw new Error('这份 .pptx 文件里没有找到幻灯片内容');
  }

  const pages: string[] = [];
  for (const slide of slideEntries) {
    const slideBytes = entries[slide.key];
    if (!slideBytes) continue;
    const body = extractOoxmlText(strFromU8(slideBytes));
    const notesKey = findLinkedNotesEntry(entries, slide.num);
    const notes = notesKey && entries[notesKey] ? extractOoxmlText(strFromU8(entries[notesKey]!)) : '';
    if (!body && !notes) continue;
    const lines = [`【第 ${slide.num} 页】`];
    if (body) lines.push(body);
    if (notes) lines.push(`[演讲者备注]\n${notes}`);
    pages.push(lines.join('\n'));
  }
  return normalizeExtractedText(pages.join('\n\n'));
}

function formatCellValue(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) return Number.isNaN(cell.getTime()) ? '' : cell.toISOString().slice(0, 10);
  return String(cell).replace(/\s+/g, ' ').trim();
}

export async function parseXlsxBytes(bytes: Uint8Array): Promise<string> {
  let sheets;
  try {
    sheets = await readXlsxFile(new Uint8Array(bytes));
  } catch {
    throw new Error('这份 Excel (.xlsx) 表格打不开，可能已损坏或设了打开密码');
  }
  const sections: string[] = [];
  for (const s of sheets) {
    const rows = s.data
      .map((row) => row.map(formatCellValue))
      .filter((cells) => cells.some(Boolean))
      .map((cells) => cells.join(' | '));
    if (!rows.length) continue;
    sections.push(`## 工作表：${s.sheet}\n${rows.join('\n')}`);
  }
  return normalizeExtractedText(sections.join('\n\n'));
}

export async function parsePdfBytes(
  bytes: Uint8Array,
  opts?: { cMapUrl?: string },
): Promise<{ text: string; pages: number; likelyScanned: boolean }> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const cMapUrl = opts?.cMapUrl ?? (typeof window !== 'undefined' && window.location?.origin ? `${window.location.origin}/cmaps/` : undefined);

  let proxy;
  try {
    proxy = await getDocumentProxy(new Uint8Array(bytes), {
      ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
    } as Record<string, unknown>);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (/password/i.test(msg)) {
      throw new Error('这份 PDF 设了打开密码，请先解除密码后再上传');
    }
    throw new Error('这份 PDF 暂时读不出来，可能文件已损坏');
  }

  try {
    const extracted = await extractText(proxy, { mergePages: false });
    const pageTexts = extracted.text.map((p) => normalizeExtractedText(p));
    const joined = normalizeExtractedText(
      pageTexts
        .map((p, idx) => (p ? `【第 ${idx + 1} 页】\n${p}` : ''))
        .filter(Boolean)
        .join('\n\n'),
    );
    const nonSpaceChars = joined.replace(/【第 \d+ 页】|\s+/g, '').length;
    const likelyScanned = extracted.totalPages > 0 && nonSpaceChars < 12;
    return { text: joined, pages: extracted.totalPages, likelyScanned };
  } finally {
    const closable = proxy as { destroy?: () => Promise<void> | void; cleanup?: () => Promise<void> | void };
    await Promise.resolve(closable.destroy?.() ?? closable.cleanup?.()).catch(() => undefined);
  }
}

export async function parseDocumentBytes(
  name: string,
  bytes: Uint8Array,
  opts?: { cMapUrl?: string },
): Promise<ParsedDocResult> {
  if (isImageFileName(name)) return { kind: 'image' };
  if (isLegacyOfficeFile(name)) return { kind: 'legacy', message: LEGACY_OFFICE_HINT };

  if (!bytes.length) {
    return { kind: 'empty', message: '这个文件是空的，没有读到内容' };
  }

  const lower = name.toLowerCase();
  if (isTextFile(lower)) {
    const text = normalizeExtractedText(decodeTextBytes(bytes));
    if (!text) return { kind: 'empty', message: '这个文件里没有读到文字' };
    return { kind: 'ok', text, format: 'text', totalChars: text.length, overCap: text.length > MAX_CHARS };
  }
  if (isHtmlFile(lower)) {
    const text = parseHtmlText(decodeTextBytes(bytes));
    if (!text) return { kind: 'empty', message: '这份网页（HTML）里没有读到正文文字' };
    return { kind: 'ok', text, format: 'html', totalChars: text.length, overCap: text.length > MAX_CHARS };
  }
  if (!isOfficeFile(lower)) {
    return {
      kind: 'unsupported',
      message: '暂不支持这种格式，请上传 PNG/JPG 图片或 HTML、PDF、Word(.docx)、PPT(.pptx)、Excel(.xlsx)、MD/TXT 文档',
    };
  }

  if (lower.endsWith('.docx')) {
    const text = parseDocxBytes(bytes);
    if (!text) return { kind: 'empty', message: '这份 Word 文档里没有读到文字内容' };
    return { kind: 'ok', text, format: 'docx', totalChars: text.length, overCap: text.length > MAX_CHARS };
  }
  if (lower.endsWith('.pptx')) {
    const text = parsePptxBytes(bytes);
    if (!text) return { kind: 'empty', message: '这份 PPT 里没有读到文字内容（可能全是图片）' };
    return { kind: 'ok', text, format: 'pptx', totalChars: text.length, overCap: text.length > MAX_CHARS };
  }
  if (lower.endsWith('.xlsx')) {
    const text = await parseXlsxBytes(bytes);
    if (!text) return { kind: 'empty', message: '这份 Excel 表格里没有读到有效单元格内容' };
    return { kind: 'ok', text, format: 'xlsx', totalChars: text.length, overCap: text.length > MAX_CHARS };
  }
  if (lower.endsWith('.pdf')) {
    const pdf = await parsePdfBytes(bytes, opts);
    if (pdf.likelyScanned) {
      return {
        kind: 'scanned_pdf',
        pages: pdf.pages,
        message: `这份 PDF（共 ${pdf.pages} 页）似乎是图片扫描件，直接抽不出文字。建议截图保存为 PNG 后上传，即可自动走 AI 识图 / 本机 OCR 读取`,
      };
    }
    if (!pdf.text) return { kind: 'empty', message: '这份 PDF 里没有读到文字内容' };
    return {
      kind: 'ok',
      text: pdf.text,
      format: 'pdf',
      pages: pdf.pages,
      totalChars: pdf.text.length,
      overCap: pdf.text.length > MAX_CHARS,
    };
  }
  return { kind: 'unsupported', message: '暂不支持这种文件格式' };
}
