import { INDEX_DIR, INDEX_NAME, MAX_CHARS, isReadable } from './knowledge';

// 压缩包导入的纯规则：哪些文件收、哪些跳过、为什么。压缩包在浏览器里解开，只保存文字。
export const ZIP_MAX_BYTES = 50 * 1024 * 1024; // 压缩包本身
export const ZIP_MAX_UNPACKED = 200 * 1024 * 1024; // 解开后总大小
export const ZIP_MAX_ENTRIES = 2000; // 解开后文件个数
export const ZIP_MAX_FILE = 2 * 1024 * 1024; // 单个文字文件
export const ZIP_LIMITS_TEXT = '压缩包不超过 50 MB；解开后不超过 200 MB、2000 个文件；单个文字文件不超过 2 MB';

export interface ZipEntry { name: string; size: number }
export interface ZipPlan { root: string; accept: { name: string; path: string }[]; index: string | null; skipped: { path: string; reason: string }[]; error: string | null }

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
export function checkZipFile(name: string, size: number): string | null {
  if (!/\.zip$/i.test(name)) return '请选择 .zip 压缩包（rar、7z 请先另存为 zip）';
  if (size > ZIP_MAX_BYTES) return `这个压缩包有 ${mb(size)}，超过 50 MB 的上限，请分成几个再传`;
  if (size === 0) return '这个压缩包是空的';
  return null;
}

const hidden = (path: string) => path.split('/').some((p) => p.startsWith('.') || p === '__MACOSX' || p === 'node_modules');
const unsafe = (path: string) => path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..');

export function planZip(zipName: string, entries: ZipEntry[]): ZipPlan {
  const root = zipName.replace(/\.zip$/i, '').slice(0, 120) || '压缩包';
  const files = entries.map((e) => ({ ...e, name: e.name.replace(/\\/g, '/') })).filter((e) => !e.name.endsWith('/'));
  const none = (error: string): ZipPlan => ({ root, accept: [], index: null, skipped: [], error });
  if (!files.length) return none('压缩包里没有文件');
  if (files.length > ZIP_MAX_ENTRIES) return none(`压缩包里有 ${files.length} 个文件，超过 2000 个的上限，请分成几个再传`);
  const total = files.reduce((n, e) => n + e.size, 0);
  if (total > ZIP_MAX_UNPACKED) return none(`解开后有 ${mb(total)}，超过 200 MB 的上限，请分成几个再传`);
  // 整个压缩包只包着一个文件夹时，去掉这一层，路径从文件夹里面算起。
  const tops = new Set(files.filter((e) => !hidden(e.name)).map((e) => e.name.split('/')[0]));
  const strip = tops.size === 1 && files.every((e) => hidden(e.name) || e.name.includes('/')) ? `${[...tops][0]}/` : '';
  const rel = (name: string) => (strip && name.startsWith(strip) ? name.slice(strip.length) : name);
  const plan: ZipPlan = { root, accept: [], index: null, skipped: [], error: null };
  for (const e of files) {
    const path = rel(e.name);
    if (unsafe(e.name)) { plan.skipped.push({ path, reason: '路径不正常' }); continue; }
    if (path === `${INDEX_DIR}/${INDEX_NAME}`) { plan.index = e.name; continue; }
    if (hidden(e.name)) continue; // 系统自动生成的隐藏文件，不算在“跳过”里
    if (!isReadable(e.name)) { plan.skipped.push({ path, reason: '不是文字文件（目前只收 .md .txt .csv .json .html）' }); continue; }
    if (e.size === 0) { plan.skipped.push({ path, reason: '空文件' }); continue; }
    if (e.size > ZIP_MAX_FILE) { plan.skipped.push({ path, reason: `超过 2 MB（${mb(e.size)}）` }); continue; }
    plan.accept.push({ name: e.name, path: path.slice(0, 500) });
  }
  plan.accept.sort((a, b) => a.path.localeCompare(b.path, 'zh'));
  return plan;
}

// 超过单份可保存长度的文件只收开头，要如实告诉用户。
export const isTruncated = (text: string) => text.length > MAX_CHARS;
