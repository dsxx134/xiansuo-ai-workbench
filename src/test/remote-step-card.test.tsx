import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelBridgeJobFn,
  dispatchTaskStepFn,
  getBridgeStateFn,
} from '@/lib/bridge.functions';
import { DEFAULT_PRIMARY_ENGINE, type BridgeJob, type PublicBridgeDevice, type PublicBridgeState } from '@/lib/device-bridge';
import type { WorkflowStep } from '@/lib/workbench-engine';

const refreshMock = vi.fn(async () => undefined);
const actMock = vi.fn(async () => true);
const runStepNowMock = vi.fn(async () => undefined);
const dispatchStepMock = vi.fn();
const cancelJobMock = vi.fn();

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
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('@/lib/workbench-store', () => ({
  useWorkbench: () => ({
    userId: '00000000-0000-4000-8000-000000000001',
    busy: false,
    primaryEngine: mockPrimaryEngine,
    refresh: refreshMock,
    act: actMock,
    runStepNow: runStepNowMock,
  }),
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === getBridgeStateFn) return async () => mockBridgeState;
      if (fn === dispatchTaskStepFn) return dispatchStepMock;
      if (fn === cancelBridgeJobFn) return cancelJobMock;
      return async () => ({});
    },
  };
});

import { RemoteStepCard } from '@/components/workbench/RemoteStepCard';

const DEV_1: PublicBridgeDevice = {
  id: '22222222-2222-4222-8222-222222222222',
  name: '开发机-Mac',
  role: 'dev',
  platform: 'darwin-arm64',
  hostname: 'mac-dev',
  tags: [],
  agents: [
    {
      id: 'agy-app',
      label: 'Antigravity App（可见会话）',
      kind: 'agent',
      available: true,
      status: 'available',
      detail: 'Sidecar 在线',
      loginHint: '',
      version: '1.0',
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
      version: '1.0',
      supportsResume: false,
    },
    {
      id: 'claude',
      label: 'Claude Code',
      kind: 'agent',
      available: false,
      status: 'unauthenticated',
      detail: '未登录',
      loginHint: '请在终端运行 claude login',
      version: '',
      supportsResume: false,
    },
    {
      id: 'screen-record',
      label: '软件操作录屏（ffmpeg）',
      kind: 'recorder',
      available: true,
      status: 'available',
      detail: 'avfoundation',
      loginHint: '',
      version: '',
      supportsResume: false,
    },
  ],
  tokenLast4: 'UvWx',
  installTokenExpiresAt: '',
  maxConcurrency: 2,
  maxLoadAvg: 0,
  minFreeMemMb: 0,
  defaultCwd: '/repo/app',
  sidecarMode: true,
  recentDirs: ['/Users/imac/src/xiansuo-ai-workbench-cloud'],
  sessionVersion: 1,
  createdAt: '2026-12-09T00:00:00Z',
  lastSeenAt: new Date().toISOString(),
  revokedAt: '',
  online: true,
  connectionStatus: 'online',
};

const BASE_STEP: WorkflowStep = {
  id: 's1',
  title: '生成代码修改方案',
  detail: '检查目标文件并输出补丁',
  kind: 'work',
  requiresConfirmation: true,
  pauseOnQuestion: false,
  needs: [],
  ask: '',
  output: '文档',
  outputName: '方案',
  outputPath: '',
  skill: null,
  executor: {
    mode: 'device',
    deviceId: DEV_1.id,
    deviceName: DEV_1.name,
    agentId: 'agy-app',
    agentLabel: 'Antigravity App（可见会话）',
    cwd: '/Users/imac/src/xiansuo-ai-workbench-cloud',
    cwdMode: 'direct',
  },
};

function renderWithQuery(ui: ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('RemoteStepCard (R2)', () => {
  beforeEach(() => {
    mockPrimaryEngine = { ...DEFAULT_PRIMARY_ENGINE };
    mockBridgeState = {
      supported: true,
      devices: [DEV_1],
      jobs: [
        {
          id: '99999999-9999-4999-8999-999999999999',
          kind: 'task_step',
          deviceId: DEV_1.id,
          deviceName: DEV_1.name,
          agentId: 'agy-app',
          agentLabel: 'Antigravity App（可见会话）',
          model: 'gemini-4-neon-xhigh',
          cwd: '',
          cwdMode: 'direct',
          deliveryMode: 'mcp_async',
          conversationId: 'conv-12345678',
          resumeConversationId: '',
          queueReason: '',
          triggeredBy: '机主手动派发',
          taskId: '33333333-3333-4333-8333-333333333333',
          taskTitle: '任务标题',
          stepId: 's0',
          stepTitle: '上一步',
          chatScope: '',
          chatSessionId: '',
          chatSurface: '',
          playbookId: '',
          citedMaterialIds: [],
          prompt: '',
          status: 'done',
          createdAt: '',
          startedAt: '',
          finishedAt: '',
          progress: '',
          logs: [],
          resultSummary: '',
          error: '',
          artifacts: [],
        },
      ],
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
    };
    dispatchStepMock.mockResolvedValue({
      job: {
        ...mockBridgeState.jobs[0]!,
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        stepId: 's1',
        status: 'queued',
      },
    });
    cancelJobMock.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows Device selector, Agent selector, and direct prompt input + action button immediately in default ready state with advanced engineering details collapsed', async () => {
    renderWithQuery(
      <RemoteStepCard
        taskId="33333333-3333-4333-8333-333333333333"
        revision={1}
        step={BASE_STEP}
        paused={false}
        working={null}
        hasOutput={false}
      />,
    );

    const deviceSelect = await screen.findByTestId('remote-device-select');
    const agentSelect = screen.getByTestId('remote-agent-select');
    const promptInput = screen.getByTestId('remote-prompt-input') as HTMLTextAreaElement;
    const dispatchBtn = screen.getByTestId('bridge-dispatch-btn');

    expect(deviceSelect).toBeVisible();
    expect(agentSelect).toBeVisible();
    expect(promptInput).toBeVisible();
    expect(dispatchBtn).toBeVisible();
    expect(dispatchBtn).toHaveTextContent('开始执行');

    // Low-value engineering internals (cwd / recentDirs / conversationId) are collapsed by default
    const advToggle = screen.getByTestId('remote-advanced-toggle');
    expect(advToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('remote-advanced-panel')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('工作目录 cwd（可选）')).not.toBeInTheDocument();
    expect(screen.queryByText(/conv-123/)).not.toBeInTheDocument();

    // Open advanced drawer to reveal engineering controls
    fireEvent.click(advToggle);
    expect(advToggle).toHaveAttribute('aria-expanded', 'true');
    const advPanel = screen.getByTestId('remote-advanced-panel');
    expect(advPanel).toBeVisible();
    expect(screen.getByLabelText('工作目录 cwd（可选）')).toBeVisible();
    expect(advPanel.textContent).toContain('conv-123');

    // Type prompt and trigger dispatch via Cmd+Enter
    fireEvent.change(promptInput, { target: { value: '重点检查表单校验逻辑' } });
    fireEvent.keyDown(promptInput, { key: 'Enter', metaKey: true });

    await waitFor(() => {
      expect(dispatchStepMock).toHaveBeenCalledTimes(1);
    });
    expect(dispatchStepMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: 1,
        deviceId: DEV_1.id,
        agentId: 'agy-app',
        prompt: '重点检查表单校验逻辑',
        resumeConversationId: 'conv-12345678',
      }),
    });
  });

  it('displays active job progress, cancel control, and explicit-only DeepSeek fallback without auto-downgrading', async () => {
    const activeJob: BridgeJob = {
      ...mockBridgeState.jobs[0]!,
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      stepId: 's1',
      status: 'running',
      progress: 'Antigravity 正在分析代码…',
      logs: ['10:01:02 已拉起可见会话'],
    };
    mockBridgeState = {
      ...mockBridgeState,
      jobs: [activeJob],
    };

    renderWithQuery(
      <RemoteStepCard
        taskId="33333333-3333-4333-8333-333333333333"
        revision={1}
        step={BASE_STEP}
        paused={false}
        working={null}
        hasOutput={false}
      />,
    );

    expect(await screen.findByText(/正在执行 · 生成代码修改方案/)).toBeVisible();
    expect(screen.getByText(/Antigravity 正在分析代码/)).toBeVisible();
    expect(runStepNowMock).not.toHaveBeenCalled();

    // Cancel active job
    fireEvent.click(screen.getByRole('button', { name: /中止/ }));
    await waitFor(() => {
      expect(cancelJobMock).toHaveBeenCalledWith({ data: { id: activeJob.id } });
    });

    // Explicit user-clicked fallback invokes runStepNow({ allowBuiltinFallback: true })
    fireEvent.click(screen.getByRole('button', { name: /仅这次改用内置 DeepSeek/ }));
    await waitFor(() => {
      expect(runStepNowMock).toHaveBeenCalledWith({ allowBuiltinFallback: true });
    });
  });

  it('shows inline reason instead of silent disabled button when selected agent is unauthenticated', async () => {
    const unauthStep: WorkflowStep = {
      ...BASE_STEP,
      executor: {
        mode: 'device',
        deviceId: DEV_1.id,
        deviceName: DEV_1.name,
        agentId: 'claude',
        agentLabel: 'Claude Code',
        cwd: '',
        cwdMode: 'direct',
      },
    };

    renderWithQuery(
      <RemoteStepCard
        taskId="33333333-3333-4333-8333-333333333333"
        revision={1}
        step={unauthStep}
        paused={false}
        working={null}
        hasOutput={false}
      />,
    );

    expect(await screen.findByText('请在终端运行 claude login')).toBeVisible();
    expect(screen.getByRole('link', { name: '去设置检查' })).toHaveAttribute('href', '/settings');
    expect(screen.getByTestId('bridge-dispatch-btn')).toBeDisabled();
  });

  it('renders 1-line compact status bar without left log drawer when mappedToRightSession is active and running', async () => {
    const onFocusRightSession = vi.fn();
    const activeJob: BridgeJob = {
      ...mockBridgeState.jobs[0]!,
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      stepId: 's1',
      status: 'running',
      conversationId: '6223582c-9999-4999-8999-999999999999',
      sessionMode: 'reuse_anchor',
      progress: 'Antigravity 正在分析代码…',
      logs: ['10:01:02 已拉起可见会话', '10:01:05 读取知识库'],
    };
    mockBridgeState = {
      ...mockBridgeState,
      jobs: [activeJob],
    };

    renderWithQuery(
      <RemoteStepCard
        taskId="33333333-3333-4333-8333-333333333333"
        revision={1}
        step={BASE_STEP}
        paused={false}
        working={null}
        hasOutput={false}
        mappedToRightSession
        onFocusRightSession={onFocusRightSession}
      />,
    );

    const compactBar = await screen.findByTestId('remote-step-compact-bar');
    expect(compactBar).toBeVisible();
    expect(compactBar.textContent).toContain('正在执行 · 生成代码修改方案');
    expect(compactBar.textContent).toContain('已运行');
    expect(compactBar.textContent).toContain('开发机-Mac');
    expect(compactBar.textContent).toContain('会话 6223582c');
    expect(screen.getByTestId('step-session-badge')).toBeVisible();

    // Bulky left log timeline drawer and full blue card are NOT duplicated in left pane
    expect(screen.queryByText(/查看执行过程/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('remote-step-card')).not.toBeInTheDocument();

    const focusBtn = screen.getByTestId('focus-right-session-btn');
    expect(focusBtn).toHaveTextContent('在右侧查看与控制 →');
    fireEvent.click(focusBtn);
    expect(onFocusRightSession).toHaveBeenCalledTimes(1);
  });

  it('renders 1-line compact queued bar when mappedToRightSession is active and queued', async () => {
    const onFocusRightSession = vi.fn();
    const queuedJob: BridgeJob = {
      ...mockBridgeState.jobs[0]!,
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      stepId: 's1',
      status: 'queued',
      queueReason: '设备正在执行其他任务，排队等待中',
      conversationId: '',
    };
    mockBridgeState = {
      ...mockBridgeState,
      jobs: [queuedJob],
    };

    renderWithQuery(
      <RemoteStepCard
        taskId="33333333-3333-4333-8333-333333333333"
        revision={1}
        step={BASE_STEP}
        paused={false}
        working={null}
        hasOutput={false}
        mappedToRightSession
        onFocusRightSession={onFocusRightSession}
      />,
    );

    const compactBar = await screen.findByTestId('remote-step-compact-bar');
    expect(compactBar.textContent).toContain('排队中 · 生成代码修改方案 · 设备正在执行其他任务，排队等待中');
    fireEvent.click(screen.getByTestId('focus-right-session-btn'));
    expect(onFocusRightSession).toHaveBeenCalledTimes(1);
  });

  it('renders compact alert bar with direct Retry, Fresh-Session Retry, Builtin DeepSeek fallback, and right-focus actions on failed job', async () => {
    const onFocusRightSession = vi.fn();
    const failedJob: BridgeJob = {
      ...mockBridgeState.jobs[0]!,
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      stepId: 's1',
      status: 'failed',
      error: 'Sidecar 响应超时',
      conversationId: 'conv-12345678',
    };
    mockBridgeState = {
      ...mockBridgeState,
      jobs: [failedJob],
    };

    renderWithQuery(
      <RemoteStepCard
        taskId="33333333-3333-4333-8333-333333333333"
        revision={1}
        step={BASE_STEP}
        paused={false}
        working={null}
        hasOutput={false}
        mappedToRightSession
        onFocusRightSession={onFocusRightSession}
      />,
    );

    const alertBar = await screen.findByTestId('remote-step-alert-bar');
    expect(alertBar).toBeVisible();
    expect(alertBar.textContent).toContain('Sidecar 响应超时');

    const retryBtn = screen.getByTestId('step-compact-retry');
    const freshRetryBtn = screen.getByTestId('step-fresh-session-retry');
    const fallbackBtn = screen.getByTestId('step-compact-fallback');
    const focusBtn = screen.getByTestId('focus-right-session-btn');

    expect(retryBtn).toBeVisible();
    expect(freshRetryBtn).toBeVisible();
    expect(fallbackBtn).toBeVisible();
    expect(focusBtn).toBeVisible();

    // Regular retry reuses existing task session
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(dispatchStepMock).toHaveBeenCalledTimes(1);
    });
    expect(dispatchStepMock).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        taskId: '33333333-3333-4333-8333-333333333333',
        resumeConversationId: 'conv-12345678',
      }),
    });

    // Fresh-session retry explicitly forces a new conversation
    fireEvent.click(freshRetryBtn);
    await waitFor(() => {
      expect(dispatchStepMock).toHaveBeenCalledTimes(2);
    });
    expect(dispatchStepMock).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        taskId: '33333333-3333-4333-8333-333333333333',
        forceFreshSession: true,
      }),
    });

    // Explicit DeepSeek fallback
    fireEvent.click(fallbackBtn);
    await waitFor(() => {
      expect(runStepNowMock).toHaveBeenCalledWith({ allowBuiltinFallback: true });
    });

    // Focus right session panel
    fireEvent.click(focusBtn);
    expect(onFocusRightSession).toHaveBeenCalledTimes(1);
  });

  it('renders offline alert bar with rescue actions and expands full manual panel on demand when primary device is unavailable', async () => {
    const offlineDevice: PublicBridgeDevice = {
      ...DEV_1,
      online: false,
      connectionStatus: 'offline',
    };
    const primaryStep: WorkflowStep = {
      ...BASE_STEP,
      executor: undefined,
    };
    mockPrimaryEngine = {
      ...DEFAULT_PRIMARY_ENGINE,
      mode: 'device',
      deviceId: offlineDevice.id,
      deviceName: offlineDevice.name,
      agentId: 'agy-app',
    };
    mockBridgeState = {
      supported: true,
      devices: [offlineDevice],
      jobs: [],
      primaryEngine: mockPrimaryEngine,
    };
    dispatchStepMock.mockRejectedValueOnce(new Error('offline test'));

    renderWithQuery(
      <RemoteStepCard
        taskId="44444444-4444-4444-8444-444444444444"
        revision={1}
        step={primaryStep}
        paused={false}
        working={null}
        hasOutput={false}
        mappedToRightSession
      />,
    );

    const alertBar = await screen.findByTestId('remote-step-alert-bar');
    expect(alertBar.textContent).toContain('主执行设备当前离线或未配置，任务暂不静默回退');
    expect(screen.getByRole('link', { name: '查看设备' })).toHaveAttribute('href', '/settings');
    expect(screen.getByTestId('step-compact-fallback')).toBeVisible();

    // Expand full manual dispatch card on demand
    fireEvent.click(screen.getByTestId('step-open-manual-panel'));
    expect(await screen.findByTestId('remote-device-select')).toBeVisible();
    expect(screen.getByTestId('remote-agent-select')).toBeVisible();
    expect(screen.getByTestId('remote-prompt-input')).toBeVisible();

    // Collapse back to alert bar
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(await screen.findByTestId('remote-step-alert-bar')).toBeVisible();
  });

  it('renders full manual device/agent/screen-record controls when mappedToRightSession is true and forceShow is true', async () => {
    renderWithQuery(
      <RemoteStepCard
        taskId="33333333-3333-4333-8333-333333333333"
        revision={1}
        step={BASE_STEP}
        paused={false}
        working={null}
        hasOutput={false}
        mappedToRightSession
        forceShow
      />,
    );

    expect(await screen.findByTestId('remote-device-select')).toBeVisible();
    expect(screen.getByTestId('remote-agent-select')).toBeVisible();
    expect(screen.getByTestId('remote-prompt-input')).toBeVisible();
    expect(screen.getByTestId('bridge-dispatch-btn')).toBeVisible();
    expect(screen.queryByTestId('remote-step-compact-bar')).not.toBeInTheDocument();
  });
});
