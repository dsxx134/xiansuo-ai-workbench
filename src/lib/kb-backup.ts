// 知识库仓外镜像与全量 ZIP 备份/恢复的纯规则：不依赖 Node 或数据库，浏览器、服务端与 Worker 均可复用。
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { z } from 'zod';
import { MAX_CHARS, MAX_FILES, UNSORTED, cleanCategory } from './knowledge';

export const BACKUP_MANIFEST_PATH = '.xiansuo/backup-manifest.json';
export const BACKUP_MAX_ZIP_BYTES = 120 * 1024 * 1024;
export const BACKUP_KINDS = ['knowledge', 'business', 'client'] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];
export type BackupRestoreStrategy = 'skip_existing' | 'keep_both';

export const backupItemSchema = z.object({
  id: z.string().max(80).default(''),
  kind: z.enum(BACKUP_KINDS).default('knowledge'),
  title: z.string().trim().min(1).max(120),
  category: z.string().max(130).default(''),
  content: z.string().min(1).max(MAX_CHARS),
  source: z.string().max(240).default(''),
  path: z.string().max(500).default(''),
  alias: z.string().max(40).default(''),
  real_name: z.string().max(40).default(''),
  updated_at: z.string().max(64).default(''),
});

export type BackupMaterialItem = z.infer<typeof backupItemSchema>;

export const backupManifestEntrySchema = backupItemSchema.omit({ content: true }).extend({
  relPath: z.string().min(1).max(500),
  shaFingerprint: z.string().min(1).max(64),
});

export type BackupManifestEntry = z.infer<typeof backupManifestEntrySchema>;

export const backupManifestSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string().max(64),
  folders: z.array(z.string().max(130)).max(200).default([]),
  items: z.array(backupManifestEntrySchema).max(MAX_FILES + 500),
});

export type BackupManifest = z.infer<typeof backupManifestSchema>;

export interface ExistingBackupRef {
  id: string;
  kind: BackupKind;
  title: string;
  category: string;
  path: string;
  source: string;
  content: string;
  fingerprint?: string;
}

export function contentFingerprint(text: string): string {
  // 纯 JS 双 32 位 FNV-1a 拼接为 16 位 hex：跨浏览器与 Worker 无副作用，足够用于幂等去重与增量镜像对比。
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  const clean = text.replace(/\r\n/g, '\n');
  for (let i = 0; i < clean.length; i += 1) {
    const c = clean.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[/\\:*?"<>|]/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return '未命名';
  return cleaned.slice(0, 60);
}

const isStructuredSourceKey = (source: string): boolean => /^(feishu|tmeet|getnote):/i.test(source.trim());

function folderSegmentsFor(item: Pick<BackupMaterialItem, 'kind' | 'category'>): string[] {
  const cat = cleanCategory(item.category);
  if (item.kind === 'business') {
    return ['我的业务', ...(cat ? cat.split('/').map(sanitizeSegment) : [])];
  }
  if (item.kind === 'client') {
    return ['客户资料', ...(cat ? cat.split('/').map(sanitizeSegment) : [])];
  }
  return (cat || UNSORTED).split('/').map(sanitizeSegment);
}

export function planMirrorFiles(
  items: BackupMaterialItem[],
  folders: string[],
  now: string,
): { manifest: BackupManifest; files: { relPath: string; content: string }[] } {
  const ordered = [...items].sort((a, b) =>
    `${a.kind}\0${a.category}\0${a.title}\0${a.id}`.localeCompare(`${b.kind}\0${b.category}\0${b.title}\0${b.id}`, 'zh'),
  );
  const usedPaths = new Set<string>();
  const manifestItems: BackupManifestEntry[] = [];
  const files: { relPath: string; content: string }[] = [];

  for (const rawItem of ordered) {
    const content = rawItem.content.replace(/\u0000/g, '').trim();
    if (!content) continue;
    const dirs = folderSegmentsFor(rawItem);
    const baseName = sanitizeSegment(rawItem.title);
    let candidate = `${dirs.join('/')}/${baseName}.md`;
    let n = 2;
    while (usedPaths.has(candidate.toLowerCase())) {
      candidate = `${dirs.join('/')}/${baseName}-${n}.md`;
      n += 1;
    }
    usedPaths.add(candidate.toLowerCase());

    const entry: BackupManifestEntry = {
      id: rawItem.id,
      kind: rawItem.kind,
      title: rawItem.title.replace(/\u0000/g, '').trim() || '未命名',
      category: cleanCategory(rawItem.category),
      source: rawItem.source,
      path: rawItem.path,
      alias: rawItem.alias,
      real_name: rawItem.real_name,
      updated_at: rawItem.updated_at || now,
      relPath: candidate,
      shaFingerprint: contentFingerprint(content),
    };
    manifestItems.push(entry);
    files.push({ relPath: candidate, content });
  }

  const normalizedFolders = [...new Set(folders.map(cleanCategory).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh'));
  const manifest: BackupManifest = {
    version: 1,
    exportedAt: now,
    folders: normalizedFolders,
    items: manifestItems,
  };
  return { manifest, files };
}

export function planBackupRestore(
  incoming: BackupMaterialItem[],
  existing: ExistingBackupRef[],
  strategy: BackupRestoreStrategy,
): { toInsert: BackupMaterialItem[]; skipped: number; conflicts: number } {
  const byId = new Map<string, { ref: ExistingBackupRef; fp: string }>();
  const byPath = new Map<string, { ref: ExistingBackupRef; fp: string }>();
  const bySource = new Map<string, { ref: ExistingBackupRef; fp: string }>();
  const byTitleKey = new Map<string, { ref: ExistingBackupRef; fp: string }>();
  const byExact = new Set<string>();

  const titleKeyOf = (kind: BackupKind, category: string, title: string) =>
    `${kind}\0${cleanCategory(category)}\0${title.trim()}`;

  for (const ref of existing) {
    const fp = ref.fingerprint ?? contentFingerprint(ref.content);
    const wrapped = { ref, fp };
    if (ref.id) byId.set(ref.id, wrapped);
    if (ref.path) byPath.set(`${ref.kind}\0${ref.path}`, wrapped);
    if (isStructuredSourceKey(ref.source)) bySource.set(`${ref.kind}\0${ref.source.trim()}`, wrapped);
    const tk = titleKeyOf(ref.kind, ref.category, ref.title);
    if (!byTitleKey.has(tk)) byTitleKey.set(tk, wrapped);
    byExact.add(`${tk}\0${fp}`);
  }

  const toInsert: BackupMaterialItem[] = [];
  let skipped = 0;
  let conflicts = 0;

  for (const raw of incoming) {
    const content = raw.content.replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
    const title = raw.title.replace(/\u0000/g, '').trim() || '未命名';
    const category = cleanCategory(raw.category);
    if (!content) {
      skipped += 1;
      continue;
    }
    const item: BackupMaterialItem = { ...raw, title, category, content };
    const fp = contentFingerprint(content);
    const tk = titleKeyOf(item.kind, category, title);

    if (byExact.has(`${tk}\0${fp}`)) {
      skipped += 1;
      continue;
    }

    const matched =
      (item.id ? byId.get(item.id) : undefined)
      ?? (item.path ? byPath.get(`${item.kind}\0${item.path}`) : undefined)
      ?? (isStructuredSourceKey(item.source) ? bySource.get(`${item.kind}\0${item.source.trim()}`) : undefined)
      ?? byTitleKey.get(tk);

    if (matched) {
      if (matched.fp === fp) {
        skipped += 1;
        continue;
      }
      conflicts += 1;
      if (strategy === 'skip_existing') continue;

      const copyTitle = `${title.slice(0, 112)}（备份恢复）`;
      const copy: BackupMaterialItem = {
        ...item,
        id: '',
        title: copyTitle,
        path: '',
        source: isStructuredSourceKey(item.source) ? `备份恢复:${item.source}` : item.source || '备份恢复',
      };
      toInsert.push(copy);
      byExact.add(`${titleKeyOf(copy.kind, category, copyTitle)}\0${fp}`);
      continue;
    }

    toInsert.push(item);
    const createdRef: ExistingBackupRef = {
      id: item.id,
      kind: item.kind,
      title: item.title,
      category,
      path: item.path,
      source: item.source,
      content,
      fingerprint: fp,
    };
    const wrapped = { ref: createdRef, fp };
    if (item.id) byId.set(item.id, wrapped);
    if (item.path) byPath.set(`${item.kind}\0${item.path}`, wrapped);
    if (isStructuredSourceKey(item.source)) bySource.set(`${item.kind}\0${item.source.trim()}`, wrapped);
    byTitleKey.set(tk, wrapped);
    byExact.add(`${tk}\0${fp}`);
  }

  return { toInsert, skipped, conflicts };
}

export function buildBackupZip(items: BackupMaterialItem[], folders: string[], now: string): Uint8Array {
  const { manifest, files } = planMirrorFiles(items, folders, now);
  const tree: Record<string, Uint8Array> = {
    [BACKUP_MANIFEST_PATH]: strToU8(JSON.stringify(manifest, null, 2)),
  };
  for (const f of files) {
    tree[f.relPath] = strToU8(f.content);
  }
  return zipSync(tree, { level: 6 });
}

function decodeZipText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return strFromU8(bytes);
  }
}

export function inferCategoryFromRelPath(relPath: string): { kind: BackupKind; category: string; title: string } {
  const parts = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const file = parts.pop() || '未命名.md';
  const title = file.replace(/\.[^.]+$/, '') || '未命名';
  if (parts[0] === '我的业务') {
    return { kind: 'business', category: cleanCategory(parts.slice(1).join('/')), title };
  }
  if (parts[0] === '客户资料') {
    return { kind: 'client', category: cleanCategory(parts.slice(1).join('/')), title };
  }
  const cat = parts.join('/');
  return { kind: 'knowledge', category: cat === UNSORTED ? '' : cleanCategory(cat), title };
}

export function parseBackupZip(bytes: Uint8Array): {
  exportedAt: string | null;
  folders: string[];
  items: BackupMaterialItem[];
  skipped: number;
} {
  if (!bytes.length) throw new Error('压缩包是空的');
  if (bytes.length > BACKUP_MAX_ZIP_BYTES) throw new Error('备份压缩包超过 120 MB，请拆小后再试');
  let rawMap: Record<string, Uint8Array>;
  try {
    rawMap = unzipSync(bytes);
  } catch {
    throw new Error('这个备份压缩包打不开，可能已损坏或设了密码');
  }

  // 忽略 macOS 打包附加的 __MACOSX 元数据。
  const entries = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(rawMap)) {
    const norm = k.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm || norm.endsWith('/') || norm.startsWith('__MACOSX/')) continue;
    entries.set(norm, v);
  }

  const manifestBytes = entries.get(BACKUP_MANIFEST_PATH);
  if (manifestBytes) {
    try {
      const parsed = backupManifestSchema.parse(JSON.parse(decodeZipText(manifestBytes)));
      const items: BackupMaterialItem[] = [];
      let skipped = 0;
      for (const meta of parsed.items) {
        const fileBytes = entries.get(meta.relPath);
        if (!fileBytes) {
          skipped += 1;
          continue;
        }
        const content = decodeZipText(fileBytes).replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
        if (!content) {
          skipped += 1;
          continue;
        }
        items.push({
          id: meta.id,
          kind: meta.kind,
          title: meta.title,
          category: meta.category,
          content,
          source: meta.source,
          path: meta.path,
          alias: meta.alias,
          real_name: meta.real_name,
          updated_at: meta.updated_at,
        });
      }
      return { exportedAt: parsed.exportedAt || null, folders: parsed.folders, items, skipped };
    } catch {
      // manifest 损坏时降级走纯文字扫描兜底。
    }
  }

  const items: BackupMaterialItem[] = [];
  const folderSet = new Set<string>();
  let skipped = 0;
  for (const [relPath, fileBytes] of entries) {
    if (relPath.startsWith('.xiansuo/') || !/\.(md|markdown|txt)$/i.test(relPath)) {
      skipped += 1;
      continue;
    }
    const content = decodeZipText(fileBytes).replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
    if (!content) {
      skipped += 1;
      continue;
    }
    const info = inferCategoryFromRelPath(relPath);
    if (info.kind === 'knowledge' && info.category) folderSet.add(info.category);
    items.push({
      id: '',
      kind: info.kind,
      title: info.title.slice(0, 120),
      category: info.category,
      content,
      source: '备份压缩包',
      path: '',
      alias: '',
      real_name: '',
      updated_at: '',
    });
  }
  return { exportedAt: null, folders: [...folderSet], items, skipped };
}

function normalizePosixLike(p: string): string {
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  return p.startsWith('/') ? `/${parts.join('/')}` : parts.join('/');
}

export function validateMirrorPath(
  raw: string,
  opts: { cwd: string; home: string },
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '请填写仓外备份目录路径' };
  const home = normalizePosixLike(opts.home.trim());
  const cwd = normalizePosixLike(opts.cwd.trim());
  const expanded = trimmed === '~'
    ? home
    : trimmed.startsWith('~/')
      ? `${home}/${trimmed.slice(2)}`
      : trimmed;
  if (!expanded.startsWith('/') && !/^[A-Za-z]:[/\\]/.test(expanded)) {
    return { ok: false, error: '请填写完整的绝对路径（可用 ~/Documents/... 开头）' };
  }
  const normalized = normalizePosixLike(expanded);
  if (normalized === '/' || /^[A-Za-z]:\/?$/.test(normalized)) {
    return { ok: false, error: '不能把系统根目录设为备份文件夹' };
  }
  if (home && normalized === home) {
    return { ok: false, error: '请选择用户主目录下的单独子文件夹（例如 ~/Documents/线索AI知识库备份），不要直接填主目录本身' };
  }
  if (cwd && (normalized === cwd || normalized.startsWith(`${cwd}/`))) {
    return { ok: false, error: '备份目录必须放在代码仓库之外，这样重新拉取代码才不会受影响' };
  }
  return { ok: true, normalized };
}
