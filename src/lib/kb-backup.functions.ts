// 知识库仓外镜像与全量 ZIP 备份/恢复的服务端函数。
import { createServerFn } from '@tanstack/react-start';
import { getRequest, setResponseHeader } from '@tanstack/react-start/server';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/integrations/supabase/types';
import { MAX_FILES, cleanCategory } from './knowledge';
import {
  backupItemSchema,
  buildBackupZip,
  planBackupRestore,
  validateMirrorPath,
  type BackupKind,
  type BackupMaterialItem,
  type BackupRestoreStrategy,
  type ExistingBackupRef,
} from './kb-backup';
import { requireUser } from './require-user';
import { kbShape } from './settings-shape';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const MAX_MATERIAL_ROWS = MAX_FILES + 500;
const strategySchema = z.enum(['skip_existing', 'keep_both']).default('skip_existing');

async function assertLocalLoopback() {
  try { setResponseHeader('cache-control', 'no-store'); } catch { /* ignore */ }
  const { serverAuthMode } = await import('./hosting');
  const { localRequestAllowed } = await import('./caller.server');
  if (serverAuthMode() !== 'local') throw new Error('仅本机运行版支持访问仓外备份目录。');
  if (!localRequestAllowed(getRequest())) throw new Error('仅允许从本机访问此设置。');
}

type Db = SupabaseClient<Database>;

interface ActiveRow {
  id: string;
  kind: string;
  title: string;
  category: string;
  path: string;
  source: string;
  content: string;
  alias: string;
  real_name: string;
  updated_at: string;
}

const asKind = (k: string): BackupKind =>
  k === 'business' || k === 'client' ? k : 'knowledge';

async function insertRestoredItems(
  db: Db,
  userId: string,
  incoming: BackupMaterialItem[],
  incomingFolders: string[],
  strategy: BackupRestoreStrategy,
): Promise<{ added: number; skipped: number; conflicts: number; foldersAdded: number }> {
  const [matRes, stRes] = await Promise.all([
    db.from('workbench_materials')
      .select('id,kind,title,category,path,source,content')
      .is('deleted_at' as never, null)
      .limit(MAX_MATERIAL_ROWS),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (matRes.error) throw new Error('读取现有知识库失败，请重试');

  const active = (matRes.data ?? []) as unknown as ActiveRow[];
  const existingRefs: ExistingBackupRef[] = active.map((m) => ({
    id: m.id,
    kind: asKind(m.kind),
    title: m.title,
    category: m.category,
    path: m.path,
    source: m.source,
    content: m.content,
  }));

  const plan = planBackupRestore(incoming, existingRefs, strategy);
  const takenPaths = new Set(active.filter((m) => m.path).map((m) => m.path));

  let added = 0;
  const toInsert = plan.toInsert.slice(0, MAX_FILES);
  for (let i = 0; i < toInsert.length; i += 50) {
    const chunk = toInsert.slice(i, i + 50).map((item) => {
      let nextPath = item.path.trim();
      if (nextPath) {
        if (takenPaths.has(nextPath)) nextPath = '';
        else takenPaths.add(nextPath);
      }
      return {
        owner_id: userId,
        kind: item.kind,
        title: item.title,
        category: cleanCategory(item.category),
        content: item.content,
        source: item.source || '备份恢复',
        path: nextPath,
        alias: item.alias || '',
        real_name: item.real_name || '',
      };
    });
    const ins = await db.from('workbench_materials').insert(chunk);
    if (ins.error) throw new Error('写入恢复资料失败，请重试');
    added += chunk.length;
  }

  const kb = kbShape.parse(stRes.data?.kb ?? {});
  const extraFolders = [
    ...incomingFolders,
    ...plan.toInsert.filter((x) => x.kind === 'knowledge' && x.category).map((x) => x.category),
  ]
    .map(cleanCategory)
    .filter(Boolean);
  const beforeCount = kb.folders.length;
  const mergedFolders = [...new Set([...kb.folders, ...extraFolders])].slice(0, 200);
  const foldersAdded = Math.max(0, mergedFolders.length - beforeCount);
  if (foldersAdded > 0) {
    await db.from('workbench_settings').upsert({
      owner_id: userId,
      kb: json({ ...kb, folders: mergedFolders }),
    });
  }

  return { added, skipped: plan.skipped, conflicts: plan.conflicts, foldersAdded };
}

export interface BackupStatus {
  isLocal: boolean;
  materialCount: number;
  dataDir: string;
  mirrorEnabled: boolean;
  mirrorDir: string;
  defaultMirrorDir: string;
  mirrorSyncedAt: string | null;
  mirrorDiskCount: number;
  mirrorDiskExportedAt: string | null;
}

export const getBackupStatusFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async ({ context }): Promise<BackupStatus> => {
    try { setResponseHeader('cache-control', 'no-store'); } catch { /* ignore */ }
    const { serverAuthMode } = await import('./hosting');
    const isLocal = serverAuthMode() === 'local';
    const [stRes, countRes] = await Promise.all([
      context.supabase.from('workbench_settings').select('kb').maybeSingle(),
      context.supabase.from('workbench_materials')
        .select('id', { count: 'exact' })
        .is('deleted_at' as never, null)
        .limit(1),
    ]);
    const kb = kbShape.parse(stRes.data?.kb ?? {});
    const materialCount = countRes.count ?? 0;

    if (!isLocal) {
      return {
        isLocal: false,
        materialCount,
        dataDir: '',
        mirrorEnabled: false,
        mirrorDir: '',
        defaultMirrorDir: '',
        mirrorSyncedAt: kb.mirrorSyncedAt,
        mirrorDiskCount: 0,
        mirrorDiskExportedAt: null,
      };
    }

    const [{ localConfigDir }, { inspectMirrorDisk, resolveMirrorConfig, syncMirrorNow }] = await Promise.all([
      import('./local-model-config.server'),
      import('./kb-mirror.server'),
    ]);
    const cfg = await resolveMirrorConfig(stRes.data?.kb);
    let disk = await inspectMirrorDisk(cfg.dir);
    let syncedAt = kb.mirrorSyncedAt ?? cfg.updatedAt;
    // 首次加载自动补齐：数据库里已有资料而仓外镜像为空时，立即补落一份，不必等下一次编辑。
    if (cfg.enabled && materialCount > 0 && disk.fileCount === 0) {
      const synced = await syncMirrorNow(context.supabase, context.userId, cfg.dir).catch(() => null);
      if (synced?.enabled) {
        disk = await inspectMirrorDisk(cfg.dir);
        syncedAt = synced.syncedAt ?? syncedAt;
      }
    }
    return {
      isLocal: true,
      materialCount,
      dataDir: localConfigDir(),
      mirrorEnabled: cfg.enabled,
      mirrorDir: cfg.dir,
      defaultMirrorDir: cfg.defaultDir,
      mirrorSyncedAt: syncedAt,
      mirrorDiskCount: disk.fileCount,
      mirrorDiskExportedAt: disk.exportedAt,
    };
  });

export const updateMirrorConfigFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    enabled: z.boolean(),
    dir: z.string().max(400),
  }).parse(d))
  .handler(async ({ data, context }) => {
    await assertLocalLoopback();
    const { homedir } = await import('node:os');
    const { defaultMirrorDir, inspectMirrorDisk, saveLocalMirrorFile, syncMirrorNow } = await import('./kb-mirror.server');
    const rawDir = data.dir.trim() || defaultMirrorDir();
    const checked = validateMirrorPath(rawDir, { cwd: process.cwd(), home: homedir() });
    if (!checked.ok) throw new Error(checked.error);

    await saveLocalMirrorFile({ enabled: data.enabled, dir: checked.normalized });
    const stRes = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
    const kb = kbShape.parse(stRes.data?.kb ?? {});
    await context.supabase.from('workbench_settings').upsert({
      owner_id: context.userId,
      kb: json({ ...kb, mirrorEnabled: data.enabled, mirrorDir: checked.normalized }),
    });

    if (data.enabled) {
      const synced = await syncMirrorNow(context.supabase, context.userId, checked.normalized);
      const disk = await inspectMirrorDisk(checked.normalized);
      return {
        enabled: true,
        dir: checked.normalized,
        syncedAt: synced.syncedAt,
        diskCount: disk.fileCount,
      };
    }

    const disk = await inspectMirrorDisk(checked.normalized);
    return {
      enabled: false,
      dir: checked.normalized,
      syncedAt: kb.mirrorSyncedAt,
      diskCount: disk.fileCount,
    };
  });

export const syncMirrorNowFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await assertLocalLoopback();
    const { syncMirrorNow } = await import('./kb-mirror.server');
    return syncMirrorNow(context.supabase, context.userId);
  });

export const restoreFromMirrorFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ strategy: strategySchema }).parse(d ?? {}))
  .handler(async ({ data, context }) => {
    await assertLocalLoopback();
    const { readMirrorBackupFromDisk, resolveMirrorConfig, syncMirrorNow } = await import('./kb-mirror.server');
    const stRes = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
    const cfg = await resolveMirrorConfig(stRes.data?.kb);
    const loaded = await readMirrorBackupFromDisk(cfg.dir);
    if (!loaded.items.length) {
      throw new Error(`在仓外备份目录「${cfg.dir}」里还没有检测到可恢复的知识库资料`);
    }
    const result = await insertRestoredItems(
      context.supabase,
      context.userId,
      loaded.items,
      loaded.folders,
      data.strategy,
    );
    if (result.added > 0 && cfg.enabled) {
      await syncMirrorNow(context.supabase, context.userId, cfg.dir);
    }
    return result;
  });

export const exportKnowledgeBackupFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const db = context.supabase;
    const [matRes, stRes] = await Promise.all([
      db.from('workbench_materials')
        .select('id,kind,title,category,content,source,path,alias,real_name,updated_at')
        .is('deleted_at' as never, null)
        .order('created_at', { ascending: true })
        .limit(MAX_MATERIAL_ROWS),
      db.from('workbench_settings').select('kb').maybeSingle(),
    ]);
    if (matRes.error) throw new Error('导出知识库失败，请重试');
    const kb = kbShape.parse(stRes.data?.kb ?? {});
    const rows = (matRes.data ?? []) as unknown as ActiveRow[];
    const items: BackupMaterialItem[] = rows.map((m) => ({
      id: m.id,
      kind: asKind(m.kind),
      title: m.title,
      category: cleanCategory(m.category),
      content: m.content,
      source: m.source,
      path: m.path,
      alias: m.alias,
      real_name: m.real_name,
      updated_at: m.updated_at,
    }));
    const now = new Date().toISOString();
    const bytes = buildBackupZip(items, kb.folders, now);
    const filename = `xiansuo-kb-backup-${now.slice(0, 10)}.zip`;
    return {
      filename,
      count: items.length,
      zipBase64: Buffer.from(bytes).toString('base64'),
    };
  });

export const importBackupBatchFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    items: z.array(backupItemSchema).min(1).max(100),
    folders: z.array(z.string().max(130)).max(200).default([]),
    strategy: strategySchema,
  }).parse(d))
  .handler(async ({ data, context }) => {
    const result = await insertRestoredItems(
      context.supabase,
      context.userId,
      data.items,
      data.folders,
      data.strategy,
    );
    if (result.added > 0) {
      const { mirrorIfLocal } = await import('./kb-mirror.server');
      await mirrorIfLocal(context.supabase, context.userId);
    }
    return result;
  });
