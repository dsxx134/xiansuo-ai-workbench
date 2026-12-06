import { INDEX_DIR, INDEX_NAME, MAX_CHARS, MAX_FILES, isReadable, makeIndex, readIndex, type KnowledgeIndex } from './knowledge';
import { checkZipFile, isTruncated, planZip, type ZipEntry } from './zip-import';

// 本地工作区：让用户选一个本地文件夹，读其中的文字文件和索引文件。只在浏览器里运行。
export interface LocalFile { path: string; title: string; content: string; category: string }
export interface OpenedWorkspace { name: string; files: LocalFile[]; skipped: number; hadIndex: boolean; writable: boolean }

interface FileH { kind: 'file'; name: string; getFile(): Promise<File>; createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }> }
interface DirH { kind: 'directory'; name: string; values(): AsyncIterable<FileH | DirH>; getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirH>; getFileHandle(name: string, o?: { create?: boolean }): Promise<FileH> }
type Picker = (o?: { mode?: 'read' | 'readwrite' }) => Promise<DirH>;

let handle: DirH | null = null; // 只在这次打开页面期间有效
const SKIP = new Set(['node_modules', '.git', '.obsidian', '.trash']);
const titleOf = (path: string) => (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '').slice(0, 120) || '未命名';

async function toFiles(entries: { path: string; file: File }[], index: Record<string, string>): Promise<{ files: LocalFile[]; skipped: number }> {
  const readable = entries.filter((e) => isReadable(e.file.name) && e.file.size <= 400_000 && e.file.size > 0).sort((a, b) => a.path.localeCompare(b.path, 'zh'));
  const picked = readable.slice(0, MAX_FILES);
  const files: LocalFile[] = [];
  for (const e of picked) {
    const content = (await e.file.text()).trim().slice(0, MAX_CHARS);
    if (content) files.push({ path: e.path.slice(0, 500), title: titleOf(e.path), content, category: index[e.path] ?? '' });
  }
  return { files, skipped: entries.length - files.length };
}

async function walk(dir: DirH, prefix: string, out: { path: string; file: File }[]) {
  for await (const entry of dir.values()) {
    if (out.length > 5000) return;
    if (entry.kind === 'directory') { if (!entry.name.startsWith('.') && !SKIP.has(entry.name)) await walk(entry, `${prefix}${entry.name}/`, out); }
    else if (!entry.name.startsWith('.')) out.push({ path: `${prefix}${entry.name}`, file: await entry.getFile() });
  }
}

// 用浏览器的“打开文件夹”能力打开工作区。当前环境不支持时返回 null，由页面改用普通的选择文件夹。
export async function openWorkspace(): Promise<OpenedWorkspace | null> {
  const picker = (window as unknown as { showDirectoryPicker?: Picker }).showDirectoryPicker;
  if (!picker) return null;
  let dir: DirH;
  try { dir = await picker({ mode: 'readwrite' }); }
  catch (e) { if (e instanceof DOMException && e.name === 'AbortError') throw new Error('没有选择文件夹'); return null; }
  handle = dir;
  let index: Record<string, string> = {}; let hadIndex = false;
  try { const f = await (await (await dir.getDirectoryHandle(INDEX_DIR)).getFileHandle(INDEX_NAME)).getFile(); index = readIndex(await f.text()); hadIndex = true; } catch { /* 还没有索引文件 */ }
  const entries: { path: string; file: File }[] = [];
  await walk(dir, '', entries);
  return { name: dir.name, ...(await toFiles(entries, index)), hadIndex, writable: true };
}

// 普通的选择文件夹：只能读，不能把索引写回本地。
export async function openFromInput(list: FileList): Promise<OpenedWorkspace> {
  handle = null;
  const all = Array.from(list).map((file) => { const parts = file.webkitRelativePath.split('/'); return { root: parts[0] ?? '', path: parts.slice(1).join('/') || file.name, file }; });
  const indexEntry = all.find((e) => e.path === `${INDEX_DIR}/${INDEX_NAME}`);
  const index = indexEntry ? readIndex(await indexEntry.file.text()) : {};
  const entries = all.filter((e) => !e.path.split('/').some((p) => p.startsWith('.') || SKIP.has(p)));
  return { name: all[0]?.root || '本地文件夹', ...(await toFiles(entries, index)), hadIndex: !!indexEntry, writable: false };
}

// 压缩包：在浏览器里解开，只取文字文件；压缩包本身不上传。
export interface ZipReport { total: number; skipped: { path: string; reason: string }[]; truncated: string[] }
function decode(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { try { return new TextDecoder('gbk').decode(bytes); } catch { return new TextDecoder().decode(bytes); } }
}
// 有些压缩软件用本地编码存中文文件名，解出来是乱码；这里把它还原。
function fixName(name: string): string {
  let high = false;
  for (let i = 0; i < name.length; i += 1) { const c = name.charCodeAt(i); if (c > 255) return name; if (c > 127) high = true; }
  return high ? decode(Uint8Array.from(name, (ch) => ch.charCodeAt(0))) : name;
}
export async function openFromZip(file: File): Promise<{ ws: OpenedWorkspace; report: ZipReport }> {
  const bad = checkZipFile(file.name, file.size);
  if (bad) throw new Error(bad);
  const { unzip } = await import('fflate');
  const data = new Uint8Array(await file.arrayBuffer());
  const read = (filter: (f: { name: string; originalSize: number }) => boolean) => new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(data, { filter }, (error, out) => (error ? reject(new Error('这个压缩包打不开，可能已损坏或设了密码')) : resolve(out)));
  });
  const entries: (ZipEntry & { raw: string })[] = [];
  await read((f) => { entries.push({ raw: f.name, name: fixName(f.name), size: f.originalSize }); return false; });
  const plan = planZip(file.name, entries);
  if (plan.error) throw new Error(plan.error);
  const rawOf = new Map(entries.map((e) => [e.name.replace(/\\/g, '/'), e.raw]));
  const wanted = new Set([...plan.accept.map((a) => rawOf.get(a.name)), plan.index ? rawOf.get(plan.index) : undefined]);
  const out = await read((f) => wanted.has(f.name));
  const indexBytes = plan.index ? out[rawOf.get(plan.index) ?? ''] : undefined;
  const index = indexBytes ? readIndex(decode(indexBytes)) : {};
  const files: LocalFile[] = []; const skipped = [...plan.skipped]; const truncated: string[] = [];
  for (const a of plan.accept) {
    const bytes = out[rawOf.get(a.name) ?? ''];
    const text = bytes ? decode(bytes).trim() : '';
    if (!text) { skipped.push({ path: a.path, reason: '没有读到文字' }); continue; }
    if (isTruncated(text)) truncated.push(a.path);
    files.push({ path: a.path, title: titleOf(a.path), content: text.slice(0, MAX_CHARS), category: index[a.path] ?? '' });
  }
  handle = null;
  return { ws: { name: plan.root, files, skipped: skipped.length, hadIndex: !!indexBytes, writable: false }, report: { total: files.length, skipped, truncated } };
}

export const canWriteIndex = () => handle !== null;
// 把确认后的分类结构写进工作区里的索引文件；只写这一个文件，不移动、不改动其他本地文件。
export async function writeIndex(files: { path: string; category: string; title: string }[]): Promise<KnowledgeIndex> {
  const index = makeIndex(files, new Date().toISOString());
  if (!handle) throw new Error('这次没有连着本地文件夹');
  const file = await (await handle.getDirectoryHandle(INDEX_DIR, { create: true })).getFileHandle(INDEX_NAME, { create: true });
  const w = await file.createWritable(); await w.write(JSON.stringify(index, null, 2)); await w.close();
  return index;
}
export function downloadIndex(files: { path: string; category: string; title: string }[]) {
  const blob = new Blob([JSON.stringify(makeIndex(files, new Date().toISOString()), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob); const a = document.createElement('a');
  a.href = url; a.download = INDEX_NAME; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
