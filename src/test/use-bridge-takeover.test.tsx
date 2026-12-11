import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelBridgeJobFn,
  dispatchTaskStepFn,
  getBridgeStateFn,
} from '@/lib/bridge.functions';
import { DEFAULT_PRIMARY_ENGINE, type BridgeJob, type PublicBridgeState } from '@/lib/device-bridge';

const dispatchStepMock = vi.fn();
const cancelJobMock = vi.fn();

let currentBridgeState: PublicBridgeState = {
  supported: true,
  devices: [],
  jobs: [],
  primaryEngine: DEFAULT_PRIMARY_ENGINE,
};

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
      if (fn === getBridgeStateFn) return async () => currentBridgeState;
      if (fn === dispatchTaskStepFn) return dispatchStepMock;
      if (fn === cancelBridgeJobFn) return cancelJobMock;
      return async () => ({});
    },
  };
});

import { useBridgeTakeover } from '@/hooks/use-bridge-takeover';

function makeJob(overrides: Partial<BridgeJob> = {}): BridgeJob {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind: 'task_step',
    deviceId: '22222222-2222-4222-8222-222222222222',
    deviceName: '开发机-Mac',
    agentId: 'agy-app',
    agentLabel: 'Antigravity App（可见会话）',
    model: 'gemini-4-neon-xhigh',
    cwd: '',
    cwdMode: 'direct',
    deliveryMode: 'mcp_async',
    conversationId: '',
    resumeConversationId: '',
    queueReason: '',
    triggeredBy: '机主手动派发',
    taskId: '33333333-3333-4333-8333-333333333333',
    taskTitle: '测试任务',
    stepId: 's1',
    stepTitle: '第一步',
    chatScope: '',
    chatSessionId: '',
    chatSurface: '',
    playbookId: '',
    citedMaterialIds: [],
    prompt: '',
    status: 'running',
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    finishedAt: '',
    progress: '执行中…',
    logs: [],
    resultSummary: '',
    error: '',
    artifacts: [],
    ...overrides,
  };
}

describe('useBridgeTakeover', () => {
  beforeEach(() => {
    currentBridgeState = {
      supported: true,
      devices: [],
      jobs: [],
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
    };
    dispatchStepMock.mockResolvedValue({ job: makeJob({ status: 'queued' }) });
    cancelJobMock.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('tracks dispatch, completion, cancel, and explicit-only fallback without silent downgrade', async () => {
    const onComplete = vi.fn();
    const onError = vi.fn();
    const onFallbackBuiltin = vi.fn();

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(
      () =>
        useBridgeTakeover({
          kind: 'task_step',
          targetKey: '33333333-3333-4333-8333-333333333333',
          userId: 'u1',
          stepId: 's1',
          fast: true,
          onComplete,
          onError,
          onFallbackBuiltin,
        }),
      { wrapper },
    );

    // Dispatch step
    await act(async () => {
      await result.current.dispatchStep({
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: 1,
        deviceId: '22222222-2222-4222-8222-222222222222',
        agentId: 'agy-app',
      });
    });
    expect(dispatchStepMock).toHaveBeenCalledTimes(1);

    // Running job appears in bridge state
    const running = makeJob({ status: 'running' });
    currentBridgeState = { ...currentBridgeState, jobs: [running] };
    await qc.invalidateQueries({ queryKey: ['bridge-state'] });
    await waitFor(() => {
      expect(result.current.activeJob?.id).toBe(running.id);
    });
    expect(onFallbackBuiltin).not.toHaveBeenCalled();

    // Job finishes -> onComplete fires once
    const done = makeJob({ status: 'done', finishedAt: new Date().toISOString() });
    currentBridgeState = { ...currentBridgeState, jobs: [done] };
    await qc.invalidateQueries({ queryKey: ['bridge-state'] });
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledWith(done);
    });
    expect(onError).not.toHaveBeenCalled();
    expect(onFallbackBuiltin).not.toHaveBeenCalled();

    // New running job -> explicit user fallback cancels & triggers onFallbackBuiltin
    const running2 = makeJob({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', status: 'running' });
    currentBridgeState = { ...currentBridgeState, jobs: [running2] };
    await qc.invalidateQueries({ queryKey: ['bridge-state'] });
    await waitFor(() => {
      expect(result.current.activeJob?.id).toBe(running2.id);
    });

    await act(async () => {
      await result.current.fallbackBuiltin();
    });
    expect(cancelJobMock).toHaveBeenCalledWith({ data: { id: running2.id, forFallback: true } });
    expect(result.current.forcedBuiltin).toBe(true);
    expect(onFallbackBuiltin).toHaveBeenCalledWith(running2);
  });
});
