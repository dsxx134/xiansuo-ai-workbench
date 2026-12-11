import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelBridgeJobFn,
  dispatchTaskStepFn,
  getBridgeStateFn,
} from '@/lib/bridge.functions';
import {
  cancelBridgeJob,
  claimNextJobForDevice,
  completeBridgeJob,
  dispatchProbeJob,
  dispatchTaskStepToDevice,
  dispatchTaskUnderstandToDevice,
  failBridgeJob,
  getPublicBridgeState,
  mutateBridge,
  recordDeviceHeartbeat,
  registerBridgeDevice,
  updatePrimaryEngine,
} from '@/lib/bridge.server';
import {
  DEFAULT_PRIMARY_ENGINE,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  type BridgeJob,
  type PublicBridgeDevice,
  type PublicBridgeState,
} from '@/lib/device-bridge';
import { kbShape } from '@/lib/settings-shape';
import {
  applyAction,
  initialTask,
  needsUnderstanding,
  pendingWork,
  upgradeState,
  type TaskState,
  type WorkflowStep,
} from '@/lib/workbench-engine';

const USER = '00000000-0000-4000-8000-000000000042';
const SOP_ID = '11111111-1111-4111-8111-111111111142';
const TASK_ID = '33333333-3333-4333-8333-333333333342';

const callOrder: string[] = [];
const refreshMock = vi.fn(async () => {
  callOrder.push('refresh');
});
const actMock = vi.fn(async () => {
  callOrder.push('act');
  return true;
});
const runStepNowMock = vi.fn(async () => {
  callOrder.push('runStepNow');
});
const dispatchStepMock = vi.fn();
const cancelJobMock = vi.fn(async (arg: unknown) => {
  callOrder.push(`cancel:${JSON.stringify(arg)}`);
  return { ok: true };
});
const getBridgeMock = vi.fn();

let mockAuthUser: { id: string; email?: string } | null = { id: USER };
let mockPrimaryEngine = { ...DEFAULT_PRIMARY_ENGINE };
let mockBridgeState: PublicBridgeState = {
  supported: true,
  devices: [],
  jobs: [],
  primaryEngine: DEFAULT_PRIMARY_ENGINE,
};

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) =>
    createElement('a', { href: to, ...props }, children),
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({
    user: mockAuthUser,
    ready: true,
    mode: 'local',
    logout: async () => undefined,
    refresh: async () => mockAuthUser,
    loginReason: null,
    askLogin: () => undefined,
    closeLogin: () => undefined,
  }),
}));

vi.mock('@/lib/workbench-store', () => ({
  useWorkbench: () => ({
    userId: USER,
    busy: false,
    primaryEngine: mockPrimaryEngine,
    refresh: refreshMock,
    act: actMock,
    runStepNow: runStepNowMock,
  }),
}));

// Lightweight native <select> stand-in so jsdom tests can directly inspect disabled items and trigger device changes.
vi.mock('@/components/ui/select', async () => {
  const React = await import('react');
  const SelectCtx = React.createContext<{ value: string; onValueChange?: ((v: string) => void) | undefined }>({ value: '' });
  return {
    Select: ({ value, onValueChange, children }: { value: string; onValueChange?: ((v: string) => void) | undefined; children: ReactNode }) =>
      React.createElement(SelectCtx.Provider, { value: { value, onValueChange } }, React.createElement('div', null, children)),
    SelectTrigger: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => {
      const ctx = React.useContext(SelectCtx);
      return React.createElement(
        'button',
        { type: 'button', 'data-value': ctx.value, ...props },
        children,
      );
    },
    SelectValue: ({ placeholder }: { placeholder?: string }) => {
      const ctx = React.useContext(SelectCtx);
      return React.createElement('span', null, ctx.value || placeholder || '');
    },
    SelectContent: ({ children }: { children?: ReactNode }) => {
      const ctx = React.useContext(SelectCtx);
      return React.createElement(
        'select',
        {
          'data-testid': 'native-select',
          value: ctx.value,
          onChange: (e: React.ChangeEvent<HTMLSelectElement>) => ctx.onValueChange?.(e.target.value),
        },
        children,
      );
    },
    SelectItem: ({ value, disabled, children }: { value: string; disabled?: boolean; children?: ReactNode }) =>
      React.createElement('option', { value, disabled }, children),
  };
});

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === getBridgeStateFn) return getBridgeMock;
      if (fn === dispatchTaskStepFn) return dispatchStepMock;
      if (fn === cancelBridgeJobFn) return cancelJobMock;
      return async () => ({});
    },
  };
});

import { RemoteStepCard } from '@/components/workbench/RemoteStepCard';
import { useBridgeState } from '@/hooks/use-bridge-state';
import { useBridgeTakeover } from '@/hooks/use-bridge-takeover';

function makeWorkStep(id = 's1'): WorkflowStep {
  return {
    id,
    title: '执行研发任务',
    detail: '检查目标文件并产出方案',
    kind: 'work',
    requiresConfirmation: true,
    pauseOnQuestion: false,
    needs: [],
    ask: '',
    output: '文档',
    outputName: '执行方案',
    outputPath: '',
    skill: null,
    executor: null,
  };
}

function makeRunningTask(): TaskState {
  let st = initialTask('R-2 回归测试任务');
  st = applyAction(st, {
    type: 'understood',
    payload: {
      goal: '验证 Bridge 回归修复',
      materials: [],
      deliverables: ['方案'],
      question: null,
      questionWhy: '',
      options: [],
      basis: 'SOP',
      materialIds: [],
      steps: [makeWorkStep('s1')],
      playbookId: SOP_ID,
      playbookVersion: 1,
      playbookTitle: '回归 SOP',
      sopSource: 'own',
    },
  });
  st = applyAction(st, { type: 'start' });
  st = applyAction(st, { type: 'tick' });
  return st;
}

function makeConfirmingTask(): TaskState {
  return {
    ...initialTask('R-2 理解兜底测试'),
    status: 'confirming',
    working: null,
    error: null,
    steps: [],
  };
}

function makeMockDb(initialTaskState: TaskState) {
  let kbRow: Record<string, unknown> = {
    owner_id: USER,
    kb: kbShape.parse({}),
    updated_at: new Date().toISOString(),
  };
  let taskRow = {
    id: TASK_ID,
    owner_id: USER,
    title: 'R-2 回归任务',
    state: initialTaskState,
    revision: 1,
    project: '研发',
    priority: 'high',
    horizon: 'short',
  };

  const queryBuilder = (table: string) => {
    let op: 'select' | 'upsert' | 'update' | 'insert' = 'select';
    let patch: Record<string, unknown> = {};
    let wantSingle = false;
    const filters: Record<string, unknown> = {};
    const b: Record<string, unknown> = {
      select() { return b; },
      upsert(v: Record<string, unknown>) { op = 'upsert'; patch = v; return b; },
      update(v: Record<string, unknown>) { op = 'update'; patch = v; return b; },
      insert() { op = 'insert'; return b; },
      eq(k: string, v: unknown) { filters[k] = v; return b; },
      in() { return b; },
      neq() { return b; },
      is() { return b; },
      order() { return b; },
      limit() { return b; },
      maybeSingle() { wantSingle = true; return b; },
      single() { wantSingle = true; return b; },
      then(resolve: (v: unknown) => void) {
        if (table === 'workbench_settings') {
          if (op === 'upsert') {
            kbRow = { ...kbRow, ...patch };
            return resolve({ data: kbRow, error: null });
          }
          return resolve({ data: kbRow, error: null });
        }
        if (table === 'workbench_tasks') {
          if (op === 'update') {
            taskRow = { ...taskRow, ...patch };
            return resolve({ data: taskRow, error: null });
          }
          if (filters['id'] && filters['id'] !== taskRow.id) {
            return resolve({ data: wantSingle ? null : [], error: null });
          }
          return resolve({ data: wantSingle ? taskRow : [taskRow], error: null });
        }
        return resolve({ data: [], error: null });
      },
    };
    return b;
  };

  const db = {
    from(table: string) {
      return queryBuilder(table);
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === 'apply_workbench_task') {
        if (args['p_revision'] !== taskRow.revision) {
          return { data: null, error: { message: 'revision conflict' } };
        }
        taskRow = {
          ...taskRow,
          state: args['p_state'] as TaskState,
          revision: taskRow.revision + 1,
        };
        return { data: taskRow.revision, error: null };
      }
      return { data: null, error: null };
    },
  };

  return {
    caller: { db: db as never, userId: USER },
    getTaskRow: () => taskRow,
  };
}

function makeQueryWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
}

const prevAuthMode = process.env['AUTH_MODE'];

beforeEach(() => {
  process.env['AUTH_MODE'] = 'local';
  callOrder.length = 0;
  mockAuthUser = { id: USER };
  mockPrimaryEngine = { ...DEFAULT_PRIMARY_ENGINE };
  mockBridgeState = {
    supported: true,
    devices: [],
    jobs: [],
    primaryEngine: DEFAULT_PRIMARY_ENGINE,
  };
  getBridgeMock.mockImplementation(async () => mockBridgeState);
  dispatchStepMock.mockResolvedValue({
    job: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      kind: 'task_step',
      deviceId: '22222222-2222-4222-8222-222222222222',
      deviceName: '离线设备',
      agentId: 'agy-app',
      agentLabel: 'Antigravity App（可见会话）',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
      cwd: '',
      cwdMode: 'direct',
      deliveryMode: 'mcp_async',
      conversationId: '',
      resumeConversationId: '',
      queueReason: '设备当前离线，上线后自动领取',
      triggeredBy: '主 AI 引擎接管',
      taskId: TASK_ID,
      taskTitle: '任务',
      stepId: 's1',
      stepTitle: '步骤 1',
      chatScope: '',
      chatSessionId: '',
      chatSurface: '',
      playbookId: '',
      citedMaterialIds: [],
      prompt: '',
      status: 'queued',
      createdAt: '',
      startedAt: '',
      finishedAt: '',
      progress: '',
      logs: [],
      resultSummary: '',
      error: '',
      artifacts: [],
    },
  });
});

afterEach(() => {
  vi.clearAllMocks();
  if (prevAuthMode === undefined) delete process.env['AUTH_MODE'];
  else process.env['AUTH_MODE'] = prevAuthMode;
});

describe('Neon Review R-2: P0-5 fallback refresh/resume flow (no 409)', () => {
  it('cancelBridgeJob(forFallback: true) releases running task_step via resume without pausing so pendingWork stays runnable', async () => {
    const mock = makeMockDb(makeRunningTask());
    const { device } = await registerBridgeDevice(mock.caller, { name: 'Mac-Dev', role: 'dev' });
    const auth = { caller: mock.caller, deviceId: device.id, deviceName: device.name };
    await recordDeviceHeartbeat(auth, {
      platform: 'darwin-arm64',
      hostname: 'mac-dev',
      sidecarMode: true,
      defaultCwd: '',
      recentDirs: [],
      agents: [
        { id: 'agy-app', label: 'Antigravity App', kind: 'agent', available: true, status: 'available', detail: 'ok', loginHint: '', version: '', supportsResume: true },
      ],
    });

    const { job } = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_ID,
      revision: mock.getTaskRow().revision,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    const claimed = await claimNextJobForDevice(auth);
    expect(claimed?.job.id).toBe(job.id);
    expect(upgradeState(mock.getTaskRow().state).working).toBe('s1');
    const revAfterClaim = mock.getTaskRow().revision;

    // Fallback cancel releases working lock WITHOUT pausing or setting error.
    await cancelBridgeJob(mock.caller, job.id, { forFallback: true });
    const afterFallbackCancel = upgradeState(mock.getTaskRow().state);
    expect(mock.getTaskRow().revision).toBe(revAfterClaim + 1);
    expect(afterFallbackCancel.working).toBeNull();
    expect(afterFallbackCancel.paused).toBe(false);
    expect(afterFallbackCancel.error).toBeNull();
    expect(pendingWork(afterFallbackCancel)?.id).toBe('s1');

    // Contrast: normal cancel still pauses the task and records error.
    const { job: job2 } = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_ID,
      revision: mock.getTaskRow().revision,
      deviceId: device.id,
      agentId: 'agy-app',
    });
    await claimNextJobForDevice(auth);
    await cancelBridgeJob(mock.caller, job2.id);
    const afterNormalCancel = upgradeState(mock.getTaskRow().state);
    expect(afterNormalCancel.working).toBeNull();
    expect(afterNormalCancel.paused).toBe(true);
    expect(afterNormalCancel.error).toContain('已中止');
    expect(pendingWork(afterNormalCancel)).toBeNull();
  });

  it('cancelBridgeJob(forFallback: true) releases running task_understand cleanly for builtin fallback', async () => {
    const mock = makeMockDb(makeConfirmingTask());
    const { device } = await registerBridgeDevice(mock.caller, { name: 'Mac-Understand', role: 'dev' });
    const auth = { caller: mock.caller, deviceId: device.id, deviceName: device.name };
    await recordDeviceHeartbeat(auth, {
      platform: 'darwin-arm64',
      hostname: 'mac-u',
      sidecarMode: true,
      defaultCwd: '',
      recentDirs: [],
      agents: [
        { id: 'agy-app', label: 'Antigravity App', kind: 'agent', available: true, status: 'available', detail: 'ok', loginHint: '', version: '', supportsResume: true },
      ],
    });
    await updatePrimaryEngine(mock.caller, { mode: 'device', deviceId: device.id, agentId: 'agy-app', model: DEFAULT_PRIMARY_ENGINE_MODEL });

    const { job } = await dispatchTaskUnderstandToDevice(mock.caller, { taskId: TASK_ID, revision: 1 });
    await claimNextJobForDevice(auth);
    expect(upgradeState(mock.getTaskRow().state).working).toBe('understand');

    await cancelBridgeJob(mock.caller, job.id, { forFallback: true });
    const st = upgradeState(mock.getTaskRow().state);
    expect(st.working).toBeNull();
    expect(st.error).toBeNull();
    expect(needsUnderstanding(st)).toBe(true);
  });

  it('RemoteStepCard awaits cancel(forFallback: true) and wb.refresh() before invoking wb.runStepNow', async () => {
    const runningJob: BridgeJob = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01',
      kind: 'task_step',
      deviceId: '22222222-2222-4222-8222-222222222201',
      deviceName: 'Mac-Dev',
      agentId: 'agy-app',
      agentLabel: 'Antigravity App',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
      cwd: '',
      cwdMode: 'direct',
      deliveryMode: 'mcp_async',
      conversationId: '',
      resumeConversationId: '',
      queueReason: '',
      triggeredBy: '主 AI 引擎接管',
      taskId: TASK_ID,
      taskTitle: '任务',
      stepId: 's1',
      stepTitle: '步骤 1',
      chatScope: '',
      chatSessionId: '',
      chatSurface: '',
      playbookId: '',
      citedMaterialIds: [],
      prompt: '',
      status: 'running',
      createdAt: '',
      startedAt: '',
      finishedAt: '',
      progress: '正在执行…',
      logs: [],
      resultSummary: '',
      error: '',
      artifacts: [],
    };
    mockBridgeState = { ...mockBridgeState, jobs: [runningJob] };

    const Wrapper = makeQueryWrapper();
    render(
      createElement(
        Wrapper,
        null,
        createElement(RemoteStepCard, {
          taskId: TASK_ID,
          revision: 1,
          step: makeWorkStep('s1'),
          paused: false,
          working: null,
          hasOutput: false,
          forceShow: true,
        }),
      ),
    );

    const btn = await screen.findByRole('button', { name: /仅这次改用内置 DeepSeek/ });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(runStepNowMock).toHaveBeenCalledWith({ allowBuiltinFallback: true });
    });

    expect(cancelJobMock).toHaveBeenCalledWith({ data: { id: runningJob.id, forFallback: true } });
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual([
      `cancel:${JSON.stringify({ data: { id: runningJob.id, forFallback: true } })}`,
      'refresh',
      'runStepNow',
    ]);
  });
});

describe('Neon Review R-2: P1-9 offline queueing & P1-10 device switch agent update', () => {
  it('allows offline task_step queueing when device is offline with cached unavailable/offline agent', async () => {
    const mock = makeMockDb(makeRunningTask());
    const { device } = await registerBridgeDevice(mock.caller, { name: 'Mac-Offline', role: 'dev' });

    // Persist stale offline lastSeenAt + cached offline agy-app (no livePresence in memory => offline).
    const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await mutateBridge(mock.caller.db, USER, (bridge) => ({
      bridge: {
        devices: bridge.devices.map((d) =>
          d.id === device.id
            ? {
                ...d,
                lastSeenAt: staleAt,
                agents: [
                  {
                    id: 'agy-app',
                    label: 'Antigravity App（可见会话）',
                    kind: 'agent' as const,
                    available: false,
                    status: 'offline' as const,
                    detail: '需 Sidecar',
                    loginHint: '',
                    version: '',
                    supportsResume: true,
                  },
                ],
              }
            : d,
        ),
      },
      result: undefined,
    }));

    // Without allowOfflineQueue, still rejects offline device.
    await expect(
      dispatchTaskStepToDevice(mock.caller, {
        taskId: TASK_ID,
        revision: 1,
        deviceId: device.id,
        agentId: 'agy-app',
      }),
    ).rejects.toThrow('离线');

    // With allowOfflineQueue: true, accepts queueing despite cached offline agent status.
    const queued = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_ID,
      revision: 1,
      deviceId: device.id,
      agentId: 'agy-app',
      allowOfflineQueue: true,
    });
    expect(queued.job.status).toBe('queued');
    expect(queued.job.model).toBe(DEFAULT_PRIMARY_ENGINE_MODEL);
    expect(queued.job.queueReason).toContain('离线');

    // When the device comes online with agy-app still offline (no Sidecar), online guard still rejects.
    await cancelBridgeJob(mock.caller, queued.job.id);
    const auth = { caller: mock.caller, deviceId: device.id, deviceName: device.name };
    await recordDeviceHeartbeat(auth, {
      platform: 'darwin-arm64',
      hostname: 'mac-off',
      sidecarMode: false,
      defaultCwd: '',
      recentDirs: [],
      agents: [
        {
          id: 'agy-app',
          label: 'Antigravity App（可见会话）',
          kind: 'agent',
          available: false,
          status: 'offline',
          detail: '未启动 Sidecar',
          loginHint: 'setup-sidecar --enable',
          version: '',
          supportsResume: true,
        },
      ],
    });
    await expect(
      dispatchTaskStepToDevice(mock.caller, {
        taskId: TASK_ID,
        revision: mock.getTaskRow().revision,
        deviceId: device.id,
        agentId: 'agy-app',
        allowOfflineQueue: true,
      }),
    ).rejects.toThrow('Sidecar');
  });

  it('keeps offline device agents selectable in RemoteStepCard and switches agentId when changing target device', async () => {
    const offlineDev: PublicBridgeDevice = {
      id: '22222222-2222-4222-8222-222222222211',
      name: 'Mac-离线',
      role: 'dev',
      platform: 'darwin-arm64',
      hostname: 'mac-off',
      tags: [],
      agents: [
        {
          id: 'agy-app',
          label: 'Antigravity App（可见会话）',
          kind: 'agent',
          available: false,
          status: 'offline',
          detail: '离线缓存',
          loginHint: '',
          version: '',
          supportsResume: true,
        },
      ],
      tokenLast4: '1111',
      installTokenExpiresAt: '',
      maxConcurrency: 1,
      maxLoadAvg: 0,
      minFreeMemMb: 0,
      defaultCwd: '',
      sidecarMode: true,
      recentDirs: [],
      sessionVersion: 1,
      createdAt: '',
      lastSeenAt: '',
      revokedAt: '',
      online: false,
      connectionStatus: 'offline',
    };
    const codexOnlyOnlineDev: PublicBridgeDevice = {
      ...offlineDev,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Win-在线',
      role: 'test',
      online: true,
      connectionStatus: 'online',
      agents: [
        {
          id: 'agy-app',
          label: 'Antigravity App（可见会话）',
          kind: 'agent',
          available: false,
          status: 'missing',
          detail: '未安装',
          loginHint: '',
          version: '',
          supportsResume: true,
        },
        {
          id: 'codex',
          label: 'Codex',
          kind: 'agent',
          available: true,
          status: 'available',
          detail: 'codex exec',
          loginHint: '',
          version: '',
          supportsResume: false,
        },
      ],
    };

    mockBridgeState = {
      supported: true,
      devices: [offlineDev, codexOnlyOnlineDev],
      jobs: [],
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
    };

    const step: WorkflowStep = {
      ...makeWorkStep('s1'),
      executor: {
        mode: 'device',
        deviceId: offlineDev.id,
        deviceName: offlineDev.name,
        agentId: 'agy-app',
        agentLabel: 'Antigravity App（可见会话）',
        cwd: '',
        cwdMode: 'direct',
      },
    };

    const Wrapper = makeQueryWrapper();
    render(
      createElement(
        Wrapper,
        null,
        createElement(RemoteStepCard, {
          taskId: TASK_ID,
          revision: 1,
          step,
          paused: false,
          working: null,
          hasOutput: false,
        }),
      ),
    );

    const dispatchBtn = await screen.findByTestId('bridge-dispatch-btn');
    expect(dispatchBtn).toHaveTextContent('离线排队');
    expect(dispatchBtn).not.toBeDisabled();

    // P1-9: offline device's cached offline agent option must NOT be disabled.
    const selects = screen.getAllByTestId('native-select') as HTMLSelectElement[];
    const deviceSelect = selects[0]!;
    const agentSelect = selects[1]!;
    const agyOption = Array.from(agentSelect.options).find((o) => o.value === 'agy-app');
    expect(agyOption?.disabled).toBe(false);

    // P1-10: switching target device to codexOnlyOnlineDev must auto-switch agentId from unavailable agy-app to codex.
    fireEvent.change(deviceSelect, { target: { value: codexOnlyOnlineDev.id } });
    await waitFor(() => {
      expect(agentSelect.value).toBe('codex');
    });

    fireEvent.click(dispatchBtn);
    await waitFor(() => {
      expect(dispatchStepMock).toHaveBeenCalledWith({
        data: expect.objectContaining({
          deviceId: codexOnlyOnlineDev.id,
          agentId: 'codex',
        }),
      });
    });
  });
});

describe('Neon Review R-2: P1-11 decoupled useBridgeState & P2-6 forcedBuiltin reset', () => {
  it('device-bridge.ts has no React/React-Query/bridge.functions imports and useBridgeState reacts to auth user', async () => {
    const src = readFileSync(path.resolve(process.cwd(), 'src/lib/device-bridge.ts'), 'utf8');
    expect(src).not.toContain('@tanstack/react-query');
    expect(src).not.toContain('@tanstack/react-start');
    expect(src).not.toContain('./bridge.functions');
    expect(src).not.toContain('export function useBridgeState');

    mockAuthUser = null;
    const Wrapper = makeQueryWrapper();
    const { result, rerender } = renderHook(() => useBridgeState(false), { wrapper: Wrapper });
    expect(result.current.fetchStatus).toBe('idle');
    expect(getBridgeMock).not.toHaveBeenCalled();

    mockAuthUser = { id: USER };
    rerender();
    await waitFor(() => {
      expect(getBridgeMock).toHaveBeenCalledTimes(1);
    });
  });

  it('resets forcedBuiltin when stepId, targetKey, or sessionId changes', async () => {
    const Wrapper = makeQueryWrapper();
    const { result, rerender } = renderHook(
      (props: { targetKey: string; stepId?: string; sessionId?: string }) =>
        useBridgeTakeover({
          kind: 'task_step',
          targetKey: props.targetKey,
          userId: USER,
          stepId: props.stepId,
          sessionId: props.sessionId,
        }),
      {
        wrapper: Wrapper,
        initialProps: { targetKey: TASK_ID, stepId: 's1', sessionId: 'sess-1' },
      },
    );

    expect(result.current.forcedBuiltin).toBe(false);
    await act(async () => {
      await result.current.fallbackBuiltin();
    });
    expect(result.current.forcedBuiltin).toBe(true);

    rerender({ targetKey: TASK_ID, stepId: 's2', sessionId: 'sess-1' });
    expect(result.current.forcedBuiltin).toBe(false);

    await act(async () => {
      await result.current.fallbackBuiltin();
    });
    expect(result.current.forcedBuiltin).toBe(true);

    rerender({ targetKey: '44444444-4444-4444-8444-444444444444', stepId: 's2', sessionId: 'sess-1' });
    expect(result.current.forcedBuiltin).toBe(false);

    await act(async () => {
      await result.current.fallbackBuiltin();
    });
    expect(result.current.forcedBuiltin).toBe(true);

    rerender({ targetKey: '44444444-4444-4444-8444-444444444444', stepId: 's2', sessionId: 'sess-2' });
    expect(result.current.forcedBuiltin).toBe(false);
  });
});

describe('Neon Review R-2: P1-12 Gemini 4 Neon model enforcement (server & adapters)', () => {
  it('enforces Neon model policy on updatePrimaryEngine, dispatchTaskStepToDevice, dispatchProbeJob, and dispatchTaskUnderstandToDevice', async () => {
    const mock = makeMockDb(makeRunningTask());
    const { device } = await registerBridgeDevice(mock.caller, { name: 'Neon-Host', role: 'dev' });
    const auth = { caller: mock.caller, deviceId: device.id, deviceName: device.name };
    await recordDeviceHeartbeat(auth, {
      platform: 'darwin-arm64',
      hostname: 'neon-host',
      sidecarMode: true,
      defaultCwd: '',
      recentDirs: [],
      agents: [
        { id: 'agy-app', label: 'Antigravity App', kind: 'agent', available: true, status: 'available', detail: 'ok', loginHint: '', version: '', supportsResume: true },
        { id: 'agy', label: 'Antigravity CLI', kind: 'agent', available: true, status: 'available', detail: 'ok', loginHint: '', version: '', supportsResume: true },
        { id: 'deepseek', label: 'DeepSeek', kind: 'agent', available: true, status: 'available', detail: 'ok', loginHint: '', version: '', supportsResume: false },
      ],
    });

    // updatePrimaryEngine rejects hydrogen & flash.
    await expect(
      updatePrimaryEngine(mock.caller, { mode: 'device', deviceId: device.id, model: 'gemini-4-hydrogen-tiered-high' }),
    ).rejects.toThrow(/Neon|hydrogen|flash/i);
    await expect(
      updatePrimaryEngine(mock.caller, { mode: 'device', deviceId: device.id, model: 'flash_lite' }),
    ).rejects.toThrow(/Neon|hydrogen|flash/i);

    // Empty model defaults to DEFAULT_PRIMARY_ENGINE_MODEL.
    const saved = await updatePrimaryEngine(mock.caller, { mode: 'device', deviceId: device.id, model: '' });
    expect(saved.model).toBe(DEFAULT_PRIMARY_ENGINE_MODEL);

    // dispatchTaskStepToDevice rejects forbidden models and fills Neon default when model is empty on agy-app/agy.
    await expect(
      dispatchTaskStepToDevice(mock.caller, {
        taskId: TASK_ID,
        revision: 1,
        deviceId: device.id,
        agentId: 'agy-app',
        model: 'gemini-4-hydrogen-tiered-high',
      }),
    ).rejects.toThrow(/Neon|hydrogen|flash/i);
    await expect(
      dispatchTaskStepToDevice(mock.caller, {
        taskId: TASK_ID,
        revision: 1,
        deviceId: device.id,
        agentId: 'agy',
        model: 'flash',
      }),
    ).rejects.toThrow(/Neon|hydrogen|flash/i);

    const stepRes = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_ID,
      revision: 1,
      deviceId: device.id,
      agentId: 'agy-app',
      model: '',
    });
    expect(stepRes.job.model).toBe(DEFAULT_PRIMARY_ENGINE_MODEL);

    // dispatchProbeJob populates Neon model for agy-app and agy, leaves empty for deepseek.
    const probeAgyApp = await dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'agy-app', prompt: 'ping' });
    expect(probeAgyApp.job.model).toBe(DEFAULT_PRIMARY_ENGINE_MODEL);
    const probeAgyCli = await dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'agy', prompt: 'ping' });
    expect(probeAgyCli.job.model).toBe(DEFAULT_PRIMARY_ENGINE_MODEL);
    const probeDeepSeek = await dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'deepseek', prompt: 'ping' });
    expect(probeDeepSeek.job.model).toBe('');

    // dispatchTaskUnderstandToDevice rejects forbidden models.
    const mockUnderstand = makeMockDb(makeConfirmingTask());
    const reg2 = await registerBridgeDevice(mockUnderstand.caller, { name: 'Neon-U', role: 'dev' });
    await expect(
      dispatchTaskUnderstandToDevice(mockUnderstand.caller, {
        taskId: TASK_ID,
        revision: 1,
        deviceId: reg2.device.id,
        model: 'flash',
      }),
    ).rejects.toThrow(/Neon|hydrogen|flash/i);
  });

  it('adapters.mjs always injects DEFAULT_NEON_MODEL on agy-app, agy CLI, and l3_json when job.model is empty and rejects hydrogen/flash', async () => {
    const adaptersUrl = pathToFileURL(path.resolve(process.cwd(), 'scripts/bridge/adapters.mjs')).href;
    const adaptersMod = (await import(/* @vite-ignore */ adaptersUrl)) as {
      runAgyAppSidecar: (opts: {
        exe: string;
        job: Record<string, unknown>;
        prompt: string;
        onLog: (m: string) => void;
      }) => Promise<{ items?: { body: string }[] }>;
      executeAdapterJob: (opts: {
        adapter: { id: string; label: string; runner: unknown };
        adaptersMap: Map<string, { runner: unknown }>;
        job: Record<string, unknown>;
        context: unknown;
        homeDir: string;
        defaultCwd: string;
        onLog: (m: string) => void;
      }) => Promise<{ items: { body: string }[] }>;
      detectAdapters: () => Promise<{
        map: Map<string, { runner?: { type: string; buildArgs?: (p: string, j?: Record<string, unknown>) => string[] } | null }>;
      }>;
    };

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'xiansuo-r2-test-'));
    const prevPath = process.env['PATH'] ?? '';
    const prevAllowedRoots = process.env['XIANSUO_BRIDGE_ALLOWED_ROOTS'];
    try {
      const stubExe = path.join(tmpDir, 'agy');
      writeFileSync(
        stubExe,
        `#!${process.execPath}\nif (process.argv[2] === 'models') { console.log('gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)'); process.exit(0); }\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`,
        'utf8',
      );
      chmodSync(stubExe, 0o755);
      process.env['PATH'] = `${tmpDir}${path.delimiter}${prevPath}`;
      process.env['XIANSUO_BRIDGE_ALLOWED_ROOTS'] = `${os.homedir()}${path.delimiter}${tmpDir}`;

      // 1) agy-app Sidecar: empty job.model still injects --model=gemini-4-neon-xhigh
      const agyAppOut = await adaptersMod.runAgyAppSidecar({
        exe: stubExe,
        job: { id: 'job-1', kind: 'probe', taskId: '', stepTitle: '探针', model: '' },
        prompt: 'hello',
        onLog: () => undefined,
      });
      const body1 = agyAppOut.items?.[0]?.body ?? '';
      expect(body1).toContain(`--model=${DEFAULT_PRIMARY_ENGINE_MODEL}`);

      // agy-app Sidecar rejects hydrogen/flash
      await expect(
        adaptersMod.runAgyAppSidecar({
          exe: stubExe,
          job: { id: 'job-2', kind: 'probe', taskId: '', stepTitle: '探针', model: 'gemini-4-hydrogen-tiered-high' },
          prompt: 'hello',
          onLog: () => undefined,
        }),
      ).rejects.toThrow(/Neon|hydrogen|flash/i);

      // 2) l3_json via agy CLI: empty job.model still injects --model gemini-4-neon-xhigh
      const l3Map = new Map([['agy', { runner: { type: 'cli', exe: stubExe } }]]);
      const l3Res = await adaptersMod.executeAdapterJob({
        adapter: { id: 'agy-app', label: 'Antigravity', runner: { type: 'agy_app', exe: stubExe } },
        adaptersMap: l3Map,
        job: { id: 'job-3', kind: 'l3_json', stepTitle: 'L3', model: '', prompt: '{}' },
        context: { call: 'test', system: 'sys', user: { a: 1 } },
        homeDir: tmpDir,
        defaultCwd: tmpDir,
        onLog: () => undefined,
      });
      const l3Args = JSON.parse(l3Res.items[0]!.body) as string[];
      expect(l3Args).toContain('--model');
      expect(l3Args[l3Args.indexOf('--model') + 1]).toBe(DEFAULT_PRIMARY_ENGINE_MODEL);

      await expect(
        adaptersMod.executeAdapterJob({
          adapter: { id: 'agy-app', label: 'Antigravity', runner: { type: 'agy_app', exe: stubExe } },
          adaptersMap: l3Map,
          job: { id: 'job-4', kind: 'l3_json', stepTitle: 'L3', model: 'flash', prompt: '{}' },
          context: { call: 'test', system: 'sys', user: { a: 1 } },
          homeDir: tmpDir,
          defaultCwd: tmpDir,
          onLog: () => undefined,
        }),
      ).rejects.toThrow(/Neon|hydrogen|flash/i);

      // 3) agy CLI adapter buildArgs: empty job.model still injects --model gemini-4-neon-xhigh
      const detected = await adaptersMod.detectAdapters();
      const agyRunner = detected.map.get('agy')?.runner;
      expect(agyRunner?.type).toBe('cli');
      expect(typeof agyRunner?.buildArgs).toBe('function');
      const args = agyRunner!.buildArgs!('hi', { model: '' });
      expect(args).toContain('--model');
      expect(args[args.indexOf('--model') + 1]).toBe(DEFAULT_PRIMARY_ENGINE_MODEL);
      expect(() => agyRunner!.buildArgs!('hi', { model: 'hydrogen' })).toThrow(/Neon|hydrogen|flash/i);
    } finally {
      process.env['PATH'] = prevPath;
      if (prevAllowedRoots === undefined) delete process.env['XIANSUO_BRIDGE_ALLOWED_ROOTS'];
      else process.env['XIANSUO_BRIDGE_ALLOWED_ROOTS'] = prevAllowedRoots;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Neon Review R-2: P2-7 terminal job guards in completeBridgeJob & failBridgeJob', () => {
  it('completeBridgeJob is idempotent on done jobs and failBridgeJob never overwrites done or cancelled jobs', async () => {
    const mock = makeMockDb(makeRunningTask());
    const { device } = await registerBridgeDevice(mock.caller, { name: 'Mac-Terminal', role: 'dev' });
    const auth = { caller: mock.caller, deviceId: device.id, deviceName: device.name };
    await recordDeviceHeartbeat(auth, {
      platform: 'darwin-arm64',
      hostname: 'mac-term',
      sidecarMode: false,
      defaultCwd: '',
      recentDirs: [],
      agents: [
        { id: 'deepseek', label: 'DeepSeek', kind: 'agent', available: true, status: 'available', detail: 'ok', loginHint: '', version: '', supportsResume: false },
      ],
    });

    // 1) task_step completed -> duplicate completeBridgeJob returns ok/done and NEVER fails the job
    const { job: stepJob } = await dispatchTaskStepToDevice(mock.caller, {
      taskId: TASK_ID,
      revision: 1,
      deviceId: device.id,
      agentId: 'deepseek',
    });
    await claimNextJobForDevice(auth);
    const firstComplete = await completeBridgeJob(auth, {
      jobId: stepJob.id,
      title: '首版结果',
      summary: '已完成',
      items: [{ title: '卡片', body: '正文' }],
      questions: [],
      artifacts: [],
    });
    expect(firstComplete.status).toBe('done');

    const dupComplete = await completeBridgeJob(auth, {
      jobId: stepJob.id,
      title: '重放回调',
      summary: '重复发送',
      items: [{ title: '卡片', body: '正文' }],
      questions: [],
      artifacts: [],
    });
    expect(dupComplete).toEqual({ ok: true, status: 'done' });

    // failBridgeJob on already-done job must NOT overwrite status to failed.
    await failBridgeJob(auth, { jobId: stepJob.id, message: '迟到的进程退出错误' });
    const afterDoneFail = await getPublicBridgeState(mock.caller);
    expect(afterDoneFail.jobs.find((j) => j.id === stepJob.id)?.status).toBe('done');

    // 2) cancelled job -> late daemon abort failBridgeJob must keep status cancelled.
    const { job: probeJob } = await dispatchProbeJob(mock.caller, {
      deviceId: device.id,
      agentId: 'deepseek',
      prompt: 'cancel me',
    });
    await claimNextJobForDevice(auth);
    await cancelBridgeJob(mock.caller, probeJob.id);

    await failBridgeJob(auth, { jobId: probeJob.id, message: '已被工作台取消' });
    const afterCancelFail = await getPublicBridgeState(mock.caller);
    expect(afterCancelFail.jobs.find((j) => j.id === probeJob.id)?.status).toBe('cancelled');
  });
});
