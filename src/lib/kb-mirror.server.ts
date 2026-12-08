// 本机模式仓外可读「知识库备份镜像」引擎：
// 绝不修改代码仓库内部或机主挂载的原本源文件夹，仅写入独立的仓外镜像目录（默认 ~/Documents/线索AI知识库备份）。
// 任何非 local 模式（cloud / wechat）绝不访问本机文件系统。
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/integrations/supabase/types';
import { MAX_CHARS, cleanCategory } from './knowledge';
import {
  BACKUP_MANIFEST_PATH,
  backupManifestSchema,
  contentFingerprint,
  inferCategoryFromRelPath,
  planMirrorFiles,
  validateMirrorPath,
  type BackupKind,
  type BackupMaterialItem,
} from './kb-backup';
import { serverAuthMode } from './hosting';
import { localConfigDir } from './local-model-config.server';
import { log } from './log.server';
import { kbShape } from './settings-shape';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const MIRROR_CONFIG_NAME = 'mirror-config.json';

export interface LocalMirrorConfig {
  enabled: boolean;
  dir: string;
  defaultDir: string;
  updatedAt: string | null;
}

export interface MirrorDiskInfo {
  exists: boolean;
  fileCount: number;
  exportedAt: string | null;
  foldersCount: number;
}

export function defaultMirrorDir(): string {
  return join(homedir(), 'Documents', '线索AI知识库备份');
}

function mirrorConfigPath(): string {
  return join(localConfigDir(), MIRROR_CONFIG_NAME);
}

export async function readLocalMirrorFile(): Promise<{ enabled?: boolean; dir?: string; updatedAt?: string } | null> {
  try {
    const raw = await readFile(mirrorConfigPath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    return {
      ...(typeof obj['enabled'] === 'boolean' ? { enabled: obj['enabled'] } : {}),
      ...(typeof obj['dir'] === 'string' ? { dir: obj['dir'] } : {}),
      ...(typeof obj['updatedAt'] === 'string' ? { updatedAt: obj['updatedAt'] } : {}),
    };
  } catch {
    return null;
  }
}

export async function saveLocalMirrorFile(input: { enabled: boolean; dir: string }): Promise<void> {
  const path = mirrorConfigPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const payload = { version: 1, enabled: input.enabled, dir: input.dir, updatedAt: new Date().toISOString() };
  await writeFile(path, JSON.stringify(payload, null, 2), { mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

export async function resolveMirrorConfig(kbRaw?: unknown): Promise<LocalMirrorConfig> {
  const kb = kbShape.parse(kbRaw ?? {});
  const fileCfg = await readLocalMirrorFile();
  const def = defaultMirrorDir();
  const enabled = fileCfg?.enabled ?? kb.mirrorEnabled ?? true;
  const rawDir = (fileCfg?.dir || kb.mirrorDir || def).trim();
  const checked = validateMirrorPath(rawDir, { cwd: process.cwd(), home: homedir() });
  return {
    enabled,
    dir: checked.ok ? checked.normalized : def,
    defaultDir: def,
    updatedAt: fileCfg?.updatedAt ?? kb.mirrorSyncedAt ?? null,
  };
}

function safeInsideDir(rootDir: string, relPath: string): string | null {
  if (!relPath || isAbsolute(relPath)) return null;
  const base = resolve(rootDir);
  const full = resolve(base, relPath);
  const rel = relative(base, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return full;
}

async function scanMarkdownFiles(rootDir: string, curRel = '', depth = 0): Promise<string[]> {
  if (depth > 8) return [];
  const full = curRel ? join(rootDir, curRel) : rootDir;
  let entries;
  try {
    entries = await readdir(full, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const rel = curRel ? `${curRel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      out.push(...(await scanMarkdownFiles(rootDir, rel, depth + 1)));
    } else if (e.isFile() && /\.(md|markdown|txt)$/i.test(e.name)) {
      out.push(rel);
    }
  }
  return out;
}

export async function inspectMirrorDisk(dir: string): Promise<MirrorDiskInfo> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) return { exists: false, fileCount: 0, exportedAt: null, foldersCount: 0 };
  } catch {
    return { exists: false, fileCount: 0, exportedAt: null, foldersCount: 0 };
  }
  try {
    const raw = await readFile(join(dir, BACKUP_MANIFEST_PATH), 'utf8');
    const parsed = backupManifestSchema.parse(JSON.parse(raw));
    return {
      exists: true,
      fileCount: parsed.items.length,
      exportedAt: parsed.exportedAt || null,
      foldersCount: parsed.folders.length,
    };
  } catch {
    const files = await scanMarkdownFiles(dir);
    return { exists: true, fileCount: files.length, exportedAt: null, foldersCount: 0 };
  }
}

export async function writeMirrorTreeToDisk(
  dir: string,
  items: BackupMaterialItem[],
  folders: string[],
  now = new Date().toISOString(),
): Promise<{ count: number; written: number; removed: number; syncedAt: string; skippedEmptyGuard: boolean }> {
  const manifestFull = join(dir, BACKUP_MANIFEST_PATH);
  await mkdir(dirname(manifestFull), { recursive: true, mode: 0o700 });

  let prevHashes = new Map<string, string>();
  let prevRelPaths: string[] = [];
  try {
    const oldRaw = await readFile(manifestFull, 'utf8');
    const oldParsed = backupManifestSchema.parse(JSON.parse(oldRaw));
    prevHashes = new Map(oldParsed.items.map((x) => [x.relPath, x.shaFingerprint]));
    prevRelPaths = oldParsed.items.map((x) => x.relPath);
  } catch {
    // 首次写入或旧清单损坏，视作全量刷新。
  }

  const { manifest, files } = planMirrorFiles(items, folders, now);
  // 空库保护：若数据库突然变成 0 条而仓外镜像里还有历史资料，绝不覆盖清空已有备份与清单。
  if (manifest.items.length === 0 && prevRelPaths.length > 0) {
    return { count: prevRelPaths.length, written: 0, removed: 0, syncedAt: now, skippedEmptyGuard: true };
  }
  const nextPaths = new Set(files.map((f) => f.relPath));

  let written = 0;
  for (const file of files) {
    const full = safeInsideDir(dir, file.relPath);
    if (!full) continue;
    const fp = contentFingerprint(file.content);
    let unchanged = prevHashes.get(file.relPath) === fp;
    if (unchanged) {
      try {
        await stat(full);
      } catch {
        unchanged = false;
      }
    }
    if (unchanged) continue;
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    await writeFile(full, file.content, 'utf8');
    written += 1;
  }

  // 仅归档之前由镜像写过、如今不在活跃集里的旧 .md 文件到 .xiansuo/archive/YYYY-MM-DD/；绝不物理删除，也不动用户自放文件。
  let removed = 0;
  const archiveDay = now.slice(0, 10) || new Date().toISOString().slice(0, 10);
  for (const oldRel of prevRelPaths) {
    if (nextPaths.has(oldRel)) continue;
    const oldFull = safeInsideDir(dir, oldRel);
    const arcFull = safeInsideDir(dir, `.xiansuo/archive/${archiveDay}/${oldRel}`);
    if (!oldFull || !arcFull) continue;
    try {
      await stat(oldFull);
      await mkdir(dirname(arcFull), { recursive: true, mode: 0o700 });
      await rename(oldFull, arcFull).catch(async () => {
        await rm(arcFull, { force: true }).catch(() => undefined);
        await rename(oldFull, arcFull);
      });
      removed += 1;
    } catch { /* ignore */ }
  }

  const tmpPath = `${manifestFull}.tmp-${Date.now()}`;
  await writeFile(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
  await rename(tmpPath, manifestFull);

  return { count: manifest.items.length, written, removed, syncedAt: now, skippedEmptyGuard: false };
}

export async function readMirrorBackupFromDisk(dir: string): Promise<{
  exportedAt: string | null;
  folders: string[];
  items: BackupMaterialItem[];
}> {
  const manifestFull = join(dir, BACKUP_MANIFEST_PATH);
  try {
    const raw = await readFile(manifestFull, 'utf8');
    const parsed = backupManifestSchema.parse(JSON.parse(raw));
    const items: BackupMaterialItem[] = [];
    for (const meta of parsed.items) {
      const full = safeInsideDir(dir, meta.relPath);
      if (!full) continue;
      try {
        const text = (await readFile(full, 'utf8')).replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
        if (!text) continue;
        items.push({
          id: meta.id,
          kind: meta.kind,
          title: meta.title,
          category: meta.category,
          content: text,
          source: meta.source,
          path: meta.path,
          alias: meta.alias,
          real_name: meta.real_name,
          updated_at: meta.updated_at,
        });
      } catch { /* 单文件缺失跳过，继续读其余文件 */ }
    }
    if (items.length || parsed.items.length === 0) {
      return { exportedAt: parsed.exportedAt || null, folders: parsed.folders, items };
    }
  } catch { /* 无 manifest 时降级扫描目录 */ }

  const scanned = await scanMarkdownFiles(dir);
  const items: BackupMaterialItem[] = [];
  const folderSet = new Set<string>();
  for (const relPath of scanned) {
    const full = safeInsideDir(dir, relPath);
    if (!full) continue;
    try {
      const text = (await readFile(full, 'utf8')).replace(/\u0000/g, '').trim().slice(0, MAX_CHARS);
      if (!text) continue;
      const info = inferCategoryFromRelPath(relPath);
      if (info.kind === 'knowledge' && info.category) folderSet.add(info.category);
      items.push({
        id: '',
        kind: info.kind,
        title: info.title.slice(0, 120),
        category: info.category,
        content: text,
        source: '仓外镜像找回',
        path: '',
        alias: '',
        real_name: '',
        updated_at: '',
      });
    } catch { /* ignore */ }
  }
  return { exportedAt: null, folders: [...folderSet], items };
}

type Db = SupabaseClient<Database>;

interface MaterialSelectRow {
  id: string;
  kind: string;
  title: string;
  category: string;
  content: string;
  source: string;
  path: string;
  alias: string;
  real_name: string;
  updated_at: string;
}

const asBackupKind = (k: string): BackupKind =>
  k === 'business' || k === 'client' ? k : 'knowledge';

export async function syncMirrorNow(
  db: Db,
  userId: string,
  overrideDir?: string,
): Promise<{ enabled: boolean; dir: string; count: number; written: number; removed: number; syncedAt: string | null }> {
  if (serverAuthMode() !== 'local') {
    return { enabled: false, dir: '', count: 0, written: 0, removed: 0, syncedAt: null };
  }
  const [stRes, matRes] = await Promise.all([
    db.from('workbench_settings').select('kb').maybeSingle(),
    db.from('workbench_materials')
      .select('id,kind,title,category,content,source,path,alias,real_name,updated_at')
      .is('deleted_at' as never, null)
      .order('created_at', { ascending: true })
      .limit(5500),
  ]);
  if (matRes.error) throw new Error('读取知识库资料失败，无法完成备份镜像');

  const kb = kbShape.parse(stRes.data?.kb ?? {});
  const cfg = await resolveMirrorConfig(stRes.data?.kb);
  const targetDir = overrideDir ?? cfg.dir;
  if (!cfg.enabled && !overrideDir) {
    return { enabled: false, dir: targetDir, count: 0, written: 0, removed: 0, syncedAt: kb.mirrorSyncedAt };
  }
  const checked = validateMirrorPath(targetDir, { cwd: process.cwd(), home: homedir() });
  if (!checked.ok) throw new Error(checked.error);

  const rows = (matRes.data ?? []) as unknown as MaterialSelectRow[];
  const items: BackupMaterialItem[] = rows.map((m) => ({
    id: m.id,
    kind: asBackupKind(m.kind),
    title: m.title,
    category: cleanCategory(m.category),
    content: m.content,
    source: m.source,
    path: m.path,
    alias: m.alias,
    real_name: m.real_name,
    updated_at: m.updated_at,
  }));

  const res = await writeMirrorTreeToDisk(checked.normalized, items, kb.folders);
  await db.from('workbench_settings').upsert({
    owner_id: userId,
    kb: json({
      ...kb,
      mirrorEnabled: overrideDir ? true : cfg.enabled,
      mirrorDir: checked.normalized,
      mirrorSyncedAt: res.syncedAt,
    }),
  });
  log('info', 'kb.mirror_synced', { count: res.count, written: res.written, removed: res.removed });
  return { enabled: true, dir: checked.normalized, ...res };
}

export async function mirrorIfLocal(db: Db, userId: string): Promise<void> {
  if (serverAuthMode() !== 'local') return;
  try {
    await syncMirrorNow(db, userId);
  } catch (e) {
    log('warn', 'kb.mirror_failed', { error: (e instanceof Error ? e.message : String(e)).slice(0, 240) });
  }
}
