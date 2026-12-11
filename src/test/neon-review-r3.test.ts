import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBidirectionalSync, runCloudSyncPush } from '@/lib/local-cloud-sync.server';
import { memoriesAdapter } from '@/lib/sync/memories';
import {
  MEMORY_SOURCE_ALLOWLIST,
  SyncConflictError,
  bundleMemorySchema,
  sanitizeMemorySource,
  type SyncApplyContext,
} from '@/lib/sync/types';
import { initialTask } from '@/lib/workbench-engine';
import {
  planWorkspaceBundleImport,
  playbookStepsFingerprint,
  splitWorkspaceBundleIntoChunks,
  workspaceBundleSchema,
  type ExistingWorkspaceState,
  type WorkspaceBundle,
} from '@/lib/workspace-bundle';
import {
  getCloudSyncStatusFn,
  runBidirectionalSyncFn,
} from '@/lib/workspace-bundle.functions';
import {
  applyWorkspaceBundleImport,
  exportWorkspaceBundle,
  previewWorkspaceBundleImport,
} from '@/lib/workspace-bundle.server';

const wbRefreshMock = vi.fn(async () => undefined);
const runBiHookMock = vi.fn();

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/lib/workbench-store', () => ({
  useWorkbench: () => ({
    refresh: wbRefreshMock,
  }),
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === getCloudSyncStatusFn) {
        return async () => ({
          supported: true,
          cloudUrl: 'https://work.xiansuoai.com',
          defaultCloudUrl: 'https://work.xiansuoai.com',
          connected: true,
          autoSyncEnabled: false,
          lastPushAt: null,
          lastPullAt: null,
          lastSyncAt: null,
          lastError: null,
        });
      }
      if (fn === runBidirectionalSyncFn) return runBiHookMock;
      return async () => ({});
    },
  };
});

import { useCloudAutoSync } from '@/hooks/use-cloud-auto-sync';

const ORIG_AUTH_MODE = process.env['AUTH_MODE'];
const ORIG_DATA_DIR = process.env['XIANSHUO_DATA_DIR'];
const tempDirs: string[] = [];
const servers: Server[] = [];

const STEP_V1 = {
  id: 's1',
  title: '步骤一',
  detail: '原版做法',
  kind: 'work' as const,
  requiresConfirmation: false,
  pauseOnQuestion: false,
  needs: [],
  ask: '',
  output: '文档',
  outputName: '',
  outputPath: '',
  skill: null,
};

const STEP_V2 = { ...STEP_V1, id: 's2', title: '步骤二', detail: '升级步骤' };

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function emptyExisting(): ExistingWorkspaceState {
  return {
    folders: [],
    materials: [],
    trashedMaterials: [],
    playbooks: [],
    skills: [],
    memories: [],
    tasks: [],
    results: [],
    conflicts: [],
    conflictMutedPairs: [],
    dupOk: [],
    taskMeta: {},
    tombstones: [],
  };
}

function emptyBundle(overrides: Record<string, unknown> = {}): WorkspaceBundle {
  return workspaceBundleSchema.parse({
    version: 1,
    exportedAt: '2026-12-10T10:00:00Z',
    sourceEdition: 'local',
    folders: [],
    materials: [],
    trashedMaterials: [],
    playbooks: [],
    skills: [],
    memories: [],
    tasks: [],
    results: [],
    conflicts: [],
    conflictMutedPairs: [],
    dupOk: [],
    taskMeta: {},
    tombstones: [],
    ...overrides,
  });
}

function createInMemoryCaller() {
  const tables: Record<string, Record<string, unknown>[]> = {
    workbench_materials: [],
    workbench_playbooks: [],
    workbench_versions: [],
    workbench_skills: [],
    workbench_memories: [],
    workbench_tasks: [],
    workbench_results: [],
    workbench_settings: [
      {
        owner_id: 'u1',
        updated_at: '2026-12-10T08:00:00Z',
        kb: { folders: [], conflicts: [], conflictMutedPairs: [], dupOk: [], taskMeta: {}, syncTombstones: [] },
      },
    ],
  };
  let seq = 1;
  const nextId = () => `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;

  function buildQuery(table: string) {
    let op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
    let payload: unknown = null;
    const filters: ((r: Record<string, unknown>) => boolean)[] = [];

    const run = () => {
      const store = tables[table] ?? [];
      if (op === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          const rec = item as Record<string, unknown>;
          const row = {
            id: typeof rec['id'] === 'string' && rec['id'] ? rec['id'] : nextId(),
            created_at: '2026-12-10T09:00:00Z',
            updated_at: '2026-12-10T09:00:00Z',
            deleted_at: null,
            proposed_category: null,
            confirmed_at: null,
            enabled: true,
            revision: 0,
            path: '',
            source: '',
            alias: '',
            real_name: '',
            ...rec,
          };
          store.push(row);
          return row;
        });
        return inserted;
      }
      if (op === 'update') {
        const patch = payload as Record<string, unknown>;
        const matched = store.filter((r) => filters.every((fn) => fn(r)));
        for (const r of matched) Object.assign(r, patch);
        return matched;
      }
      if (op === 'delete') {
        const kept: Record<string, unknown>[] = [];
        const removed: Record<string, unknown>[] = [];
        for (const r of store) {
          if (filters.every((fn) => fn(r))) removed.push(r);
          else kept.push(r);
        }
        tables[table] = kept;
        if (table === 'workbench_playbooks' && removed.length) {
          const rmIds = new Set(removed.map((r) => r['id']));
          tables['workbench_versions'] = (tables['workbench_versions'] ?? []).filter((v) => !rmIds.has(v['playbook_id']));
        }
        return removed;
      }
      if (op === 'upsert') {
        const row = payload as Record<string, unknown>;
        if (store.length) Object.assign(store[0]!, { updated_at: new Date().toISOString(), ...row });
        else store.push({ updated_at: new Date().toISOString(), ...row });
        return store;
      }
      return store.filter((r) => filters.every((fn) => fn(r)));
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: (v: unknown) => { op = 'insert'; payload = v; return chain; },
      update: (v: unknown) => { op = 'update'; payload = v; return chain; },
      delete: () => { op = 'delete'; return chain; },
      upsert: (v: unknown) => { op = 'upsert'; payload = v; return chain; },
      eq: (col: string, val: unknown) => { filters.push((r) => r[col] === val); return chain; },
      in: (col: string, vals: unknown[]) => { filters.push((r) => vals.includes(r[col])); return chain; },
      is: (col: string, val: unknown) => { filters.push((r) => (r[col] ?? null) === val); return chain; },
      not: (col: string, _op: string, val: unknown) => { filters.push((r) => (r[col] ?? null) !== val); return chain; },
      order: () => chain,
      limit: () => chain,
      single: async () => ({ data: run()[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (v: { data: Record<string, unknown>[]; error: null; count: number }) => void) => {
        const data = run();
        resolve({ data, error: null, count: data.length });
      },
    };
    return chain;
  }

  return {
    caller: {
      db: {
        from: (t: string) => buildQuery(t),
        rpc: async (name: string, args: Record<string, unknown>) => {
          if (name === 'delete_workbench_tasks') {
            const ids = new Set((args['p_ids'] as string[]) ?? []);
            const before = tables['workbench_tasks']!.length;
            tables['workbench_tasks'] = tables['workbench_tasks']!.filter((t) => !ids.has(String(t['id'])));
            return { data: before - tables['workbench_tasks']!.length, error: null };
          }
          return { data: 0, error: null };
        },
      },
      userId: 'u1',
    } as never,
    tables,
  };
}

afterEach(async () => {
  if (ORIG_AUTH_MODE === undefined) delete process.env['AUTH_MODE'];
  else process.env['AUTH_MODE'] = ORIG_AUTH_MODE;
  if (ORIG_DATA_DIR === undefined) delete process.env['XIANSHUO_DATA_DIR'];
  else process.env['XIANSHUO_DATA_DIR'] = ORIG_DATA_DIR;
  wbRefreshMock.mockClear();
  runBiHookMock.mockReset();
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Neon Review R-3: Sync, Schema Parity & Test Hygiene Regressions', () => {
  it('[P1-5] playbook optimistic lock executes BEFORE version insert (0 orphan versions on stale conflict) and maps 23505 to SyncConflictError', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const pbId = '11111111-1111-4111-8111-111111111111';

    const makePlaybookCaller = (mode: 'stale_rev' | 'ok' | 'dup_version_23505') => {
      const ops: string[] = [];
      const insertedVersions: unknown[] = [];

      const db = {
        from: (table: string) => {
          let op: 'select' | 'insert' | 'update' = 'select';
          let payload: unknown = null;
          const chain: Record<string, unknown> = {
            select: () => chain,
            insert: (v: unknown) => {
              op = 'insert';
              payload = v;
              return chain;
            },
            update: (v: unknown) => {
              op = 'update';
              payload = v;
              return chain;
            },
            eq: () => chain,
            order: () => chain,
            limit: () => chain,
            maybeSingle: async () =>
              table === 'workbench_settings'
                ? { data: { kb: { folders: [], conflicts: [] } }, error: null }
                : { data: null, error: null },
            then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
              if (op === 'update' && table === 'workbench_playbooks') {
                ops.push('update:workbench_playbooks');
                if (mode === 'stale_rev') {
                  resolve({ data: [], error: null });
                  return;
                }
                resolve({ data: [{ id: pbId }], error: null });
                return;
              }
              if (op === 'insert' && table === 'workbench_versions') {
                ops.push('insert:workbench_versions');
                if (mode === 'dup_version_23505') {
                  resolve({
                    data: null,
                    error: { code: '23505', message: 'duplicate key value violates unique constraint' },
                  });
                  return;
                }
                insertedVersions.push(...(Array.isArray(payload) ? payload : [payload]));
                resolve({ data: payload, error: null });
                return;
              }
              if (table === 'workbench_playbooks') {
                resolve({
                  data: [
                    {
                      id: pbId,
                      title: '发售 SOP',
                      purpose: '旧说明',
                      status: 'trial',
                      current_version: 1,
                      revision: 1,
                      created_at: '2026-12-10T07:00:00Z',
                    },
                  ],
                  error: null,
                });
                return;
              }
              if (table === 'workbench_versions') {
                resolve({
                  data: [
                    {
                      playbook_id: pbId,
                      version: 1,
                      steps: [STEP_V1],
                      change_note: 'v1',
                      created_at: '2026-12-10T07:00:00Z',
                    },
                  ],
                  error: null,
                });
                return;
              }
              resolve({ data: [], error: null });
            },
          };
          return chain;
        },
      };
      return { caller: { db, userId: 'u1' } as never, ops, insertedVersions };
    };

    const incoming = emptyBundle({
      playbooks: [
        {
          id: pbId,
          title: '发售 SOP',
          purpose: '新版说明',
          status: 'trial',
          current_version: 2,
          revision: 2,
          updated_at: '2026-12-10T09:00:00Z',
          versions: [
            { version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T07:00:00Z' },
            { version: 2, steps: [STEP_V1, STEP_V2], change_note: 'v2', created_at: '2026-12-10T09:00:00Z' },
          ],
        },
      ],
    });

    // 1. Stale revision: throws SyncConflictError and NEVER inserts orphan versions
    const stale = makePlaybookCaller('stale_rev');
    await expect(applyWorkspaceBundleImport(stale.caller, incoming, { mode: 'converge' })).rejects.toMatchObject({
      name: 'SyncConflictError',
      status: 409,
      code: 'SYNC_CONFLICT',
      entity: 'playbook',
      entityId: pbId,
    });
    expect(stale.insertedVersions).toHaveLength(0);
    expect(stale.ops).toEqual(['update:workbench_playbooks']);

    // 2. Normal update: optimistic lock update runs strictly BEFORE inserting versions
    const ok = makePlaybookCaller('ok');
    await applyWorkspaceBundleImport(ok.caller, incoming, { mode: 'converge' });
    expect(ok.ops).toEqual(['update:workbench_playbooks', 'insert:workbench_versions']);
    expect(ok.insertedVersions).toHaveLength(1);

    // 3. Unique constraint 23505 on workbench_versions.insert maps to SyncConflictError (HTTP 409)
    const dup = makePlaybookCaller('dup_version_23505');
    await expect(applyWorkspaceBundleImport(dup.caller, incoming, { mode: 'converge' })).rejects.toBeInstanceOf(
      SyncConflictError,
    );
    await expect(applyWorkspaceBundleImport(dup.caller, incoming, { mode: 'converge' })).rejects.toMatchObject({
      status: 409,
      entity: 'playbook',
      entityId: pbId,
    });
  });

  it('[P1-6] memory source coerces invalid values (sync/owner/empty) to manual while preserving DB CHECK allowlist values', async () => {
    process.env['AUTH_MODE'] = 'wechat';

    // 1. Schema default + coercion
    expect(bundleMemorySchema.parse({ rule: '默认来源测试' }).source).toBe('manual');
    expect(bundleMemorySchema.parse({ rule: '旧同步来源', source: 'sync' }).source).toBe('manual');
    expect(bundleMemorySchema.parse({ rule: '旧 owner 来源', source: 'owner' }).source).toBe('manual');
    expect(sanitizeMemorySource('')).toBe('manual');
    expect(sanitizeMemorySource(null)).toBe('manual');
    for (const valid of MEMORY_SOURCE_ALLOWLIST) {
      expect(bundleMemorySchema.parse({ rule: `valid-${valid}`, source: valid }).source).toBe(valid);
    }

    // 2. Direct memoriesAdapter.applyPlan coercion (even if raw plan bypasses Zod)
    const insertedRows: Record<string, unknown>[] = [];
    const directCtx = {
      db: {
        from: () => ({
          insert: async (rows: Record<string, unknown>[]) => {
            insertedRows.push(...rows);
            return { error: null };
          },
        }),
      },
      userId: 'u1',
      loaded: { memories: [] },
      pbIdByNormTitle: new Map<string, string>(),
    } as unknown as SyncApplyContext;

    const baseMem = bundleMemorySchema.parse({ rule: '基础规则' });
    await memoriesAdapter.applyPlan(directCtx, {
      memoriesToInsert: [
        { ...baseMem, rule: 'r1', source: 'sync' },
        { ...baseMem, rule: 'r2', source: 'owner' },
        { ...baseMem, rule: 'r3', source: 'task_step' },
        { ...baseMem, rule: 'r4', source: '' },
      ],
      memoriesToUpdate: [],
      memoryIdsToDelete: [],
      stats: { added: 4, updated: 0, deleted: 0, skipped: 0, renamed: 0 },
    });
    expect(insertedRows.map((r) => r['source'])).toEqual(['manual', 'manual', 'task_step', 'manual']);
    for (const r of insertedRows) {
      expect(MEMORY_SOURCE_ALLOWLIST.has(String(r['source']))).toBe(true);
    }

    // 3. exportWorkspaceBundle coerces stale/null DB source values on export
    const { caller, tables } = createInMemoryCaller();
    tables['workbench_memories']!.push(
      { id: 'm1', rule: 'db-null-source', target: 'preference', status: 'confirmed', source: null, updated_at: '2026-12-10T09:00:00Z' },
      { id: 'm2', rule: 'db-sync-source', target: 'preference', status: 'confirmed', source: 'sync', updated_at: '2026-12-10T09:00:00Z' },
      { id: 'm3', rule: 'db-valid-source', target: 'preference', status: 'confirmed', source: 'task_tune', updated_at: '2026-12-10T09:00:00Z' },
    );
    const exported = await exportWorkspaceBundle(caller);
    expect(exported.memories.map((m) => m.source)).toEqual(['manual', 'manual', 'task_tune']);
  });

  it('[P1-7] bidirectional sync & push do at most 1 bounded re-pull -> re-push retry on HTTP 409, parse { error }, and preserve changedLocal on pull-then-push-fail', async () => {
    process.env['AUTH_MODE'] = 'local';
    let postMode: 'once_409_then_ok' | 'always_409' | 'always_500' = 'once_409_then_ok';
    let getBundleCount = 0;
    let postBundleCount = 0;
    let origin = '';

    const cloudBundle = emptyBundle({
      sourceEdition: 'wechat',
      materials: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          kind: 'knowledge',
          title: '云端最新文档',
          category: '业务',
          content: '来自云端',
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });

    const srv = createServer(async (req, res) => {
      const u = new URL(req.url || '/', origin);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      if (u.pathname === '/api/sync/watermark' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ watermark: 'wm-r3-1' }));
        return;
      }
      if (u.pathname === '/api/sync/bundle' && req.method === 'GET') {
        getBundleCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ bundle: cloudBundle }));
        return;
      }
      if (u.pathname === '/api/sync/bundle' && req.method === 'POST') {
        postBundleCount += 1;
        if (postMode === 'always_500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '云端数据库写入异常' }));
          return;
        }
        if (postMode === 'always_409' || (postMode === 'once_409_then_ok' && postBundleCount === 1)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '任务「冲突测试」已在其他页面变化，请刷新后重试同步' }));
          return;
        }
        const zero = { added: 0, updated: 0, deleted: 0, skipped: 1, renamed: 0 };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            applied: {
              materials: zero,
              foldersAdded: 0,
              playbooks: zero,
              skills: zero,
              memories: zero,
              tasks: zero,
              results: zero,
              conflicts: zero,
              totalAdded: 0,
              totalUpdated: 0,
              totalDeleted: 0,
              totalSkipped: 1,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    servers.push(srv);
    const { port } = srv.address() as { port: number };
    origin = `http://127.0.0.1:${port}`;

    const writeConfig = () => {
      const dir = makeTempDir('xiansuo-r3-p17-');
      process.env['XIANSHUO_DATA_DIR'] = dir;
      writeFileSync(join(dir, 'mirror-config.json'), JSON.stringify({ enabled: false }));
      const filePath = join(dir, 'cloud-sync.json');
      writeFileSync(
        filePath,
        JSON.stringify({
          cloudUrl: origin,
          accessToken: 'tok-1',
          refreshToken: 'rt-1',
          expiresAt: Date.now() + 3600_000,
        }),
      );
      return filePath;
    };

    // Scenario A: 409 on first push -> 1 bounded re-pull -> retry push succeeds
    {
      postMode = 'once_409_then_ok';
      getBundleCount = 0;
      postBundleCount = 0;
      const { caller } = createInMemoryCaller();
      const res = await runBidirectionalSync(caller, { filePath: writeConfig() });
      expect(res.ok).toBe(true);
      expect(res.changedLocal).toBe(true);
      expect(getBundleCount).toBe(2);
      expect(postBundleCount).toBe(2);
    }

    // Scenario B: persistent 409 -> stops strictly after 1 retry (2 POSTs total), parses { error }, preserves changedLocal: true
    {
      postMode = 'always_409';
      getBundleCount = 0;
      postBundleCount = 0;
      const { caller } = createInMemoryCaller();
      const res = await runBidirectionalSync(caller, { filePath: writeConfig() });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('error');
      expect(getBundleCount).toBe(2);
      expect(postBundleCount).toBe(2);
      expect(res.changedLocal).toBe(true);
      expect(res.pulled?.materials.added).toBe(1);
      expect(res.error).toContain('HTTP 409');
      expect(res.error).toContain('任务「冲突测试」已在其他页面变化，请刷新后重试同步');
    }

    // Scenario C: pull succeeds changing local DB, then push fails with 500 -> changedLocal: true still returned
    {
      postMode = 'always_500';
      getBundleCount = 0;
      postBundleCount = 0;
      const { caller } = createInMemoryCaller();
      const res = await runBidirectionalSync(caller, { filePath: writeConfig() });
      expect(res.ok).toBe(false);
      expect(res.changedLocal).toBe(true);
      expect(res.pulled?.materials.added).toBe(1);
      expect(res.error).toContain('云端数据库写入异常');
      expect(postBundleCount).toBe(1);
    }

    // Scenario D: runCloudSyncPush also does exactly 1 bounded re-pull -> re-push retry on persistent 409
    {
      postMode = 'always_409';
      getBundleCount = 0;
      postBundleCount = 0;
      const { caller } = createInMemoryCaller();
      await expect(runCloudSyncPush(caller, { filePath: writeConfig() })).rejects.toThrow(
        /HTTP 409.*任务「冲突测试」已在其他页面变化/,
      );
      expect(getBundleCount).toBe(1);
      expect(postBundleCount).toBe(2);
    }
  });

  it('[P1-7] bidirectional sync retries once on local SyncConflictError during pull and converges', async () => {
    process.env['AUTH_MODE'] = 'local';
    const taskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    let getBundleCount = 0;
    let postBundleCount = 0;
    let origin = '';

    const remoteTaskState = initialTask('本地拉取并发任务', {});
    const cloudBundle = emptyBundle({
      sourceEdition: 'wechat',
      tasks: [
        {
          id: taskId,
          title: '本地拉取并发任务',
          state: remoteTaskState,
          revision: 3,
          project: '获客',
          priority: 'high',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-10T08:00:00Z',
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
    });

    const srv = createServer(async (req, res) => {
      const u = new URL(req.url || '/', origin);
      for await (const _ of req) { /* drain */ }
      if (u.pathname === '/api/sync/watermark') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ watermark: 'wm-pull-conflict' }));
        return;
      }
      if (u.pathname === '/api/sync/bundle' && req.method === 'GET') {
        getBundleCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ bundle: cloudBundle }));
        return;
      }
      if (u.pathname === '/api/sync/bundle' && req.method === 'POST') {
        postBundleCount += 1;
        const zero = { added: 0, updated: 0, deleted: 0, skipped: 1, renamed: 0 };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            applied: {
              materials: zero,
              foldersAdded: 0,
              playbooks: zero,
              skills: zero,
              memories: zero,
              tasks: zero,
              results: zero,
              conflicts: zero,
              totalAdded: 0,
              totalUpdated: 0,
              totalDeleted: 0,
              totalSkipped: 1,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    servers.push(srv);
    const { port } = srv.address() as { port: number };
    origin = `http://127.0.0.1:${port}`;

    const dir = makeTempDir('xiansuo-r3-pull-conflict-');
    process.env['XIANSHUO_DATA_DIR'] = dir;
    writeFileSync(join(dir, 'mirror-config.json'), JSON.stringify({ enabled: false }));
    const filePath = join(dir, 'cloud-sync.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        cloudUrl: origin,
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        expiresAt: Date.now() + 3600_000,
      }),
    );

    const mem = createInMemoryCaller();
    mem.tables['workbench_tasks']!.push({
      id: taskId,
      owner_id: 'u1',
      title: '本地拉取并发任务',
      state: remoteTaskState,
      revision: 1,
      project: '',
      priority: 'medium',
      horizon: 'short',
      created_at: '2026-12-10T08:00:00Z',
      updated_at: '2026-12-10T08:30:00Z',
    });

    // Inject a 0-row optimistic-lock miss on the very first workbench_tasks update (simulating another local tab)
    let injectedLocalConflict = false;
    const rawFrom = (mem.caller as { db: { from: (t: string) => Record<string, unknown> } }).db.from;
    (mem.caller as { db: { from: (t: string) => Record<string, unknown> } }).db.from = (table: string) => {
      const chain = rawFrom(table);
      if (table !== 'workbench_tasks') return chain;
      let isUpdate = false;
      const origUpdate = chain['update'] as (v: unknown) => unknown;
      chain['update'] = (v: unknown) => {
        isUpdate = true;
        return origUpdate(v);
      };
      const origThen = chain['then'] as (resolve: (v: { data: unknown[]; error: null; count: number }) => void) => void;
      chain['then'] = (resolve: (v: { data: unknown[]; error: null; count: number }) => void) => {
        if (isUpdate && !injectedLocalConflict) {
          injectedLocalConflict = true;
          resolve({ data: [], error: null, count: 0 });
          return;
        }
        origThen(resolve);
      };
      return chain;
    };

    const res = await runBidirectionalSync(mem.caller, { filePath });
    expect(injectedLocalConflict).toBe(true);
    expect(res.ok).toBe(true);
    expect(getBundleCount).toBe(2);
    expect(postBundleCount).toBe(1);
    expect(mem.tables['workbench_tasks']![0]!['revision']).toBe(3);
  });

  it('[P1-8] multi-chunk split places tombstones in final chunk and co-locates each taskMeta with its task (preventing premature deletion)', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const pbAliveId = '22222222-2222-4222-8222-222222222221';
    const pbDeadId = '22222222-2222-4222-8222-222222222222';
    const t1Id = '33333333-3333-4333-8333-333333333331';
    const t2Id = '33333333-3333-4333-8333-333333333332';
    const orphanId = '33333333-3333-4333-8333-333333333399';

    const bigBundle = emptyBundle({
      materials: [
        { id: 'm1', kind: 'knowledge', title: '长资料1', category: '业务', content: '甲'.repeat(2200), updated_at: '2026-12-10T09:00:00Z' },
        { id: 'm2', kind: 'knowledge', title: '长资料2', category: '业务', content: '乙'.repeat(2200), updated_at: '2026-12-10T09:00:00Z' },
      ],
      playbooks: [
        {
          id: pbAliveId,
          title: '重建后的 SOP',
          purpose: '更新于 10:00，不应被 09:00 墓碑误删',
          status: 'fixed',
          current_version: 2,
          revision: 2,
          updated_at: '2026-12-10T10:00:00Z',
          versions: [
            { version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T08:00:00Z' },
            { version: 2, steps: [STEP_V1, STEP_V2], change_note: 'v2', created_at: '2026-12-10T10:00:00Z' },
          ],
        },
      ],
      tasks: [
        {
          id: t1Id,
          title: '分片任务一',
          state: initialTask('分片任务一：' + '丙'.repeat(1600), {}),
          revision: 2,
          project: 'P1',
          priority: 'high',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-10T08:00:00Z',
          updated_at: '2026-12-10T10:00:00Z',
        },
        {
          id: t2Id,
          title: '分片任务二',
          state: initialTask('分片任务二：' + '丁'.repeat(1600), {}),
          revision: 2,
          project: 'P2',
          priority: 'medium',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-10T08:00:00Z',
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
      taskMeta: {
        [t1Id]: { dueDate: '2026-12-15', workflowStatus: 'in_progress', updatedAt: '2026-12-10T07:00:00Z' },
        [t2Id]: { dueDate: '2026-12-16', workflowStatus: 'review', updatedAt: '2026-12-10T07:00:00Z' },
        [orphanId]: { dueDate: '2026-12-20', workflowStatus: 'todo', updatedAt: '2026-12-10T10:00:00Z' },
      },
      tombstones: [
        { kind: 'playbook', id: pbAliveId, key: '重建后的 sop', deletedAt: '2026-12-10T09:00:00Z' },
        { kind: 'playbook', id: pbDeadId, key: '真正已删 sop', deletedAt: '2026-12-10T09:30:00Z' },
      ],
    });

    const chunks = splitWorkspaceBundleIntoChunks(bigBundle, 4096);
    expect(chunks.length).toBeGreaterThanOrEqual(4);

    // 1. All tombstones appear ONLY in the final chunk
    for (const c of chunks.slice(0, -1)) {
      expect(c.tombstones).toEqual([]);
    }
    const finalChunk = chunks[chunks.length - 1]!;
    expect(finalChunk.tombstones).toHaveLength(2);
    expect(finalChunk.taskMeta[orphanId]?.dueDate).toBe('2026-12-20');

    // 2. Each task's taskMeta is strictly co-located in the exact same chunk as the task
    const t1Idx = chunks.findIndex((c) => c.tasks.some((t) => t.id === t1Id));
    const t2Idx = chunks.findIndex((c) => c.tasks.some((t) => t.id === t2Id));
    expect(t1Idx).toBeGreaterThanOrEqual(0);
    expect(t2Idx).toBeGreaterThanOrEqual(0);
    expect(t1Idx).not.toBe(t2Idx);
    expect(chunks[t1Idx]!.taskMeta[t1Id]?.dueDate).toBe('2026-12-15');
    expect(chunks[t2Idx]!.taskMeta[t2Id]?.dueDate).toBe('2026-12-16');
    for (let i = 0; i < chunks.length; i += 1) {
      if (i !== t1Idx) expect(chunks[i]!.taskMeta[t1Id]).toBeUndefined();
      if (i !== t2Idx) expect(chunks[i]!.taskMeta[t2Id]).toBeUndefined();
    }

    // 3. End-to-end sequential chunk apply: pbAlive survives with v2, pbDead is deleted, and co-located taskMeta converges via updatedTaskIds
    const { caller, tables } = createInMemoryCaller();
    tables['workbench_playbooks']!.push(
      { id: pbAliveId, title: '重建后的 SOP', purpose: '旧', status: 'trial', current_version: 1, revision: 1, created_at: '2026-12-10T08:00:00Z' },
      { id: pbDeadId, title: '真正已删 SOP', purpose: '待删', status: 'trial', current_version: 1, revision: 1, created_at: '2026-12-10T08:00:00Z' },
    );
    tables['workbench_versions']!.push(
      { id: 'v-a1', playbook_id: pbAliveId, version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T08:00:00Z' },
      { id: 'v-d1', playbook_id: pbDeadId, version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T08:00:00Z' },
    );
    tables['workbench_tasks']!.push({
      id: t1Id,
      title: '分片任务一',
      state: initialTask('分片任务一旧版', {}),
      revision: 1,
      project: '',
      priority: 'low',
      horizon: 'short',
      created_at: '2026-12-10T08:00:00Z',
      updated_at: '2026-12-10T08:00:00Z',
    });
    // Local taskMeta has a newer updatedAt than incoming taskMeta, so incoming ONLY wins if t1 is in ctx.updatedTaskIds in the SAME chunk!
    (tables['workbench_settings']![0]!['kb'] as Record<string, unknown>)['taskMeta'] = {
      [t1Id]: { dueDate: '2026-12-11', workflowStatus: 'todo', updatedAt: '2026-12-10T09:00:00Z' },
    };

    for (const chunk of chunks) {
      await applyWorkspaceBundleImport(caller, chunk, { mode: 'converge' });
    }

    expect(tables['workbench_playbooks']!.map((p) => p['id'])).toEqual([pbAliveId]);
    expect(tables['workbench_playbooks']![0]!['current_version']).toBe(2);
    const syncedTaskMeta = (tables['workbench_settings']![0]!['kb'] as { taskMeta: Record<string, { dueDate?: string }> }).taskMeta;
    expect(syncedTaskMeta[t1Id]?.dueDate).toBe('2026-12-15');
    expect(syncedTaskMeta[t2Id]?.dueDate).toBe('2026-12-16');
    expect(syncedTaskMeta[orphanId]?.dueDate).toBe('2026-12-20');
  });

  it('[P2-8] equal-revision convergence bumps revision by +1 for tasks and playbooks and converges without ping-pong', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    const taskId = '44444444-4444-4444-8444-444444444444';
    const pbStatusId = '55555555-5555-4555-8555-555555555551';
    const pbVerId = '55555555-5555-4555-8555-555555555552';
    const pbPurposeId = '55555555-5555-4555-8555-555555555553';

    const existing: ExistingWorkspaceState = {
      ...emptyExisting(),
      tasks: [
        {
          id: taskId,
          title: '同版本任务',
          fingerprint: 'fp-old',
          revision: 3,
          updated_at: '2026-12-10T08:00:00Z',
          project: '',
          priority: 'medium',
          horizon: 'short',
        },
      ],
      playbooks: [
        {
          id: pbStatusId,
          title: '同版本固化 SOP',
          purpose: '说明',
          status: 'trial',
          current_version: 1,
          revision: 2,
          updated_at: '2026-12-10T08:00:00Z',
          stepsFingerprint: playbookStepsFingerprint([STEP_V1]),
          versions: [{ version: 1, stepsFingerprint: playbookStepsFingerprint([STEP_V1]), created_at: '2026-12-10T08:00:00Z' }],
        },
        {
          id: pbVerId,
          title: '同版本补版本 SOP',
          purpose: '说明',
          status: 'trial',
          current_version: 1,
          revision: 2,
          updated_at: '2026-12-10T08:00:00Z',
          stepsFingerprint: playbookStepsFingerprint([STEP_V1]),
          versions: [{ version: 1, stepsFingerprint: playbookStepsFingerprint([STEP_V1]), created_at: '2026-12-10T08:00:00Z' }],
        },
        {
          id: pbPurposeId,
          title: '同版本改说明 SOP',
          purpose: '旧说明',
          status: 'trial',
          current_version: 1,
          revision: 2,
          updated_at: '2026-12-10T08:00:00Z',
          stepsFingerprint: playbookStepsFingerprint([STEP_V1]),
          versions: [{ version: 1, stepsFingerprint: playbookStepsFingerprint([STEP_V1]), created_at: '2026-12-10T08:00:00Z' }],
        },
      ],
    };

    const incoming = emptyBundle({
      tasks: [
        {
          id: taskId,
          title: '同版本任务',
          state: { ...initialTask('同版本任务', {}), status: 'done' },
          revision: 3,
          project: '获客',
          priority: 'high',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-10T07:00:00Z',
          updated_at: '2026-12-10T09:00:00Z',
        },
      ],
      playbooks: [
        {
          id: pbStatusId,
          title: '同版本固化 SOP',
          purpose: '说明',
          status: 'fixed',
          current_version: 1,
          revision: 2,
          updated_at: '2026-12-10T09:00:00Z',
          versions: [{ version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T08:00:00Z' }],
        },
        {
          id: pbVerId,
          title: '同版本补版本 SOP',
          purpose: '说明',
          status: 'trial',
          current_version: 2,
          revision: 2,
          updated_at: '2026-12-10T09:00:00Z',
          versions: [
            { version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T08:00:00Z' },
            { version: 2, steps: [STEP_V1, STEP_V2], change_note: 'v2', created_at: '2026-12-10T09:00:00Z' },
          ],
        },
        {
          id: pbPurposeId,
          title: '同版本改说明 SOP',
          purpose: '新说明',
          status: 'trial',
          current_version: 1,
          revision: 2,
          updated_at: '2026-12-10T09:00:00Z',
          versions: [{ version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T09:00:00Z' }],
        },
      ],
    });

    const plan = planWorkspaceBundleImport(incoming, existing, { mode: 'converge' });
    expect(plan.tasksToUpdate).toHaveLength(1);
    expect(plan.tasksToUpdate[0]).toMatchObject({ id: taskId, expectedRevision: 3, revision: 4 });

    expect(plan.playbooksToUpdate).toHaveLength(3);
    for (const id of [pbStatusId, pbVerId, pbPurposeId]) {
      const upd = plan.playbooksToUpdate.find((u) => u.id === id);
      expect(upd).toMatchObject({ id, expectedRevision: 2, revision: 3 });
    }

    // Two-peer full round-trip: converges to rev+1 on both peers with 0 updates on second round (no ping-pong)
    const peerA = createInMemoryCaller();
    const peerB = createInMemoryCaller();
    peerA.tables['workbench_tasks']!.push({
      id: taskId,
      title: '同版本任务',
      state: initialTask('同版本任务', {}),
      revision: 3,
      project: '',
      priority: 'medium',
      horizon: 'short',
      created_at: '2026-12-10T07:00:00Z',
      updated_at: '2026-12-10T08:00:00Z',
    });
    peerB.tables['workbench_tasks']!.push({
      id: taskId,
      title: '同版本任务',
      state: { ...initialTask('同版本任务', {}), status: 'done' },
      revision: 3,
      project: '获客',
      priority: 'high',
      horizon: 'short',
      created_at: '2026-12-10T07:00:00Z',
      updated_at: '2026-12-10T09:00:00Z',
    });
    peerA.tables['workbench_playbooks']!.push({
      id: pbStatusId,
      title: '同版本固化 SOP',
      purpose: '说明',
      status: 'trial',
      current_version: 1,
      revision: 2,
      created_at: '2026-12-10T08:00:00Z',
    });
    peerA.tables['workbench_versions']!.push({
      id: 'va1',
      playbook_id: pbStatusId,
      version: 1,
      steps: [STEP_V1],
      change_note: 'v1',
      created_at: '2026-12-10T08:00:00Z',
    });
    peerB.tables['workbench_playbooks']!.push({
      id: pbStatusId,
      title: '同版本固化 SOP',
      purpose: '说明',
      status: 'fixed',
      current_version: 1,
      revision: 2,
      created_at: '2026-12-10T08:00:00Z',
    });
    peerB.tables['workbench_versions']!.push({
      id: 'vb1',
      playbook_id: pbStatusId,
      version: 1,
      steps: [STEP_V1],
      change_note: 'v1',
      created_at: '2026-12-10T08:00:00Z',
    });

    await applyWorkspaceBundleImport(peerA.caller, await exportWorkspaceBundle(peerB.caller), { mode: 'converge' });
    expect(peerA.tables['workbench_tasks']![0]!['revision']).toBe(4);
    expect(peerA.tables['workbench_playbooks']![0]!['revision']).toBe(3);

    await applyWorkspaceBundleImport(peerB.caller, await exportWorkspaceBundle(peerA.caller), { mode: 'converge' });
    expect(peerB.tables['workbench_tasks']![0]!['revision']).toBe(4);
    expect(peerB.tables['workbench_playbooks']![0]!['revision']).toBe(3);

    const round2A = await previewWorkspaceBundleImport(peerA.caller, await exportWorkspaceBundle(peerB.caller), { mode: 'converge' });
    const round2B = await previewWorkspaceBundleImport(peerB.caller, await exportWorkspaceBundle(peerA.caller), { mode: 'converge' });
    expect(round2A.totalUpdated).toBe(0);
    expect(round2B.totalUpdated).toBe(0);
  });

  it('[P1-7] useCloudAutoSync calls wb.refresh() whenever res.changedLocal is true even when !res.ok', async () => {
    runBiHookMock.mockResolvedValueOnce({
      ok: false,
      skipped: false,
      offline: false,
      reason: 'error',
      pulled: {
        materials: { added: 1, updated: 0, deleted: 0, skipped: 0, renamed: 0 },
        foldersAdded: 0,
        playbooks: { added: 0, updated: 0, deleted: 0, skipped: 0, renamed: 0 },
        skills: { added: 0, updated: 0, deleted: 0, skipped: 0, renamed: 0 },
        memories: { added: 0, updated: 0, deleted: 0, skipped: 0, renamed: 0 },
        tasks: { added: 0, updated: 0, deleted: 0, skipped: 0, renamed: 0 },
        results: { added: 0, updated: 0, deleted: 0, skipped: 0, renamed: 0 },
        conflicts: { added: 0, updated: 0, deleted: 0, skipped: 0, renamed: 0 },
        totalAdded: 1,
        totalUpdated: 0,
        totalDeleted: 0,
        totalSkipped: 0,
      },
      pushed: null,
      changedLocal: true,
      changedRemote: false,
      lastSyncAt: null,
      error: '推送到云端失败（HTTP 409）：任务已在其他页面变化',
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);

    const { result } = renderHook(() => useCloudAutoSync(true), { wrapper });
    await waitFor(() => expect(result.current.status?.connected).toBe(true));

    await act(async () => {
      await result.current.syncNow();
    });

    expect(wbRefreshMock).toHaveBeenCalledTimes(1);
    expect(result.current.phase).toBe('error');
    expect(result.current.lastError).toContain('HTTP 409');
  });
});
