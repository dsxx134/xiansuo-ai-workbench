import { INDEX_DIR, INDEX_NAME, MAX_CHARS, MAX_FILES, MAX_FILE_BYTES, MAX_UNPACKED_BYTES, isReadable, isZipReadable, makeIndex, readIndex, type KnowledgeIndex } from './knowledge';
import { decodeTextBytes, parseDocumentBytes } from './doc-parser';
import { checkZipFile, isTruncated, planZip, type ZipEntry } from './zip-import';

export { decodeTextBytes };

// 本地工作区：让用户选一个本地文件夹、多个文档或压缩包，在浏览器端抽取纯文字入库。
export interface LocalFile { path: string; title: string; content: string; category: string }
export interface OpenedWorkspace { name: string; files: LocalFile[]; skipped: number; hadIndex: boolean; writable: boolean; capped?: string; overCapPaths?: string[] }
export type OpenWorkspaceResult =
  | { kind: 'ok'; ws: OpenedWorkspace }
  | { kind: 'cancelled' }
  | { kind: 'fallback'; reason: string };

type PermissionState = 'granted' | 'denied' | 'prompt';
interface FileH { kind: 'file'; name: string; getFile(): Promise<File>; createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }> }
interface DirH {
  kind: 'directory'; name: string; values(): AsyncIterable<FileH | DirH>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirH>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<FileH>;
  queryPermission?: (o?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (o?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
}
type Picker = (o?: { mode?: 'read' | 'readwrite' }) => Promise<DirH>;

let handle: DirH | null = null; // 只在这次打开页面期间有效
const SKIP = new Set(['node_modules', '.git', '.obsidian', '.trash', '__MACOSX']);
const MAX_WALK_SCAN = 50_000;
const isIgnoredPart = (part: string) => !part || part.startsWith('.') || part.startsWith('~$') || SKIP.has(part);
const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/^\/+/, '');
const titleOf = (path: string) => (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '').trim().slice(0, 120) || '未命名';
export const isEmbeddedFrame = () => typeof window !== 'undefined' && window.self !== window.top;
export const canUseDirectoryPicker = () => typeof window !== 'undefined' && !isEmbeddedFrame() && typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  if (typeof FileReader !== 'undefined') {
    const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
      reader.readAsArrayBuffer(file);
    });
    return new Uint8Array(buf);
  }
  return new TextEncoder().encode(await file.text());
}

export async function readTextFile(file: File): Promise<string> {
  return decodeTextBytes(await readFileBytes(file));
}

async function toFiles(
  entries: { path: string; file: File }[],
  index: Record<string, string>,
  extraSkipped = 0,
  onProgress?: (label: string) => void,
): Promise<{ files: LocalFile[]; skipped: number; capped?: string; overCapPaths?: string[] }> {
  const seen = new Set<string>();
  const readable: { path: string; file: File }[] = [];
  let skipped = extraSkipped;
  for (const e of entries) {
    const path = normalizePath(e.path).slice(0, 500);
    // 文件夹批量扫描只自动读文档类（含 HTML/PDF/PPTX/DOCX/XLSX/MD/TXT）；图片不从扫描批量触发 OCR。
    if (!path || !isZipReadable(e.file.name) || e.file.size <= 0 || e.file.size > MAX_FILE_BYTES) { skipped += 1; continue; }
    if (seen.has(path)) { skipped += 1; continue; }
    seen.add(path);
    readable.push({ path, file: e.file });
  }
  readable.sort((a, b) => a.path.localeCompare(b.path, 'zh'));
  const picked: { path: string; file: File }[] = [];
  let bytes = 0;
  let capped: string | undefined;
  for (const e of readable) {
    if (picked.length >= MAX_FILES) { capped = `超过 ${MAX_FILES} 份上限，仅读取前 ${MAX_FILES} 份`; break; }
    if (bytes + e.file.size > MAX_UNPACKED_BYTES) { capped = '文件总大小超过 500 MB 上限，仅读取前 500 MB'; break; }
    picked.push(e);
    bytes += e.file.size;
  }
  skipped += readable.length - picked.length;
  const files: LocalFile[] = [];
  const overCapPaths: string[] = [];
  const CHUNK = 8;
  for (let i = 0; i < picked.length; i += CHUNK) {
    const slice = picked.slice(i, i + CHUNK);
    const results = await Promise.all(slice.map(async (e) => {
      try {
        const raw = await readFileBytes(e.file);
        const parsed = await parseDocumentBytes(e.file.name, raw);
        if (parsed.kind !== 'ok') return null;
        if (parsed.overCap) overCapPaths.push(e.path);
        const content = parsed.text.slice(0, MAX_CHARS);
        if (!content) return null;
        return { path: e.path, title: titleOf(e.path), content, category: index[e.path] ?? '' };
      } catch {
        return null;
      }
    }));
    for (const r of results) {
      if (r) files.push(r);
      else skipped += 1;
    }
    if (picked.length > CHUNK) onProgress?.(`正在读取文件 ${Math.min(i + CHUNK, picked.length)}/${picked.length}…`);
  }
  return {
    files,
    skipped,
    ...(capped ? { capped } : {}),
    ...(overCapPaths.length ? { overCapPaths } : {}),
  };
}

async function walk(dir: DirH, prefix: string, state: { out: { path: string; file: File }[]; skipped: number; scanned: number }) {
  try {
    for await (const entry of dir.values()) {
      if (state.out.length >= MAX_FILES || state.scanned >= MAX_WALK_SCAN) return;
      state.scanned += 1;
      if (isIgnoredPart(entry.name)) continue;
      if (entry.kind === 'directory') {
        await walk(entry, `${prefix}${entry.name}/`, state);
      } else if (!isZipReadable(entry.name)) {
        state.skipped += 1;
      } else {
        try { state.out.push({ path: `${prefix}${entry.name}`, file: await entry.getFile() }); }
        catch { state.skipped += 1; }
      }
    }
  } catch {
    state.skipped += 1;
  }
}

export async function openWorkspace(onProgress?: (label: string) => void): Promise<OpenWorkspaceResult> {
  if (!canUseDirectoryPicker()) return { kind: 'fallback', reason: '当前窗口不支持直接打开文件夹，请改用普通方式选择文件夹。' };
  const picker = (window as unknown as { showDirectoryPicker?: Picker }).showDirectoryPicker;
  if (!picker) return { kind: 'fallback', reason: '当前浏览器不支持直接打开文件夹，请改用普通方式选择文件夹。' };
  let dir: DirH;
  try { dir = await picker({ mode: 'read' }); }
  catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return { kind: 'cancelled' };
    const name = e instanceof DOMException ? e.name : '';
    const reason = name === 'SecurityError' || name === 'NotAllowedError'
      ? '浏览器限制直接读取这个系统位置（如桌面、文稿、下载或同步盘根目录），请改用「普通方式选择文件夹」或上传压缩包。'
      : '这个窗口暂时打不开系统文件夹选择器，请改用「普通方式选择文件夹」或上传压缩包。';
    return { kind: 'fallback', reason };
  }
  handle = dir;
  let index: Record<string, string> = {}; let hadIndex = false;
  try { const f = await (await (await dir.getDirectoryHandle(INDEX_DIR)).getFileHandle(INDEX_NAME)).getFile(); index = readIndex(await f.text()); hadIndex = true; } catch { /* 还没有索引文件 */ }
  onProgress?.('正在扫描文件夹…');
  const state = { out: [] as { path: string; file: File }[], skipped: 0, scanned: 0 };
  await walk(dir, '', state);
  const parsed = await toFiles(state.out, index, state.skipped, onProgress);
  return { kind: 'ok', ws: { name: (dir.name || '本地文件夹').slice(0, 200), ...parsed, hadIndex, writable: true } };
}

// 普通的选择文件夹：只能读，不能把索引写回本地。
export async function openFromInput(list: FileList | File[], onProgress?: (label: string) => void): Promise<OpenedWorkspace> {
  handle = null;
  const arr = Array.isArray(list) ? list : Array.from(list);
  const all = arr.map((file) => {
    const rel = normalizePath(file.webkitRelativePath || '');
    const parts = rel ? rel.split('/') : [];
    return { root: (parts[0] ?? '').slice(0, 200), path: parts.length > 1 ? parts.slice(1).join('/') : file.name, file };
  });
  const indexEntry = all.find((e) => e.path === `${INDEX_DIR}/${INDEX_NAME}`);
  let index: Record<string, string> = {};
  if (indexEntry) { try { index = readIndex(await readTextFile(indexEntry.file)); } catch { index = {}; } }
  const entries = all.filter((e) => !e.path.split('/').some(isIgnoredPart));
  const parsed = await toFiles(entries, index, 0, onProgress);
  return { name: (all.find((x) => x.root)?.root || '本地文件夹').slice(0, 200), ...parsed, hadIndex: !!indexEntry, writable: false };
}

// 批量多选普通文档文件（图片请在调用方分流至双轨识图）。
export async function openFromFiles(list: FileList | File[], onProgress?: (label: string) => void): Promise<OpenedWorkspace> {
  handle = null;
  const arr = Array.isArray(list) ? list : Array.from(list);
  const entries = arr.map((file) => ({ path: file.name, file })).filter((e) => !isIgnoredPart(e.path) && isReadable(e.file.name));
  const parsed = await toFiles(entries, {}, 0, onProgress);
  return { name: '上传的文件', ...parsed, hadIndex: false, writable: false };
}

// 压缩包：在浏览器里解开，支持纯文本与 HTML/PDF/PPTX/DOCX/XLSX；压缩包本身不上传。
export interface ZipReport { total: number; skipped: { path: string; reason: string }[]; truncated: string[] }
function fixName(name: string): string {
  let high = false;
  for (let i = 0; i < name.length; i += 1) { const c = name.charCodeAt(i); if (c > 255) return name; if (c > 127) high = true; }
  return high ? decodeTextBytes(Uint8Array.from(name, (ch) => ch.charCodeAt(0))) : name;
}
export async function openFromZip(file: File, onProgress?: (label: string) => void): Promise<{ ws: OpenedWorkspace; report: ZipReport }> {
  const bad = checkZipFile(file.name, file.size);
  if (bad) throw new Error(bad);
  const { unzip } = await import('fflate');
  onProgress?.('正在读取压缩包…');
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
  onProgress?.(`正在解析 ${plan.accept.length} 份文档…`);
  const out = await read((f) => wanted.has(f.name));
  const indexBytes = plan.index ? out[rawOf.get(plan.index) ?? ''] : undefined;
  const index = indexBytes ? readIndex(decodeTextBytes(indexBytes)) : {};
  const files: LocalFile[] = []; const skipped = [...plan.skipped]; const truncated: string[] = [];
  for (const a of plan.accept) {
    const bytes = out[rawOf.get(a.name) ?? ''];
    if (!bytes) { skipped.push({ path: a.path, reason: '没有读到内容' }); continue; }
    try {
      const parsed = await parseDocumentBytes(a.path, bytes);
      if (parsed.kind !== 'ok') {
        skipped.push({ path: a.path, reason: 'message' in parsed ? parsed.message : '无法解析' });
        continue;
      }
      if (isTruncated(parsed.text) || parsed.overCap) truncated.push(a.path);
      files.push({ path: a.path, title: titleOf(a.path), content: parsed.text.slice(0, MAX_CHARS), category: index[a.path] ?? '' });
    } catch (err) {
      skipped.push({ path: a.path, reason: err instanceof Error ? err.message : '解析失败' });
    }
  }
  handle = null;
  return { ws: { name: plan.root, files, skipped: skipped.length, hadIndex: !!indexBytes, writable: false }, report: { total: files.length, skipped, truncated } };
}

export const canWriteIndex = () => handle !== null;
export async function writeIndex(files: { path: string; category: string; title: string }[]): Promise<KnowledgeIndex> {
  const index = makeIndex(files, new Date().toISOString());
  if (!handle) throw new Error('这次没有连着本地文件夹');
  if (handle.queryPermission && handle.requestPermission) {
    const current = await handle.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt' as PermissionState);
    if (current !== 'granted') {
      const granted = await handle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied' as PermissionState);
      if (granted !== 'granted') throw new Error('浏览器未授予写入本地文件夹权限');
    }
  }
  const file = await (await handle.getDirectoryHandle(INDEX_DIR, { create: true })).getFileHandle(INDEX_NAME, { create: true });
  const w = await file.createWritable(); await w.write(JSON.stringify(index, null, 2)); await w.close();
  return index;
}
