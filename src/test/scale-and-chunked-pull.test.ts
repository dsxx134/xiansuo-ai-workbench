import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getLocalCloudSyncStatus,
  mergeWorkspaceBundleChunks,
  previewCloudSyncPull,
  runBidirectionalSync,
  runCloudSyncPull,
} from '@/lib/local-cloud-sync.server';
import { reapStaleWorkAndJobs } from '@/lib/task-execution.server';
import { getTask } from '@/lib/task-repo.server';
import { applyAction, initialTask, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';
import {
  splitWorkspaceBundleIntoChunks,
  workspaceBundleSchema,
  type WorkspaceBundle,
} from '@/lib/workspace-bundle';
import {
  getCloudSyncStatusFn,
  runBidirectionalSyncFn,
} from '@/lib/workspace-bundle.functions';
import {
  clearChunkPullCacheForTest,
  handleSyncBundleGet,
} from '@/routes/api/sync/bundle';

const wbRefreshMock = vi.fn(async () => undefined);
const runBiHookMock = vi.fn();
let hookStatusMock = {
  supported: true,
  cloudUrl: 'https://work.xiansuoai.com',
  defaultCloudUrl: 'https://work.xiansuoai.com',
  connected: true,
  autoSyncEnabled: true,
  lastPushAt: null as string | null,
  lastPullAt: null as string | null,
  lastSyncAt: null as string | null,
  lastError: null as string | null,
};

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
      if (fn === getCloudSyncStatusFn) return async () => hookStatusMock;
      if (fn === runBidirectionalSyncFn) return runBiHookMock;
      return async () => ({});
    },
  };
});

import {
  AUTO_SYNC_INTERVAL_MS,
  AUTO_SYNC_MAX_BACKOFF_MS,
  nextAutoSyncBackoffMs,
  useCloudAutoSync,
} from '@/hooks/use-cloud-auto-sync';

const ORIG_AUTH_MODE = process.env['AUTH_MODE'];
const ORIG_DATA_DIR = process.env['XIANSHUO_DATA_DIR'];
const ORIG_DATABASE_URL = process.env['DATABASE_URL'];
const ORIG_PG_POOL_MAX = process.env['PG_POOL_MAX'];
const tempDirs: string[] = [];
const servers: Server[] = [];

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const SOP_ID = '33333333-3333-4333-8333-333333333333';
const PIC = {
  name: 'sample.png',
  dataUrl:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
};

const STEP_V1: WorkflowStep = {
  id: 's1',
  title: '步骤一',
  detail: '原版做法',
  kind: 'work',
  requiresConfirmation: true,
  pauseOnQuestion: false,
  needs: [],
  ask: '',
  output: '文档',
  outputName: '',
  outputPath: '',
  skill: null,
};

const STEP_V2: WorkflowStep = { ...STEP_V1, id: 's2', title: '步骤二', detail: '后续步骤' };

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function emptyBundle(overrides: Record<string, unknown> = {}): WorkspaceBundle {
  return workspaceBundleSchema.parse({
    version: 1,
    exportedAt: '2026-12-10T10:00:00Z',
    sourceEdition: 'wechat',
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
        owner_id: USER_A,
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
    let rangeFrom = 0;
    let lim: number | null = null;
    let orderCol: string | null = null;
    let orderAsc = true;
    const filters: ((r: Record<string, unknown>) => boolean)[] = [];

    const run = () => {
      const store = tables[table] ?? [];
      if (op === 'insert') {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          const rec = item as Record<string, unknown>;
          const row = {
            id: typeof rec['id'] === 'string' && rec['id'] ? rec['id'] : nextId(),
            owner_id: USER_A,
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
          tables['workbench_versions'] = (tables['workbench_versions'] ?? []).filter(
            (v) => !rmIds.has(v['playbook_id']),
          );
        }
        return removed;
      }
      if (op === 'upsert') {
        const row = payload as Record<string, unknown>;
        if (store.length) Object.assign(store[0]!, { updated_at: new Date().toISOString(), ...row });
        else store.push({ updated_at: new Date().toISOString(), ...row });
        return store;
      }
      let matched = store.filter((r) => filters.every((fn) => fn(r)));
      if (orderCol) {
        const col = orderCol;
        matched = [...matched].sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      return matched;
    };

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
      delete: () => {
        op = 'delete';
        return chain;
      },
      upsert: (v: unknown) => {
        op = 'upsert';
        payload = v;
        return chain;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return chain;
      },
      neq: (col: string, val: unknown) => {
        filters.push((r) => r[col] !== val);
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]));
        return chain;
      },
      is: (col: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) === val);
        return chain;
      },
      not: (col: string, _op: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) !== val);
        return chain;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return chain;
      },
      limit: (n: number) => {
        rangeFrom = 0;
        lim = n;
        return chain;
      },
      range: (from: number, to: number) => {
        rangeFrom = from;
        lim = to - from + 1;
        return chain;
      },
      single: async () => {
        const all = run();
        const sliced = lim !== null ? all.slice(rangeFrom, rangeFrom + lim) : all.slice(rangeFrom);
        return { data: sliced[0] ?? null, error: sliced[0] ? null : { message: 'not found' } };
      },
      maybeSingle: async () => {
        const all = run();
        const sliced = lim !== null ? all.slice(rangeFrom, rangeFrom + lim) : all.slice(rangeFrom);
        return { data: sliced[0] ?? null, error: null };
      },
      then: (resolve: (v: { data: Record<string, unknown>[]; error: null; count: number }) => void) => {
        const all = run();
        const sliced = lim !== null ? all.slice(rangeFrom, rangeFrom + lim) : all.slice(rangeFrom);
        resolve({ data: sliced, error: null, count: all.length });
      },
    };
    return chain;
  }

  return {
    caller: {
      db: {
        from: (t: string) => buildQuery(t),
        rpc: async (name: string, args: Record<string, unknown>) => {
          if (name === 'apply_workbench_task') {
            const id = String(args['p_id'] ?? '');
            const rev = Number(args['p_revision'] ?? -1);
            const row = tables['workbench_tasks']!.find((t) => t['id'] === id);
            if (!row || Number(row['revision']) !== rev) {
              return { data: null, error: { message: '任务已在其他页面变化，请刷新后重试' } };
            }
            row['state'] = args['p_state'];
            row['revision'] = rev + 1;
            row['updated_at'] = new Date().toISOString();
            return { data: rev + 1, error: null };
          }
          if (name === 'delete_workbench_tasks') {
            const ids = new Set((args['p_ids'] as string[]) ?? []);
            const before = tables['workbench_tasks']!.length;
            tables['workbench_tasks'] = tables['workbench_tasks']!.filter((t) => !ids.has(String(t['id'])));
            return { data: before - tables['workbench_tasks']!.length, error: null };
          }
          return { data: 0, error: null };
        },
      },
      userId: USER_A,
    } as never,
    tables,
  };
}

function makeStaleWorkingStateWithImage(workingSince: string): TaskState {
  let st = applyAction(initialTask('沉底卡死任务'), {
    type: 'understood',
    payload: {
      goal: 'g',
      materials: [],
      deliverables: ['d'],
      question: null,
      questionWhy: '',
      options: [],
      basis: 'b',
      materialIds: [],
      steps: [STEP_V1, STEP_V2],
      playbookId: SOP_ID,
      playbookVersion: 1,
      playbookTitle: '标准 SOP',
      sopSource: 'own',
    },
  });
  st = applyAction(st, { type: 'start' });
  st = applyAction(st, { type: 'tick' });
  st = applyAction(st, { type: 'claim', target: 's1' });
  st = applyAction(st, {
    type: 'output',
    payload: {
      stepId: 's1',
      title: '首步图文',
      summary: 's',
      content: '',
      items: [{ title: '第1条', body: '正文' }],
      questions: [],
    },
  });
  st = applyAction(st, { type: 'itemImages', stepId: 's1', itemId: 's1-1', images: [PIC] });
  const dec = st.decisions.find((d) => !d.resolved)!;
  st = applyAction(st, { type: 'resolve', id: dec.id, option: dec.options[0]!.id });
  st = applyAction(st, { type: 'tick' });
  st = applyAction(st, { type: 'claim', target: 's2' });
  return { ...st, images: [PIC], working: 's2', workingSince };
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法分配临时端口')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

afterEach(async () => {
  vi.useRealTimers();
  clearChunkPullCacheForTest();
  if (ORIG_AUTH_MODE === undefined) delete process.env['AUTH_MODE'];
  else process.env['AUTH_MODE'] = ORIG_AUTH_MODE;
  if (ORIG_DATA_DIR === undefined) delete process.env['XIANSHUO_DATA_DIR'];
  else process.env['XIANSHUO_DATA_DIR'] = ORIG_DATA_DIR;
  if (ORIG_DATABASE_URL === undefined) delete process.env['DATABASE_URL'];
  else process.env['DATABASE_URL'] = ORIG_DATABASE_URL;
  if (ORIG_PG_POOL_MAX === undefined) delete process.env['PG_POOL_MAX'];
  else process.env['PG_POOL_MAX'] = ORIG_PG_POOL_MAX;
  wbRefreshMock.mockClear();
  runBiHookMock.mockReset();
  hookStatusMock = {
    supported: true,
    cloudUrl: 'https://work.xiansuoai.com',
    defaultCloudUrl: 'https://work.xiansuoai.com',
    connected: true,
    autoSyncEnabled: true,
    lastPushAt: null,
    lastPullAt: null,
    lastSyncAt: null,
    lastError: null,
  };
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P3-A 1/4: useCloudAutoSync 指数退避与恢复重置', () => {
  it('nextAutoSyncBackoffMs 严格按 60s -> 120s -> 240s -> 480s -> 900s 递增封顶并安全兜底异常入参', () => {
    expect(AUTO_SYNC_INTERVAL_MS).toBe(60_000);
    expect(AUTO_SYNC_MAX_BACKOFF_MS).toBe(900_000);
    expect(nextAutoSyncBackoffMs(0)).toBe(60_000);
    expect(nextAutoSyncBackoffMs(1)).toBe(120_000);
    expect(nextAutoSyncBackoffMs(2)).toBe(240_000);
    expect(nextAutoSyncBackoffMs(3)).toBe(480_000);
    expect(nextAutoSyncBackoffMs(4)).toBe(900_000);
    expect(nextAutoSyncBackoffMs(5)).toBe(900_000);
    expect(nextAutoSyncBackoffMs(100)).toBe(900_000);
    expect(nextAutoSyncBackoffMs(-3)).toBe(60_000);
    expect(nextAutoSyncBackoffMs(Number.NaN)).toBe(60_000);
  });

  it('连续失败时按退避间隔节流，并在 online 事件、成功同步或手动 syncNow 时立即重置回 60s', async () => {
    vi.useFakeTimers();
    const failResp = {
      ok: false,
      skipped: false,
      offline: true,
      reason: 'error' as const,
      pulled: null,
      pushed: null,
      changedLocal: false,
      changedRemote: false,
      lastSyncAt: null,
      error: 'network error',
    };
    const okResp = {
      ok: true,
      skipped: true,
      offline: false,
      reason: 'up_to_date' as const,
      pulled: null,
      pushed: null,
      changedLocal: false,
      changedRemote: false,
      lastSyncAt: '2026-12-10T10:00:00Z',
    };

    runBiHookMock
      .mockResolvedValueOnce(failResp) // #1 startup -> failures = 1 (next = 120s)
      .mockResolvedValueOnce(failResp) // #2 at +120s -> failures = 2 (next = 240s)
      .mockResolvedValueOnce(okResp)   // #3 triggered by window online -> failures = 0 (next = 60s)
      .mockResolvedValueOnce(failResp) // #4 at +60s -> failures = 1 (next = 120s)
      .mockResolvedValueOnce(okResp)   // #5 triggered by manual syncNow -> failures = 0 (next = 60s)
      .mockResolvedValue(okResp);      // #6 at +60s

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);

    const { result, unmount } = renderHook(() => useCloudAutoSync(true), { wrapper });

    // 等待 React Query 内部 notifyManager timer 完成首帧状态加载
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.status?.autoSyncEnabled).toBe(true);

    // 4s 启动首次同步 -> 失败，failures = 1
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(runBiHookMock).toHaveBeenCalledTimes(1);

    // 仅过 60s 绝不再打接口（已退避到 120s）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(runBiHookMock).toHaveBeenCalledTimes(1);

    // 再过 60s（合计 120s）触发第 2 次 -> 失败，failures = 2（下次 240s）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(runBiHookMock).toHaveBeenCalledTimes(2);

    // 过 120s 仍不触发（退避至 240s）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(runBiHookMock).toHaveBeenCalledTimes(2);

    // 浏览器触发 online 事件 -> 立即清零退避并执行第 3 次（成功）
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(runBiHookMock).toHaveBeenCalledTimes(3);

    // 成功后恢复正常 60s 周期 -> 第 4 次在 60s 后准点触发并失败（failures = 1，退避 120s）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(runBiHookMock).toHaveBeenCalledTimes(4);

    // 手动点击 syncNow 立即清零退避并执行第 5 次（成功）
    await act(async () => {
      await result.current.syncNow();
    });
    expect(runBiHookMock).toHaveBeenCalledTimes(5);

    // 恢复 60s 周期 -> 第 6 次在 60s 后触发
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(runBiHookMock).toHaveBeenCalledTimes(6);

    unmount();
  });
});

describe('P3-A 2/4: GET /api/sync/bundle 分片拉取协议与客户端向后兼容闭环', () => {
  it('handleSyncBundleGet 支持默认整包、?chunked=1 按片拉取（含快照缓存与终片回收）、越界 404/非法 400 与 totalChunks=0', async () => {
    const pbAliveId = '44444444-4444-4444-8444-444444444441';
    const taskId = '55555555-5555-4555-8555-555555555551';
    const bigBundle = emptyBundle({
      folders: ['目录A', '目录B'],
      materials: [
        { id: 'm1', kind: 'knowledge', title: '长文档一', category: '目录A', content: '甲'.repeat(2400), updated_at: '2026-12-10T09:00:00Z' },
        { id: 'm2', kind: 'knowledge', title: '长文档二', category: '目录A', content: '乙'.repeat(2400), updated_at: '2026-12-10T09:05:00Z' },
        { id: 'm3', kind: 'knowledge', title: '长文档三', category: '目录B', content: '丙'.repeat(2400), updated_at: '2026-12-10T09:10:00Z' },
      ],
      playbooks: [
        {
          id: pbAliveId,
          title: '分片拉取 SOP',
          purpose: '说明',
          status: 'fixed',
          current_version: 1,
          revision: 1,
          updated_at: '2026-12-10T10:00:00Z',
          versions: [{ version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T10:00:00Z' }],
        },
      ],
      tasks: [
        {
          id: taskId,
          title: '分片拉取任务',
          state: initialTask('分片拉取任务正文：' + '丁'.repeat(1600), {}),
          revision: 2,
          project: '获客',
          priority: 'high',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-10T08:00:00Z',
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
      taskMeta: {
        [taskId]: { dueDate: '2026-12-20', workflowStatus: 'in_progress', updatedAt: '2026-12-10T10:00:00Z' },
      },
      tombstones: [
        { kind: 'material', id: 'dead-m', key: '已删资料', deletedAt: '2026-12-10T09:30:00Z' },
      ],
    });

    const caller = { db: {} as never, userId: USER_A };
    let exportCalls = 0;
    const deps = {
      resolveSyncCaller: async () => caller,
      exportWorkspaceBundle: async () => {
        exportCalls += 1;
        return bigBundle;
      },
      computeWorkspaceWatermark: async () => 'wm-chunked-v1',
    };

    // 1. 未认证返回 401
    const unauth = await handleSyncBundleGet(new Request('https://work.xiansuoai.com/api/sync/bundle'), {
      ...deps,
      resolveSyncCaller: async () => null,
    });
    expect(unauth.status).toBe(401);

    // 2. 默认不带 ?chunked=1 保持 100% 向后兼容并返回 { ok: true, bundle, watermark }
    const fullRes = await handleSyncBundleGet(new Request('https://work.xiansuoai.com/api/sync/bundle'), deps);
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as { ok: boolean; bundle: WorkspaceBundle; watermark: string };
    expect(fullBody.ok).toBe(true);
    expect(fullBody.watermark).toBe('wm-chunked-v1');
    expect(fullBody.bundle.materials).toHaveLength(3);

    // 3. 分片拉取 chunk=0..N-1：仅在 chunk=0 导出一次，后续分片命中短期快照缓存
    exportCalls = 0;
    const pulledChunks: WorkspaceBundle[] = [];
    const r0 = await handleSyncBundleGet(
      new Request('https://work.xiansuoai.com/api/sync/bundle?chunked=1&chunk=0&maxBytes=4096'),
      deps,
    );
    expect(r0.status).toBe(200);
    const b0 = (await r0.json()) as {
      ok: boolean;
      chunked: boolean;
      chunk: WorkspaceBundle;
      chunkIndex: number;
      totalChunks: number;
      watermark: string;
    };
    expect(b0.ok).toBe(true);
    expect(b0.chunked).toBe(true);
    expect(b0.chunkIndex).toBe(0);
    expect(b0.totalChunks).toBeGreaterThanOrEqual(4);
    expect(b0.watermark).toBe('wm-chunked-v1');
    pulledChunks.push(b0.chunk);

    for (let i = 1; i < b0.totalChunks; i += 1) {
      const ri = await handleSyncBundleGet(
        new Request(
          `https://work.xiansuoai.com/api/sync/bundle?chunked=1&chunk=${i}&maxBytes=4096&snapshot=${encodeURIComponent(b0.watermark)}`,
        ),
        deps,
      );
      expect(ri.status).toBe(200);
      const bi = (await ri.json()) as typeof b0;
      expect(bi.chunkIndex).toBe(i);
      expect(bi.totalChunks).toBe(b0.totalChunks);
      expect(bi.watermark).toBe('wm-chunked-v1');
      pulledChunks.push(bi.chunk);
    }
    expect(exportCalls).toBe(1);

    // 拼回后无任何资产丢失
    const reassembled = mergeWorkspaceBundleChunks(pulledChunks);
    expect(reassembled.materials.map((m) => m.title)).toEqual(['长文档一', '长文档二', '长文档三']);
    expect(reassembled.playbooks.map((p) => p.id)).toEqual([pbAliveId]);
    expect(reassembled.tasks.map((t) => t.id)).toEqual([taskId]);
    expect(reassembled.taskMeta[taskId]?.dueDate).toBe('2026-12-20');
    expect(reassembled.tombstones).toHaveLength(1);

    // 4. 越界返回 404，非法参数返回 400
    const oob = await handleSyncBundleGet(
      new Request(`https://work.xiansuoai.com/api/sync/bundle?chunked=1&chunk=${b0.totalChunks}&maxBytes=4096`),
      deps,
    );
    expect(oob.status).toBe(404);

    const badChunk = await handleSyncBundleGet(
      new Request('https://work.xiansuoai.com/api/sync/bundle?chunked=1&chunk=-1'),
      deps,
    );
    expect(badChunk.status).toBe(400);

    const badMax = await handleSyncBundleGet(
      new Request('https://work.xiansuoai.com/api/sync/bundle?chunked=1&chunk=0&maxBytes=0'),
      deps,
    );
    expect(badMax.status).toBe(400);

    // 5. totalChunks === 0 边界优雅处理
    const empty0 = await handleSyncBundleGet(
      new Request('https://work.xiansuoai.com/api/sync/bundle?chunked=1&chunk=0'),
      { ...deps, splitChunks: () => [] },
    );
    expect(empty0.status).toBe(200);
    expect(await empty0.json()).toMatchObject({
      ok: true,
      chunked: true,
      chunk: null,
      chunkIndex: 0,
      totalChunks: 0,
      watermark: 'wm-chunked-v1',
    });

    const empty1 = await handleSyncBundleGet(
      new Request('https://work.xiansuoai.com/api/sync/bundle?chunked=1&chunk=1'),
      { ...deps, splitChunks: () => [] },
    );
    expect(empty1.status).toBe(404);
  });

  it('local-cloud-sync 客户端支持多片拉取预览/落库、旧版整包无缝回退与 0 分片空响应', async () => {
    process.env['AUTH_MODE'] = 'local';
    const pbAliveId = '66666666-6666-4666-8666-666666666661';
    const pbDeadId = '66666666-6666-4666-8666-666666666662';
    const t1Id = '77777777-7777-4777-8777-777777777771';

    const remoteBundle = emptyBundle({
      folders: ['云端目录'],
      materials: [
        { id: 'rm1', kind: 'knowledge', title: '远端长文档A', category: '云端目录', content: 'A'.repeat(2400), updated_at: '2026-12-10T09:00:00Z' },
        { id: 'rm2', kind: 'knowledge', title: '远端长文档B', category: '云端目录', content: 'B'.repeat(2400), updated_at: '2026-12-10T09:05:00Z' },
        { id: 'rm3', kind: 'knowledge', title: '远端长文档C', category: '云端目录', content: 'C'.repeat(2400), updated_at: '2026-12-10T09:10:00Z' },
      ],
      playbooks: [
        {
          id: pbAliveId,
          title: '保留并升级的 SOP',
          purpose: '更新于 10:00',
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
          title: '远端任务一',
          state: initialTask('远端任务详情：' + 'T'.repeat(1600), {}),
          revision: 2,
          project: '增长',
          priority: 'high',
          horizon: 'short',
          playbook_title: '',
          created_at: '2026-12-10T08:00:00Z',
          updated_at: '2026-12-10T10:00:00Z',
        },
      ],
      taskMeta: {
        [t1Id]: { dueDate: '2026-12-25', workflowStatus: 'in_progress', updatedAt: '2026-12-10T10:00:00Z' },
      },
      tombstones: [
        { kind: 'playbook', id: pbAliveId, key: '保留并升级的 sop', deletedAt: '2026-12-10T09:00:00Z' },
        { kind: 'playbook', id: pbDeadId, key: '待删旧 sop', deletedAt: '2026-12-10T09:30:00Z' },
      ],
    });

    const expectedChunks = splitWorkspaceBundleIntoChunks(remoteBundle, 4096);
    expect(expectedChunks.length).toBeGreaterThanOrEqual(4);

    let mode: 'chunked' | 'legacy' | 'empty' = 'chunked';
    const seenChunkQueries: string[] = [];
    let origin = '';

    const srv = createServer(async (req, res) => {
      const u = new URL(req.url || '/', origin);
      for await (const _ of req) { /* drain */ }

      if (u.pathname === '/api/sync/watermark' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ watermark: 'wm-remote-pull-1' }));
        return;
      }

      if (u.pathname === '/api/sync/bundle' && req.method === 'GET') {
        seenChunkQueries.push(u.search);
        if (mode === 'legacy') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ bundle: remoteBundle }));
          return;
        }
        const webReq = new Request(u.toString(), { method: 'GET' });
        const webRes = await handleSyncBundleGet(webReq, {
          resolveSyncCaller: async () => ({ db: {} as never, userId: USER_A }),
          exportWorkspaceBundle: async () => remoteBundle,
          computeWorkspaceWatermark: async () => 'wm-remote-pull-1',
          ...(mode === 'empty' ? { splitChunks: () => [] } : {}),
        });
        res.writeHead(webRes.status, { 'Content-Type': 'application/json' });
        res.end(await webRes.text());
        return;
      }

      if (u.pathname === '/api/sync/bundle' && req.method === 'POST') {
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

    const makeSyncFile = () => {
      const dir = makeTempDir('xiansuo-chunk-pull-');
      process.env['XIANSHUO_DATA_DIR'] = dir;
      writeFileSync(join(dir, 'mirror-config.json'), JSON.stringify({ enabled: false }));
      const filePath = join(dir, 'cloud-sync.json');
      writeFileSync(
        filePath,
        JSON.stringify({
          cloudUrl: origin,
          accessToken: 'tok-pull',
          refreshToken: 'rt-pull',
          expiresAt: Date.now() + 3600_000,
        }),
      );
      return filePath;
    };

    // 场景 A：多片预检 + 多片顺序落库（含跨片墓碑保护与同片 taskMeta）
    {
      mode = 'chunked';
      seenChunkQueries.length = 0;
      const filePath = makeSyncFile();
      const { caller, tables } = createInMemoryCaller();
      tables['workbench_playbooks']!.push(
        { id: pbAliveId, title: '保留并升级的 SOP', purpose: '旧', status: 'trial', current_version: 1, revision: 1, created_at: '2026-12-10T08:00:00Z' },
        { id: pbDeadId, title: '待删旧 SOP', purpose: '待删', status: 'trial', current_version: 1, revision: 1, created_at: '2026-12-10T08:00:00Z' },
      );
      tables['workbench_versions']!.push(
        { id: 'v1', playbook_id: pbAliveId, version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T08:00:00Z' },
        { id: 'v2', playbook_id: pbDeadId, version: 1, steps: [STEP_V1], change_note: 'v1', created_at: '2026-12-10T08:00:00Z' },
      );

      const preview = await previewCloudSyncPull(caller, { filePath, chunkBytes: 4096 });
      expect(seenChunkQueries.length).toBe(expectedChunks.length);
      expect(seenChunkQueries[0]).toContain('chunked=1');
      expect(seenChunkQueries[0]).toContain('chunk=0');
      expect(seenChunkQueries[1]).toContain('chunk=1');
      expect(preview.materials.added).toBe(3);
      expect(preview.playbooks.updated).toBe(1);
      expect(preview.playbooks.deleted).toBe(1);
      expect(preview.tasks.added).toBe(1);

      seenChunkQueries.length = 0;
      const applied = await runCloudSyncPull(caller, { filePath, chunkBytes: 4096 });
      expect(seenChunkQueries.length).toBe(expectedChunks.length);
      expect(applied.materials.added).toBe(3);
      expect(applied.tasks.added).toBe(1);
      expect(tables['workbench_materials']!.map((m) => m['title'])).toEqual([
        '远端长文档A',
        '远端长文档B',
        '远端长文档C',
      ]);
      expect(tables['workbench_playbooks']!.map((p) => p['id'])).toEqual([pbAliveId]);
      expect(tables['workbench_playbooks']![0]!['current_version']).toBe(2);
      const syncedMeta = (tables['workbench_settings']![0]!['kb'] as { taskMeta: Record<string, { dueDate?: string }> }).taskMeta;
      expect(syncedMeta[t1Id]?.dueDate).toBe('2026-12-25');

      const st = await getLocalCloudSyncStatus(filePath);
      expect(st.lastPullAt).toBeTruthy();
    }

    // 场景 B：双向同步直接消费多片拉取
    {
      mode = 'chunked';
      seenChunkQueries.length = 0;
      const filePath = makeSyncFile();
      const { caller, tables } = createInMemoryCaller();
      const bi = await runBidirectionalSync(caller, { filePath, chunkBytes: 4096 });
      expect(bi.ok).toBe(true);
      expect(bi.changedLocal).toBe(true);
      expect(seenChunkQueries.length).toBe(expectedChunks.length);
      expect(tables['workbench_materials']).toHaveLength(3);
      expect(tables['workbench_tasks']).toHaveLength(1);
    }

    // 场景 C：旧版服务端忽略 ?chunked=1 直接返回 { bundle } -> 1 次请求无缝回退
    {
      mode = 'legacy';
      seenChunkQueries.length = 0;
      const filePath = makeSyncFile();
      const { caller, tables } = createInMemoryCaller();
      const pulled = await runCloudSyncPull(caller, { filePath, chunkBytes: 4096 });
      expect(seenChunkQueries).toHaveLength(1);
      expect(pulled.materials.added).toBe(3);
      expect(tables['workbench_materials']).toHaveLength(3);
    }

    // 场景 D：服务端返回 totalChunks === 0 -> 优雅归零不报错
    {
      mode = 'empty';
      seenChunkQueries.length = 0;
      const filePath = makeSyncFile();
      const { caller } = createInMemoryCaller();
      const preview = await previewCloudSyncPull(caller, { filePath });
      expect(preview.totalAdded).toBe(0);
      const pulled = await runCloudSyncPull(caller, { filePath });
      expect(pulled.totalAdded).toBe(0);
    }
  });
});

describe('P3-A 3/4: reapStaleWorkAndJobs 突破前 50 条任务盲区', () => {
  it('沉底在第 61 条与跨分页第 515 条的超时 working 任务均能被回收，且完整保留原图', async () => {
    const { caller, tables } = createInMemoryCaller();
    const staleId61 = '88888888-8888-4888-8888-000000000061';
    const staleId515 = '88888888-8888-4888-8888-000000000515';

    // 构造 520 条任务：最新 514 条均为已完成/非运行，第 61 条与第 515 条为超过 12 分钟未释放的 working 任务
    for (let i = 0; i < 520; i += 1) {
      const ts = new Date(Date.parse('2026-12-10T10:00:00Z') - i * 60_000).toISOString();
      const isStale61 = i === 60;
      const isStale515 = i === 514;
      const id = isStale61
        ? staleId61
        : isStale515
          ? staleId515
          : `88888888-8888-4888-8888-${String(i + 1000).padStart(12, '0')}`;
      const state: TaskState =
        isStale61 || isStale515
          ? makeStaleWorkingStateWithImage('2026-12-10T00:00:00Z')
          : { ...initialTask(`已完成任务-${i}`), status: 'done' };
      tables['workbench_tasks']!.push({
        id,
        owner_id: USER_A,
        title: isStale61 ? '第61条沉底卡死任务' : isStale515 ? '第515条跨页卡死任务' : `已完成任务-${i}`,
        project: '',
        priority: 'medium',
        horizon: 'short',
        revision: 3,
        state,
        created_at: ts,
        updated_at: ts,
      });
    }

    const res = await reapStaleWorkAndJobs(caller, Date.parse('2026-12-10T02:00:00Z'));
    expect(res.reapedTasks).toBe(2);

    for (const tid of [staleId61, staleId515]) {
      const after = await getTask((caller as { db: never }).db, USER_A, tid, { includeMeta: false });
      expect(after?.state.working).toBeNull();
      expect(after?.state.paused).toBe(true);
      expect(after?.state.images).toHaveLength(1);
      expect(after?.state.outputs[0]?.items[0]?.images).toHaveLength(1);
    }
  });
});

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const pgliteEntry = join(repoRoot, 'electron/node_modules/@electric-sql/pglite/dist/index.js');
const socketEntry = join(repoRoot, 'electron/node_modules/@electric-sql/pglite-socket/dist/index.js');
const hasPglite = existsSync(pgliteEntry) && existsSync(socketEntry);

describe.skipIf(!hasPglite)('P3-A 4/4: 自托管 SQL 层轻量预览与无界租约扫描（真实隔离 PGlite）', () => {
  it('listMaterialsForWorkspaceSelfhost 在 SQL 内截断 knowledge 为 240 字符且严守 RLS；listWorkingTasksSelfhost 精准回收沉底任务', async () => {
    const port = await allocateFreePort();
    const { PGlite } = await import(pathToFileURL(pgliteEntry).href);
    const { PGLiteSocketServer } = await import(pathToFileURL(socketEntry).href);

    const pglite = await PGlite.create();
    // 执行真实自托管建表与迁移脚本
    await pglite.exec(readFileSync(join(repoRoot, 'selfhost/schema.sql'), 'utf8'));
    const sqlDir = join(repoRoot, 'electron/sql');
    const files = readdirSync(sqlDir)
      .filter((f) => /^\d+_.*\.sql$/.test(f))
      .sort();
    for (const file of files) {
      const sql = readFileSync(join(sqlDir, file), 'utf8').replaceAll('--> statement-breakpoint', '');
      await pglite.exec(sql);
    }

    const socketServer = new PGLiteSocketServer({ db: pglite, port, host: '127.0.0.1' });
    await socketServer.start();

    process.env['DATABASE_URL'] = `postgres://postgres@127.0.0.1:${port}/postgres`;
    process.env['PG_POOL_MAX'] = '1';

    const {
      listMaterialsForWorkspaceSelfhost,
      listWorkingTasksSelfhost,
      pool,
      selfDb,
    } = await import('@/lib/selfhost-db.server');

    try {
      const dbA = selfDb(USER_A);
      const dbB = selfDb(USER_B);

      const longKnowledge = '知'.repeat(240) + '超长尾部内容'.repeat(2000);
      const longBusiness = '业'.repeat(500);
      const trashedKnowledge = '删'.repeat(240) + '回收站超长正文'.repeat(1000);

      // 写入活跃 knowledge (40KB)、活跃 business (500字)、回收站 knowledge，以及用户 B 的隔离资料
      const insA = await dbA
        .from('workbench_materials')
        .insert([
          {
            owner_id: USER_A,
            kind: 'knowledge',
            title: '超长知识库文档',
            category: '业务',
            content: longKnowledge,
            path: '业务/超长知识库文档.md',
          },
          {
            owner_id: USER_A,
            kind: 'business',
            title: '业务简介',
            category: '',
            content: longBusiness,
            path: '',
          },
          {
            owner_id: USER_A,
            kind: 'knowledge',
            title: '已删超长文档',
            category: '业务',
            content: trashedKnowledge,
            path: '业务/已删超长文档.md',
            deleted_at: '2026-12-10T09:00:00Z',
          } as never,
        ])
        .select('id');
      expect(insA.error).toBeNull();

      const insB = await dbB
        .from('workbench_materials')
        .insert({
          owner_id: USER_B,
          kind: 'knowledge',
          title: '用户B私密文档',
          category: '私密',
          content: 'B'.repeat(1000),
          path: '私密/b.md',
        })
        .select('id');
      expect(insB.error).toBeNull();

      // 验证 SQL 层直接截断 knowledge 到 240 字符，business 保持完整 500 字符，且不混入回收站与用户 B 数据
      const activeA = await listMaterialsForWorkspaceSelfhost(USER_A, false, 100);
      expect(activeA).toHaveLength(2);
      const kbRow = activeA.find((r) => r.kind === 'knowledge')!;
      const bizRow = activeA.find((r) => r.kind === 'business')!;
      expect(kbRow.content.length).toBe(240);
      expect(kbRow.content).toBe('知'.repeat(240));
      expect(bizRow.content.length).toBe(500);
      expect(bizRow.content).toBe(longBusiness);
      expect(kbRow.owner_id).toBe(USER_A);

      // 验证回收站同样在 SQL 层截断 knowledge 到 240 字符
      const trashedA = await listMaterialsForWorkspaceSelfhost(USER_A, true, 100);
      expect(trashedA).toHaveLength(1);
      expect(trashedA[0]!.title).toBe('已删超长文档');
      expect(trashedA[0]!.content.length).toBe(240);
      expect(trashedA[0]!.content).toBe('删'.repeat(240));

      // 验证 RLS 行级隔离：用户 B 看不到用户 A 的任何活跃或回收站资料
      const activeB = await listMaterialsForWorkspaceSelfhost(USER_B, false, 100);
      expect(activeB).toHaveLength(1);
      expect(activeB[0]!.title).toBe('用户B私密文档');
      expect(activeB[0]!.content.length).toBe(240);
      expect(await listMaterialsForWorkspaceSelfhost(USER_B, true, 100)).toHaveLength(0);

      // 写入 60 条用户 A 任务（第 60 条最老且卡在 working，并附带 base64 图片）+ 1 条用户 B 卡死任务
      const staleStateA = makeStaleWorkingStateWithImage('2026-12-10T00:00:00Z');
      const staleInsertA = await dbA
        .from('workbench_tasks')
        .insert({
          owner_id: USER_A,
          title: '沉底第60条卡死任务',
          state: staleStateA as never,
          updated_at: '2026-12-09T00:00:00Z',
        })
        .select('id')
        .single();
      expect(staleInsertA.error).toBeNull();
      const staleTaskIdA = staleInsertA.data!.id;

      const fillerRows = Array.from({ length: 59 }, (_, idx) => ({
        owner_id: USER_A,
        title: `较新完成任务-${idx}`,
        state: { ...initialTask(`较新完成任务-${idx}`), status: 'done' } as never,
        updated_at: new Date(Date.parse('2026-12-10T09:00:00Z') + idx * 1000).toISOString(),
      }));
      const fillRes = await dbA.from('workbench_tasks').insert(fillerRows);
      expect(fillRes.error).toBeNull();

      const staleInsertB = await dbB
        .from('workbench_tasks')
        .insert({
          owner_id: USER_B,
          title: '用户B卡死任务',
          state: makeStaleWorkingStateWithImage('2026-12-10T00:00:00Z') as never,
          updated_at: '2026-12-09T00:00:00Z',
        })
        .select('id')
        .single();
      expect(staleInsertB.error).toBeNull();
      const staleTaskIdB = staleInsertB.data!.id;

      // listWorkingTasksSelfhost 精准命中用户 A 唯一一条 working 任务，且严格隔离用户 B
      const workingA = await listWorkingTasksSelfhost(USER_A, 500);
      expect(workingA).toHaveLength(1);
      expect(workingA[0]!.id).toBe(staleTaskIdA);
      expect(workingA[0]!.working).toBe('s2');

      // 通过真实 selfDb 跑 reapStaleWorkAndJobs：成功回收沉底第 60 条任务、保留原图、不碰用户 B
      const reaped = await reapStaleWorkAndJobs(
        { db: dbA, userId: USER_A },
        Date.parse('2026-12-10T02:00:00Z'),
      );
      expect(reaped.reapedTasks).toBe(1);

      const afterA = await getTask(dbA, USER_A, staleTaskIdA, { includeMeta: false });
      expect(afterA?.state.working).toBeNull();
      expect(afterA?.state.paused).toBe(true);
      expect(afterA?.state.images).toHaveLength(1);
      expect(afterA?.state.outputs[0]?.items[0]?.images).toHaveLength(1);

      const afterB = await getTask(dbB, USER_B, staleTaskIdB, { includeMeta: false });
      expect(afterB?.state.working).toBe('s2');
    } finally {
      await pool().end().catch(() => undefined);
      await socketServer.stop().catch(() => undefined);
      await pglite.close().catch(() => undefined);
    }
  });
});
