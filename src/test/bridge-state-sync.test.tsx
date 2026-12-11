import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelBridgeJobFn,
  dispatchTaskStepFn,
  dispatchTaskUnderstandFn,
  getBridgeStateFn,
} from '@/lib/bridge.functions';
import {
  BRIDGE_JOB_LIMIT,
  DEFAULT_PRIMARY_ENGINE,
  mappedAgentJobsForTask,
  pruneBridgeJobs,
  type BridgeAgentTraceItem,
  type BridgeJob,
  type PublicBridgeState,
} from '@/lib/device-bridge';

const dispatchStepMock = vi.fn();
const dispatchUnderstandMock = vi.fn();
const cancelJobMock = vi.fn();

let currentBridgeState: PublicBridgeState = {
  supported: true,
  devices: [],
  jobs: [],
  primaryEngine: DEFAULT_PRIMARY_ENGINE,
};
let customBridgeFetcher: (() => Promise<PublicBridgeState>) | null = null;

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === getBridgeStateFn) return () => (customBridgeFetcher ? customBridgeFetcher() : Promise.resolve(currentBridgeState));
      if (fn === dispatchTaskStepFn) return dispatchStepMock;
      if (fn === dispatchTaskUnderstandFn) return dispatchUnderstandMock;
      if (fn === cancelBridgeJobFn) return cancelJobMock;
      return async () => ({});
    },
  };
});

import { clearTrackedTakeoverJobsForTests, useBridgeTakeover } from '@/hooks/use-bridge-takeover';

const TASK_A = '33333333-3333-4333-8333-333333333333';
const TASK_B = '44444444-4444-4444-8444-444444444444';
const DEV_ID = '22222222-2222-4222-8222-222222222222';
const CONV_A = 'ad1c7372-7d1f-422d-b6ec-63c03890392b';

function makeJob(overrides: Partial<BridgeJob> = {}): BridgeJob {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind: 'task_understand',
    deviceId: DEV_ID,
    deviceName: '开发机-Mac',
    agentId: 'agy-app',
    agentLabel: 'Antigravity App（可见会话）',
    model: 'gemini-4-neon-xhigh',
    cwd: '',
    cwdMode: 'direct',
    deliveryMode: 'mcp_async',
    conversationId: CONV_A,
    resumeConversationId: '',
    parentConversationId: '',
    sessionMode: '',
    sessionReason: '',
    sessionAnchorKey: '',
    queueReason: '',
    triggeredBy: '主 AI 引擎接管',
    taskId: TASK_A,
    taskTitle: '工作台健康修复',
    stepId: 'understand',
    stepTitle: '对齐理解与挑选 SOP',
    chatScope: '',
    chatSessionId: '',
    chatSurface: '',
    playbookId: '',
    citedMaterialIds: [],
    prompt: '',
    status: 'running',
    createdAt: '2026-12-10T05:57:10.000Z',
    startedAt: '2026-12-10T05:57:11.000Z',
    finishedAt: '',
    progress: '等待 Antigravity 回传理解…',
    logs: [],
    resultSummary: '',
    error: '',
    artifacts: [],
    ...overrides,
  };
}

describe('bridge state sync & remount recovery', () => {
  beforeEach(() => {
    clearTrackedTakeoverJobsForTests();
    customBridgeFetcher = null;
    currentBridgeState = {
      supported: true,
      devices: [],
      jobs: [],
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('pruneBridgeJobs never evicts active running/queued jobs or task conversation anchors when l3_json floods the queue', () => {
    const activeUnderstand = makeJob({
      id: '11111111-1111-4111-8111-111111111111',
      status: 'running',
      taskId: TASK_A,
      conversationId: CONV_A,
    });
    const doneAnchorTaskB = makeJob({
      id: '22222222-2222-4222-8222-222222222221',
      kind: 'task_step',
      status: 'done',
      taskId: TASK_B,
      stepId: 's1',
      conversationId: 'c3e98649-61e8-40ae-b1d2-47ed961522ef',
    });
    const l3Flood: BridgeJob[] = Array.from({ length: BRIDGE_JOB_LIMIT + 15 }, (_, idx) =>
      makeJob({
        id: `99999999-9999-4999-8999-${String(idx + 1).padStart(12, '0')}`,
        kind: 'l3_json',
        taskId: '',
        stepId: `l3-${idx}`,
        conversationId: '',
        status: 'done',
      }),
    );

    const pruned = pruneBridgeJobs([...l3Flood, activeUnderstand, doneAnchorTaskB], BRIDGE_JOB_LIMIT);
    expect(pruned).toHaveLength(BRIDGE_JOB_LIMIT);
    expect(pruned.some((j) => j.id === activeUnderstand.id)).toBe(true);
    expect(pruned.some((j) => j.id === doneAnchorTaskB.id)).toBe(true);
  });

  it('mappedAgentJobsForTask prioritizes active running job and exposes conversationId + agentTrace for TaskChatPanel', () => {
    const trace: BridgeAgentTraceItem[] = [
      { seq: 1, kind: 'thinking', title: '思考中', text: '先核对 33 项知识库健康扣分', at: '2026-12-10T05:57:20Z' },
      { seq: 2, kind: 'tool', title: '读取知识库', text: 'search_knowledge', at: '2026-12-10T05:57:25Z' },
    ];
    const oldUnderstand = makeJob({
      id: '11111111-1111-4111-8111-111111111112',
      kind: 'task_understand',
      status: 'done',
      stepId: 'understand',
      agentTrace: trace,
    });
    const activeStep = makeJob({
      id: '11111111-1111-4111-8111-111111111113',
      kind: 'task_step',
      status: 'running',
      stepId: 'sys-audit-1',
      stepTitle: '拆解扣分项与提分优先级',
      agentTrace: [
        { seq: 1, kind: 'thinking', title: '思考中', text: '按扣分从高到低拆解', at: '2026-12-10T06:02:00Z' },
      ],
    });
    const unrelatedL3 = makeJob({
      id: '11111111-1111-4111-8111-111111111114',
      kind: 'l3_json',
      taskId: '',
      conversationId: '',
    });

    const mapped = mappedAgentJobsForTask([unrelatedL3, oldUnderstand, activeStep], TASK_A, 'sys-audit-1');
    expect(mapped.primary?.id).toBe(activeStep.id);
    expect(mapped.primary?.agentTrace).toHaveLength(1);
    expect(mapped.jobs.map((j) => j.id)).toEqual([activeStep.id, oldUnderstand.id]);
  });

  it('triggers onComplete refresh after leaving page and returning once a tracked task_understand job settled while away', async () => {
    const runningJob = makeJob({ status: 'running' });
    currentBridgeState = { ...currentBridgeState, jobs: [runningJob] };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const onComplete1 = vi.fn();
    const first = renderHook(
      () =>
        useBridgeTakeover({
          kind: 'task_understand',
          targetKey: TASK_A,
          userId: 'user-1',
          isTargetStale: true,
          onComplete: onComplete1,
        }),
      { wrapper },
    );

    await waitFor(() => expect(first.result.current.activeJob?.id).toBe(runningJob.id));

    // User leaves the task page (component unmounts).
    first.unmount();

    // While the user was away, Antigravity finished and settled the job.
    const doneJob = makeJob({
      status: 'done',
      finishedAt: new Date().toISOString(),
      progress: '已由外部会话经 MCP 提交理解与方案',
    });
    currentBridgeState = { ...currentBridgeState, jobs: [doneJob] };
    await qc.invalidateQueries({ queryKey: ['bridge-state'] });

    // User returns to the task page with stale cached task state (understanding.ready === false -> isTargetStale: true).
    const onComplete2 = vi.fn();
    renderHook(
      () =>
        useBridgeTakeover({
          kind: 'task_understand',
          targetKey: TASK_A,
          userId: 'user-1',
          isTargetStale: true,
          onComplete: onComplete2,
        }),
      { wrapper },
    );

    await waitFor(() => expect(onComplete2).toHaveBeenCalledTimes(1));
    expect(onComplete2).toHaveBeenCalledWith(expect.objectContaining({ id: doneJob.id, status: 'done' }));
  });

  it('triggers onComplete refresh on fresh mount even in a new tab when latestJob is done while task UI is still stale', async () => {
    const doneJob = makeJob({
      status: 'done',
      finishedAt: '2026-12-10T05:50:00.000Z',
      progress: '已由外部会话经 MCP 提交理解与方案',
    });
    currentBridgeState = { ...currentBridgeState, jobs: [doneJob] };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const onComplete = vi.fn();
    renderHook(
      () =>
        useBridgeTakeover({
          kind: 'task_understand',
          targetKey: TASK_A,
          userId: 'user-1',
          isTargetStale: true,
          onComplete,
        }),
      { wrapper },
    );

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    // Once task state catches up (isTargetStale becomes false), it must NOT loop.
    act(() => {
      void qc.invalidateQueries({ queryKey: ['bridge-state'] });
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('keeps readyForAutoDispatch false while remount fetch is in-flight over stale cache so exiting and returning never double-dispatches', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Pre-seed stale cache from before exit (no running job recorded in stale cache).
    qc.setQueryData(
      ['bridge-state', 'user-1'],
      {
        supported: true,
        devices: [],
        jobs: [],
        primaryEngine: DEFAULT_PRIMARY_ENGINE,
      } satisfies PublicBridgeState,
      { updatedAt: Date.now() - 10_000 },
    );

    let resolveFetch!: (state: PublicBridgeState) => void;
    customBridgeFetcher = () =>
      new Promise<PublicBridgeState>((resolve) => {
        resolveFetch = resolve;
      });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(
      () =>
        useBridgeTakeover({
          kind: 'task_understand',
          targetKey: TASK_A,
          userId: 'user-1',
        }),
      { wrapper },
    );

    // Stale cache makes isLoading=false and bridge defined, yet refetchOnMount:'always' is still fetching -> MUST block auto-dispatch.
    expect(result.current.isLoading).toBe(false);
    expect(result.current.bridge).toBeDefined();
    expect(result.current.activeJob).toBeNull();
    expect(result.current.readyForAutoDispatch).toBe(false);

    // Fresh server response arrives containing the already-running job for TASK_A.
    const serverRunningJob = makeJob({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      status: 'running',
      sessionMode: 'reuse_active_job',
      sessionReason: '已接回进行中会话 ad1c7372',
    });
    act(() => {
      resolveFetch({
        supported: true,
        devices: [],
        jobs: [serverRunningJob],
        primaryEngine: DEFAULT_PRIMARY_ENGINE,
      });
    });

    await waitFor(() => expect(result.current.readyForAutoDispatch).toBe(true));
    expect(result.current.activeJob?.id).toBe(serverRunningJob.id);
  });

  it('persists hasAutoDispatched across unmount/remount and resets it cleanly on explicit retry()', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const dispatchKey = `${TASK_A}:3`;
    const first = renderHook(
      () =>
        useBridgeTakeover({
          kind: 'task_understand',
          targetKey: TASK_A,
          userId: 'user-1',
        }),
      { wrapper },
    );

    await waitFor(() => expect(first.result.current.readyForAutoDispatch).toBe(true));
    expect(first.result.current.hasAutoDispatched(dispatchKey)).toBe(false);

    act(() => {
      first.result.current.markAutoDispatched(dispatchKey);
    });
    expect(first.result.current.hasAutoDispatched(dispatchKey)).toBe(true);
    expect(first.result.current.hasAutoDispatched(`${TASK_A}:4`)).toBe(false);

    // Unmount (exit task page) and remount (return to task page) -> auto-dispatch guard MUST still hold.
    first.unmount();

    const second = renderHook(
      () =>
        useBridgeTakeover({
          kind: 'task_understand',
          targetKey: TASK_A,
          userId: 'user-1',
        }),
      { wrapper },
    );

    await waitFor(() => expect(second.result.current.readyForAutoDispatch).toBe(true));
    expect(second.result.current.hasAutoDispatched(dispatchKey)).toBe(true);

    // Explicit retry() cleanly resets the auto-dispatch guard for this scope.
    let retryResult = '';
    await act(async () => {
      retryResult = await second.result.current.retry(async () => 'retried-ok');
    });
    expect(retryResult).toBe('retried-ok');
    expect(second.result.current.hasAutoDispatched(dispatchKey)).toBe(false);
  });
});
