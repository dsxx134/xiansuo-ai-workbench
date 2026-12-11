import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Json } from '@/integrations/supabase/types';
import { getTask, listTasksLightweight, stripHeavyTaskImages } from '@/lib/task-repo.server';
import { applyAction, initialTask, type ImageRef, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';
import * as wbFns from '@/lib/workbench.functions';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const SOP_ID = '11111111-1111-4111-8111-111111111111';

const PIC_1: ImageRef = {
  name: '配图1.png',
  dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
};
const PIC_2: ImageRef = {
  name: '配图2.png',
  dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
};
const PIC_KEPT: ImageRef = {
  name: '旧配图.png',
  dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
};

const routeState: { pathname: string; params: Record<string, string> } = {
  pathname: '/tasks',
  params: {},
};

const serverFnHandlers = new Map<unknown, (args?: unknown) => Promise<unknown>>();

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: routeState.pathname }),
  useParams: () => routeState.params,
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      return async (args?: unknown) => {
        const handler = serverFnHandlers.get(fn);
        if (handler) return handler(args);
        if (fn === wbFns.getWorkspaceWatermark) return { watermark: 'wm-1' };
        if (fn === wbFns.saveSettings) return { ok: true };
        return null;
      };
    },
  };
});

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({
    user: { id: USER_ID, email: 'owner@test.local' },
    mode: 'cloud',
    askLogin: vi.fn(),
  }),
}));

vi.mock('@/lib/workspace-sync', () => ({
  createWorkspaceBroadcaster: () => ({ notify: vi.fn(), close: vi.fn() }),
  isConflictError: () => false,
}));

vi.mock('@/hooks/use-cloud-auto-sync', () => ({
  notifyLocalWorkspaceWrite: vi.fn(),
}));

import {
  WorkbenchProvider,
  WORKSPACE_PAGE_SIZE,
  computeRefreshOffsets,
  mergeLightweightWithHydrated,
  mergeWorkspacePage,
  preserveImagesAcrossLightweight,
  reconcileResultsWithHydrated,
  reconcileTasksWithHydrated,
  stateOf,
  upsertHydratedTask,
  useTaskDetailStatus,
  useWorkbench,
  type Ctx,
  type TaskDetailStatus,
  type TaskRecord,
} from '@/lib/workbench-store';

type WorkspaceData = Awaited<ReturnType<typeof wbFns.getWorkspace>>;

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v)) as NonNullable<Json>;

const step = (id: string, o: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id,
  title: `步骤${id}`,
  detail: '说明',
  kind: 'work',
  requiresConfirmation: true,
  pauseOnQuestion: false,
  needs: [],
  output: '内容',
  ask: '',
  outputName: '',
  outputPath: '',
  skill: null,
  ...o,
});

function makeUuid(num: number): string {
  return `22222222-2222-4222-8222-${String(num).padStart(12, '0')}`;
}

function makeRichImageTaskState(title: string, extra?: { itemImages?: ImageRef[]; stateImages?: ImageRef[]; keptImages?: Record<string, ImageRef[][]>; body?: string }): TaskState {
  let st = applyAction(initialTask(title), {
    type: 'understood',
    payload: {
      goal: `${title}-目标`,
      materials: [],
      deliverables: ['图文成稿'],
      question: null,
      questionWhy: '',
      options: [],
      basis: '基于业务资料',
      materialIds: [],
      steps: [step('s1'), step('s2')],
      playbookId: SOP_ID,
      playbookVersion: 1,
      playbookTitle: '朋友圈日更 SOP',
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
      title: '朋友圈成稿',
      summary: '摘要',
      content: '',
      items: [{ title: '第1条', body: extra?.body ?? '原始正文内容' }],
      questions: [],
    },
  });
  const itemImages = extra?.itemImages ?? [PIC_1, PIC_2];
  if (itemImages.length) {
    st = applyAction(st, { type: 'itemImages', stepId: 's1', itemId: 's1-1', images: itemImages });
  }
  return {
    ...st,
    images: extra?.stateImages ?? [PIC_1],
    ...(extra?.keptImages ? { keptImages: extra.keptImages } : { keptImages: { s1: [[PIC_KEPT]] } }),
  };
}

function makeTaskRecord(
  id: string,
  state: TaskState,
  overrides: Partial<TaskRecord> = {},
): TaskRecord {
  return {
    id,
    owner_id: USER_ID,
    title: overrides.title ?? state.input.slice(0, 40),
    project: overrides.project ?? '',
    priority: overrides.priority ?? 'medium',
    horizon: overrides.horizon ?? 'short',
    revision: overrides.revision ?? 3,
    state: asJson(state),
    created_at: overrides.created_at ?? '2026-12-09T00:00:00Z',
    updated_at: overrides.updated_at ?? '2026-12-10T01:00:00Z',
  };
}

function makeLightweightRecord(row: TaskRecord): TaskRecord {
  return {
    ...row,
    state: asJson(stripHeavyTaskImages(row.state)),
  };
}

function makeWorkspace(tasks: TaskRecord[], taskCount = tasks.length, results: WorkspaceData['results'] = [], resultCount = results.length): WorkspaceData {
  return {
    tasks,
    results,
    playbooks: [],
    versions: [],
    settings: null,
    materials: [],
    trashedMaterials: [],
    taskCount,
    resultCount,
    chat: [],
    memories: [],
  };
}

function makeInMemoryTaskDb(rows: TaskRecord[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const query = (table: string) => {
    let wantSingle: 'single' | 'maybe' | null = null;
    let rangeFrom = 0;
    let lim: number | null = null;
    const eqs: Record<string, unknown> = {};

    const builder: Record<string, unknown> = {
      select: () => builder,
      order: () => builder,
      eq: (col: string, val: unknown) => { eqs[col] = val; return builder; },
      in: () => builder,
      range: (from: number, to: number) => { rangeFrom = from; lim = to - from + 1; return builder; },
      limit: (n: number) => { lim = n; return builder; },
      maybeSingle: () => { wantSingle = 'maybe'; return builder; },
      single: () => { wantSingle = 'single'; return builder; },
      then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => {
        try {
          if (table === 'workbench_settings') {
            resolve({ data: { owner_id: USER_ID, kb: {} }, error: null, count: null });
            return;
          }
          if (table === 'workbench_tasks') {
            let list = [...byId.values()];
            if (typeof eqs['id'] === 'string') {
              list = list.filter((r) => r.id === eqs['id']);
            }
            const count = list.length;
            const sliced = lim !== null ? list.slice(rangeFrom, rangeFrom + lim) : list.slice(rangeFrom);
            if (wantSingle === 'maybe') {
              resolve({ data: sliced[0] ?? null, error: null, count });
              return;
            }
            resolve({ data: sliced, error: null, count });
            return;
          }
          resolve({ data: [], error: null, count: 0 });
        } catch (err) {
          reject?.(err);
        }
      },
    };
    return builder;
  };
  return { from: query } as unknown as Parameters<typeof getTask>[0];
}

describe('P0-A: 任务详情水合与分页一致性', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    serverFnHandlers.clear();
    routeState.pathname = '/tasks';
    routeState.params = {};
  });

  it('stripHeavyTaskImages / listTasksLightweight 剥离全部配图，getTask 完整保留 images / keptImages / outputs[].items[].images', async () => {
    const tid = makeUuid(1);
    const fullState = makeRichImageTaskState('带完整配图的任务');
    const fullRow = makeTaskRecord(tid, fullState, { revision: 4 });

    const stripped = stripHeavyTaskImages(fullState);
    expect(stripped.images).toEqual([]);
    expect(stripped.keptImages).toBeUndefined();
    expect(stripped.outputs[0]?.items[0]?.images).toBeUndefined();

    const db = makeInMemoryTaskDb([fullRow]);
    const listRes = await listTasksLightweight(db, USER_ID, { offset: 0, limit: 50, withCount: true });
    expect(listRes.tasks).toHaveLength(1);
    expect(listRes.tasks[0]?.state.images).toEqual([]);
    expect(listRes.tasks[0]?.state.keptImages).toBeUndefined();
    expect(listRes.tasks[0]?.state.outputs[0]?.items[0]?.images).toBeUndefined();

    const detail = await getTask(db, USER_ID, tid, { includeMeta: false });
    expect(detail).not.toBeNull();
    expect(detail?.state.images).toEqual([PIC_1]);
    expect(detail?.state.keptImages).toEqual({ s1: [[PIC_KEPT]] });
    expect(detail?.state.outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);
  });

  it('mergeLightweightWithHydrated 在同版本下绝不覆盖配图，新版到来时平滑采纳新正文并暂留配图直到详情回拉', () => {
    const tid = makeUuid(2);
    const hydratedRow = makeTaskRecord(tid, makeRichImageTaskState('任务二', { body: '旧版正文' }), {
      revision: 5,
      project: '旧项目',
      updated_at: '2026-12-10T01:00:00Z',
    });

    // 1. 同 revision、同 updated_at：保留完整配图，同步列表摘要字段，无需重复拉详情
    const sameRevLight = makeLightweightRecord({
      ...hydratedRow,
      project: '新项目',
      priority: 'high',
    });
    const sameRes = mergeLightweightWithHydrated(sameRevLight, hydratedRow);
    expect(sameRes.needsDetailRefetch).toBe(false);
    expect(sameRes.row.project).toBe('新项目');
    expect(sameRes.row.priority).toBe('high');
    const sameState = stateOf(sameRes.row);
    expect(sameState.images).toEqual([PIC_1]);
    expect(sameState.keptImages).toEqual({ s1: [[PIC_KEPT]] });
    expect(sameState.outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);

    // 2. 同 revision 但 updated_at 前进：保留完整配图不闪烁，同时标记需要补拉一次详情
    const newerTsLight = makeLightweightRecord({
      ...hydratedRow,
      updated_at: '2026-12-10T01:05:00Z',
    });
    const tsRes = mergeLightweightWithHydrated(newerTsLight, hydratedRow);
    expect(tsRes.needsDetailRefetch).toBe(true);
    expect(stateOf(tsRes.row).outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);

    // 3. 轻量列表 revision 领先（例如其他端改了正文）：立刻采用新 revision 与新正文，并暂留配图直到 getTaskDetail 回拉
    const newerRevLight = makeLightweightRecord(
      makeTaskRecord(tid, makeRichImageTaskState('任务二', { body: '新版正文内容' }), {
        revision: 6,
        updated_at: '2026-12-10T01:10:00Z',
      }),
    );
    const newerRes = mergeLightweightWithHydrated(newerRevLight, hydratedRow);
    expect(newerRes.needsDetailRefetch).toBe(true);
    expect(newerRes.row.revision).toBe(6);
    const newerState = stateOf(newerRes.row);
    expect(newerState.outputs[0]?.items[0]?.body).toBe('新版正文内容');
    expect(newerState.images).toEqual([PIC_1]);
    expect(newerState.keptImages).toEqual({ s1: [[PIC_KEPT]] });
    expect(newerState.outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);

    // 4. 乱序旧 revision 轻量列表绝不倒退已水合的高版本
    const staleLight = makeLightweightRecord({ ...hydratedRow, revision: 4 });
    const staleRes = mergeLightweightWithHydrated(staleLight, hydratedRow);
    expect(staleRes.needsDetailRefetch).toBe(false);
    expect(staleRes.row.revision).toBe(5);
    expect(stateOf(staleRes.row).outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);

    // 5. preserveImagesAcrossLightweight 与 upsertHydratedTask 单调保护
    const preserved = preserveImagesAcrossLightweight(stripHeavyTaskImages(stateOf(newerRevLight)), stateOf(hydratedRow));
    expect(preserved.outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);
    const cache1 = upsertHydratedTask({}, hydratedRow);
    const cacheAfterStale = upsertHydratedTask(cache1, { ...hydratedRow, revision: 4 });
    expect(cacheAfterStale[tid]?.revision).toBe(5);
  });

  it('reconcileTasksWithHydrated 让第 51 条任务即使不在首屏 50 条列表内也能命中并解析 hasTask = true', () => {
    const first50 = Array.from({ length: 50 }, (_, i) =>
      makeLightweightRecord(makeTaskRecord(makeUuid(i + 1), initialTask(`任务 ${i + 1}`), { revision: 1 })),
    );
    const task51Id = makeUuid(51);
    const task51Full = makeTaskRecord(task51Id, makeRichImageTaskState('第51条深链任务'), { revision: 7 });

    const merged = reconcileTasksWithHydrated(first50, { [task51Id]: task51Full }, task51Id);
    expect(merged).toHaveLength(51);
    const selected = merged.find((t) => t.id === task51Id);
    expect(Boolean(selected)).toBe(true);
    expect(stateOf(selected!).outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);

    const mergedResults = reconcileResultsWithHydrated(
      [{ id: 'r-1', task_id: makeUuid(1) }],
      [{ id: 'r-51', task_id: task51Id }],
    );
    expect(mergedResults.map((r) => r.id)).toEqual(['r-1', 'r-51']);
  });

  it('computeRefreshOffsets 与 mergeWorkspacePage 防止 refresh() 导致分页坍塌或跳页', () => {
    expect(computeRefreshOffsets(50, { taskCount: 180, resultCount: 10 })).toEqual([]);
    expect(computeRefreshOffsets(100, { taskCount: 180, resultCount: 10 })).toEqual([50]);
    expect(computeRefreshOffsets(150, { taskCount: 180, resultCount: 10 })).toEqual([50, 100]);
    expect(computeRefreshOffsets(150, { taskCount: 40, resultCount: 20 })).toEqual([]);
    // 超过单次刷新上限（4 页 = 200 条）时截断并重置后续 offset，绝不留空洞
    expect(computeRefreshOffsets(350, { taskCount: 400, resultCount: 0 })).toEqual([50, 100, 150]);

    const p0 = makeWorkspace(
      [makeTaskRecord(makeUuid(1), initialTask('T1')), makeTaskRecord(makeUuid(2), initialTask('T2'))],
      4,
    );
    const p1 = makeWorkspace(
      [makeTaskRecord(makeUuid(2), initialTask('T2')), makeTaskRecord(makeUuid(3), initialTask('T3'))],
      4,
    );
    const combined = mergeWorkspacePage(p0, p1);
    expect(combined.tasks.map((t) => t.id)).toEqual([makeUuid(1), makeUuid(2), makeUuid(3)]);
    expect(combined.taskCount).toBe(4);
  });

  it('WorkbenchProvider 集成：首屏任务水合后 12s refresh 绝不清空 ItemImages，且服务端升级 revision 后自动回拉最新完整配图', async () => {
    const tid = makeUuid(1);
    routeState.pathname = `/tasks/${tid}`;
    routeState.params = { id: tid };

    let serverFullRow = makeTaskRecord(tid, makeRichImageTaskState('首屏带图任务', { body: '第一版正文', itemImages: [PIC_1] }), {
      revision: 3,
      updated_at: '2026-12-10T01:00:00Z',
    });

    const getWorkspaceMock = vi.fn(async () => makeWorkspace([makeLightweightRecord(serverFullRow)], 1));
    const getTaskDetailMock = vi.fn(async () => ({ task: serverFullRow, results: [] }));
    serverFnHandlers.set(wbFns.getWorkspace, getWorkspaceMock);
    serverFnHandlers.set(wbFns.getTaskDetail, getTaskDetailMock);

    const probe: { ctx: Ctx | null } = { ctx: null };
    function Probe() {
      const ctx = useWorkbench();
      React.useEffect(() => {
        probe.ctx = ctx;
      });
      return React.createElement('div', { 'data-testid': 'probe' }, String(ctx.tasks.length));
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(WorkbenchProvider, null, React.createElement(Probe)),
      ),
    );

    // 首次进入任务页：自动调用 getTaskDetail 补全真实配图
    await waitFor(() => {
      expect(probe.ctx?.hasTask).toBe(true);
      expect(probe.ctx?.task.outputs[0]?.items[0]?.images).toEqual([PIC_1]);
    });
    expect(probe.ctx!.task.images).toEqual([PIC_1]);
    expect(probe.ctx!.task.keptImages).toEqual({ s1: [[PIC_KEPT]] });
    expect(getTaskDetailMock).toHaveBeenCalledTimes(1);

    // 12s 水位触发 refresh()（服务端仍为 rev 3，getWorkspace 返回剥离配图的轻量行）：绝不清空配图，且不冗余重拉详情
    await act(async () => {
      await probe.ctx!.refresh();
    });
    expect(probe.ctx!.task.outputs[0]?.items[0]?.images).toEqual([PIC_1]);
    expect(probe.ctx!.task.images).toEqual([PIC_1]);
    expect(probe.ctx!.task.keptImages).toEqual({ s1: [[PIC_KEPT]] });
    expect(getTaskDetailMock).toHaveBeenCalledTimes(1);

    // 服务端版本推进到 rev 4 并新增了 PIC_2：refresh() 检测到版本前进，自动回拉 getTaskDetail 并展示最新双图与新正文
    serverFullRow = makeTaskRecord(tid, makeRichImageTaskState('首屏带图任务', { body: '第二版正文', itemImages: [PIC_1, PIC_2] }), {
      revision: 4,
      updated_at: '2026-12-10T01:05:00Z',
    });
    await act(async () => {
      await probe.ctx!.refresh();
    });
    await waitFor(() => {
      expect(probe.ctx?.task.outputs[0]?.items[0]?.body).toBe('第二版正文');
      expect(probe.ctx?.task.outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);
    });
    expect(getTaskDetailMock).toHaveBeenCalledTimes(2);
  });

  it('WorkbenchProvider 集成：第 51 条任务深链直达时从 loading 平滑水合为 hasTask = true 且带完整配图与成果', async () => {
    const first50 = Array.from({ length: 50 }, (_, i) =>
      makeLightweightRecord(makeTaskRecord(makeUuid(i + 1), initialTask(`任务 ${i + 1}`), { revision: 1 })),
    );
    const task51Id = makeUuid(51);
    const task51Full = makeTaskRecord(task51Id, makeRichImageTaskState('第51条任务'), {
      revision: 5,
      updated_at: '2026-12-08T00:00:00Z',
    });
    const task51Result: WorkspaceData['results'][number] = {
      id: makeUuid(501),
      owner_id: USER_ID,
      task_id: task51Id,
      step_id: 's1',
      title: '第51条成果',
      business: '私域',
      kind: '内容',
      summary: '摘要',
      content: '完整成果正文',
      sample: false,
      material_id: null,
      created_at: '2026-12-08T00:00:00Z',
    };

    routeState.pathname = `/tasks/${task51Id}`;
    routeState.params = { id: task51Id };

    let resolveDetail!: (val: { task: TaskRecord; results: WorkspaceData['results'] }) => void;
    const detailPromise = new Promise<{ task: TaskRecord; results: WorkspaceData['results'] }>((res) => {
      resolveDetail = res;
    });

    serverFnHandlers.set(wbFns.getWorkspace, vi.fn(async () => makeWorkspace(first50, 51)));
    serverFnHandlers.set(wbFns.getTaskDetail, vi.fn(() => detailPromise));

    const probe: { ctx: Ctx | null; status: TaskDetailStatus | null } = { ctx: null, status: null };
    function Probe() {
      const ctx = useWorkbench();
      const status = useTaskDetailStatus();
      React.useEffect(() => {
        probe.ctx = ctx;
        probe.status = status;
      });
      return React.createElement('div', { 'data-testid': 'probe' }, status.status);
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(WorkbenchProvider, null, React.createElement(Probe)),
      ),
    );

    // 详情未返回前应处于 loading，而非误报 missing
    await waitFor(() => {
      expect(probe.status?.status).toBe('loading');
      expect(probe.status?.taskId).toBe(task51Id);
    });
    expect(probe.ctx?.hasTask).toBe(false);

    // 详情返回后：hasTask = true，完整配图与成果均就位
    await act(async () => {
      resolveDetail({ task: task51Full, results: [task51Result] });
    });

    await waitFor(() => {
      expect(probe.ctx?.hasTask).toBe(true);
      expect(probe.status?.status).toBe('ready');
    });
    expect(probe.ctx!.task.outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);
    expect(probe.ctx!.tasks.some((t) => t.id === task51Id)).toBe(true);
    expect(probe.ctx!.results.some((r) => r.id === task51Result.id && r.taskId === task51Id)).toBe(true);
  });

  it('WorkbenchProvider 集成：loadMore -> refresh -> loadMore 保持已加载页且绝不跳行', async () => {
    const all120 = Array.from({ length: 120 }, (_, i) =>
      makeLightweightRecord(makeTaskRecord(makeUuid(i + 1), initialTask(`分页任务 ${i + 1}`), { revision: 1 })),
    );
    const requestedOffsets: number[] = [];

    serverFnHandlers.set(
      wbFns.getWorkspace,
      vi.fn(async (arg?: unknown) => {
        const offset = ((arg as { data?: { offset?: number } } | undefined)?.data?.offset) ?? 0;
        requestedOffsets.push(offset);
        return makeWorkspace(all120.slice(offset, offset + WORKSPACE_PAGE_SIZE), all120.length);
      }),
    );

    const probe: { ctx: Ctx | null } = { ctx: null };
    function Probe() {
      const ctx = useWorkbench();
      React.useEffect(() => {
        probe.ctx = ctx;
      });
      return React.createElement('div', { 'data-testid': 'probe' }, String(ctx.tasks.length));
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(WorkbenchProvider, null, React.createElement(Probe)),
      ),
    );

    await waitFor(() => {
      expect(probe.ctx?.tasks).toHaveLength(50);
    });
    expect(probe.ctx!.hasMore).toBe(true);

    // 第 1 次 loadMore：加载 offset = 50 -> 共 100 条
    await act(async () => {
      await probe.ctx!.loadMore();
    });
    expect(probe.ctx!.tasks).toHaveLength(100);
    expect(requestedOffsets).toEqual([0, 50]);

    // refresh()：自动续拉已加载的 0 与 50 两页，不坍塌回 50 条
    await act(async () => {
      await probe.ctx!.refresh();
    });
    expect(probe.ctx!.tasks).toHaveLength(100);
    expect(requestedOffsets).toEqual([0, 50, 0, 50]);

    // 紧接着第 2 次 loadMore：必须从 offset = 100 续拉第 101..120 条，零跳行
    await act(async () => {
      await probe.ctx!.loadMore();
    });
    expect(probe.ctx!.tasks).toHaveLength(120);
    expect(probe.ctx!.hasMore).toBe(false);
    expect(requestedOffsets).toEqual([0, 50, 0, 50, 100]);
    expect(probe.ctx!.tasks.map((t) => t.id)).toEqual(all120.map((t) => t.id));
  });

  it('WorkbenchProvider 集成：首屏配图水合前 busy 锁定防止 ItemImages 误覆盖，水合后追加配图完整保留历史图片', async () => {
    const tid = makeUuid(9);
    routeState.pathname = `/tasks/${tid}`;
    routeState.params = { id: tid };

    const initialFull = makeTaskRecord(tid, makeRichImageTaskState('配图防覆盖任务', { itemImages: [PIC_1] }), {
      revision: 3,
      updated_at: '2026-12-10T01:00:00Z',
    });

    let resolveDetail!: (val: { task: TaskRecord; results: WorkspaceData['results'] }) => void;
    const detailPromise = new Promise<{ task: TaskRecord; results: WorkspaceData['results'] }>((res) => {
      resolveDetail = res;
    });

    serverFnHandlers.set(wbFns.getWorkspace, vi.fn(async () => makeWorkspace([makeLightweightRecord(initialFull)], 1)));
    serverFnHandlers.set(wbFns.getTaskDetail, vi.fn(() => detailPromise));

    const mutateSpy = vi.fn(async (arg?: unknown) => {
      const payload = (arg as { data: { action: Parameters<typeof applyAction>[1] } }).data;
      const nextState = applyAction(stateOf(initialFull), payload.action);
      return makeTaskRecord(tid, nextState, {
        revision: 4,
        updated_at: '2026-12-10T01:02:00Z',
      });
    });
    serverFnHandlers.set(wbFns.mutateTask, mutateSpy);

    const probe: { ctx: Ctx | null } = { ctx: null };
    function Probe() {
      const ctx = useWorkbench();
      React.useEffect(() => {
        probe.ctx = ctx;
      });
      return React.createElement('div', { 'data-testid': 'probe' }, String(ctx.busy));
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(WorkbenchProvider, null, React.createElement(Probe)),
      ),
    );

    // 水合完成前：busy 为 true，拒绝提前写入 itemImages 防止用空数组覆盖数据库已有图片
    await waitFor(() => {
      expect(probe.ctx?.hasTask).toBe(true);
      expect(probe.ctx?.busy).toBe(true);
    });
    const earlyOk = await probe.ctx!.act({ type: 'itemImages', stepId: 's1', itemId: 's1-1', images: [PIC_2] });
    expect(earlyOk).toBe(false);
    expect(mutateSpy).not.toHaveBeenCalled();

    // 水合完成：busy 解锁，ItemImages 拿到真实历史图片 [PIC_1]，追加 PIC_2 后同时保留两张图
    await act(async () => {
      resolveDetail({ task: initialFull, results: [] });
    });
    await waitFor(() => {
      expect(probe.ctx?.busy).toBe(false);
      expect(probe.ctx?.task.outputs[0]?.items[0]?.images).toEqual([PIC_1]);
    });

    const existingImages = probe.ctx!.task.outputs[0]?.items[0]?.images ?? [];
    let appended = false;
    await act(async () => {
      appended = await probe.ctx!.act({
        type: 'itemImages',
        stepId: 's1',
        itemId: 's1-1',
        images: [...existingImages, PIC_2],
      });
    });
    expect(appended).toBe(true);
    expect(mutateSpy).toHaveBeenCalledTimes(1);
    expect(probe.ctx!.task.outputs[0]?.items[0]?.images).toEqual([PIC_1, PIC_2]);
  });
});
