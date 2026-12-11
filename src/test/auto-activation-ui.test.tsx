import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PRIMARY_ENGINE, type PublicBridgeDevice } from '@/lib/device-bridge';
import { DEFAULT_AUTO_ACTIVATION_SETTINGS, DEFAULT_OWNER_NOTIFY_SETTINGS, kbShape, type KbSettings } from '@/lib/settings-shape';
import type { TaskCardNode } from '@/components/workbench/TaskCardSheet';

const {
  setTaskAutoActivateMock,
  saveOwnerNotifyConfigMock,
  sendTestOwnerNotificationMock,
  listAgentGrantsMock,
  refreshMock,
  toastSuccessMock,
  toastErrorMock,
  workbenchState,
  bridgeDevicesState,
} = vi.hoisted(() => ({
  setTaskAutoActivateMock: vi.fn(async () => ({
    taskId: '11111111-1111-4111-8111-111111111111',
    autoActivate: { enabled: true, missedPolicy: 'run_within_30m' as const, deviceId: '' },
    changed: true,
  })),
  saveOwnerNotifyConfigMock: vi.fn(async () => ({
    enabled: true,
    notifyOnTaskDone: false,
    channels: {
      feishuBot: { enabled: true, targetOpenId: 'ou_test_owner' },
      desktop: { enabled: true },
      webhook: { enabled: true, platform: 'feishu_webhook' as const, url: 'https://open.feishu.cn/hook/abc' },
    },
    quietHours: { enabled: false, start: '23:30', end: '07:30' },
    pending: [],
    logs: [],
  })),
  sendTestOwnerNotificationMock: vi.fn(async () => ({
    ok: true,
    queued: true,
    deliveredDirectly: false,
    onlineDeviceCount: 1,
    notificationId: 'notif-test-1',
    reason: 'queued_for_online_device',
  })),
  listAgentGrantsMock: vi.fn(async () => []),
  refreshMock: vi.fn(async () => undefined),
  toastSuccessMock: vi.fn(),
  toastErrorMock: vi.fn(),
  workbenchState: {
    userId: 'u1',
    mask: (s: string) => s,
    refresh: async () => undefined,
    tasks: [] as { id: string; title: string; state: unknown }[],
    results: [] as { id: string; taskId: string; title: string; kind: string }[],
    taskMeta: {} as Record<string, { autoActivate?: { enabled: boolean; missedPolicy: 'run_within_30m' | 'skip'; deviceId: string } | null }>,
    kb: undefined as unknown as KbSettings,
  },
  bridgeDevicesState: {
    supported: true as boolean,
    devices: [] as (PublicBridgeDevice & { feishuReady?: boolean })[],
  },
}));

vi.mock('sonner', () => ({
  toast: {
    success: toastSuccessMock,
    error: toastErrorMock,
    info: vi.fn(),
  },
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => fn,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({ children, ...props }: { children: ReactNode }) => <a {...props}>{children}</a>,
  };
});

vi.mock('@/lib/bridge.functions', () => ({
  setTaskAutoActivateFn: setTaskAutoActivateMock,
  saveOwnerNotifyConfigFn: saveOwnerNotifyConfigMock,
  sendTestOwnerNotificationFn: sendTestOwnerNotificationMock,
  updatePrimaryEngineFn: vi.fn(async () => DEFAULT_PRIMARY_ENGINE),
  cancelBridgeJobFn: vi.fn(async () => ({ ok: true })),
  clearBridgeJobsFn: vi.fn(async () => ({ removed: 0 })),
  dispatchProbeFn: vi.fn(async () => ({})),
  registerBridgeDeviceFn: vi.fn(async () => ({})),
  revokeBridgeDeviceFn: vi.fn(async () => ({ ok: true })),
  updateBridgeDeviceFn: vi.fn(async () => ({})),
}));

vi.mock('@/lib/agent-access.functions', () => ({
  listAgentGrants: listAgentGrantsMock,
  revokeAgentGrant: vi.fn(async () => ({ ok: true })),
}));

vi.mock('@/hooks/use-bridge-state', () => ({
  useBridgeState: () => ({
    data: {
      supported: bridgeDevicesState.supported,
      devices: bridgeDevicesState.devices,
      jobs: [],
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
    },
    refetch: vi.fn(async () => undefined),
    isFetching: false,
  }),
}));

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({
    mode: 'local',
    user: { id: 'u1', email: 'owner@local' },
  }),
}));

vi.mock('@/lib/workbench-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench-store')>();
  return {
    ...actual,
    useWorkbench: () => ({
      ...workbenchState,
      refresh: refreshMock,
    }),
  };
});

import { TaskCardSheet } from '@/components/workbench/TaskCardSheet';
import { AgentConnectCard } from '@/components/workbench/AgentConnectCard';
import { TaskGantt } from '@/components/workbench/TaskGantt';

function makeTaskNode(overrides: Partial<TaskCardNode> = {}): TaskCardNode {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    title: '播后自动复盘整理',
    project: '直播运营',
    priority: 'high',
    horizon: 'short',
    stage: 'running',
    updatedAt: '2026-12-10T10:00:00Z',
    sop: '播后复盘 SOP',
    todo: '',
    doing: '整理会议纪要',
    done: 0,
    total: 2,
    sample: false,
    steps: [
      { id: 's1', title: '采集纪要并起草复盘', status: 'doing' },
      { id: 's2', title: '确认发群', status: 'todo' },
    ],
    startAt: null,
    dueDate: null,
    workflowStatus: 'todo',
    ...overrides,
  };
}

beforeEach(() => {
  setTaskAutoActivateMock.mockClear();
  saveOwnerNotifyConfigMock.mockClear();
  sendTestOwnerNotificationMock.mockClear();
  refreshMock.mockClear();
  toastSuccessMock.mockClear();
  toastErrorMock.mockClear();

  workbenchState.tasks = [];
  workbenchState.results = [];
  workbenchState.taskMeta = {};
  workbenchState.kb = kbShape.parse({
    autoActivation: DEFAULT_AUTO_ACTIVATION_SETTINGS,
    ownerNotify: DEFAULT_OWNER_NOTIFY_SETTINGS,
  });
  bridgeDevicesState.supported = true;
  bridgeDevicesState.devices = [
    {
      id: '22222222-2222-4222-8222-222222222222',
      name: '开发机-Mac',
      role: 'dev',
      platform: 'darwin',
      hostname: 'imac.local',
      tags: [],
      agents: [],
      tokenLast4: 'abcd',
      installTokenExpiresAt: '',
      maxConcurrency: 2,
      maxLoadAvg: 0,
      minFreeMemMb: 0,
      defaultCwd: '',
      sidecarMode: true,
      recentDirs: [],
      sessionVersion: 1,
      createdAt: '2026-12-10T00:00:00Z',
      lastSeenAt: new Date().toISOString(),
      revokedAt: '',
      online: true,
      connectionStatus: 'online',
      feishuReady: true,
    },
  ];
});

describe('TaskCardSheet scheduled auto-activation toggle', () => {
  it('disables task-auto-activate-toggle when startAt is missing or lacks HH:mm', () => {
    const taskWithoutStart = makeTaskNode({ startAt: null, dueDate: null });
    const allById = new Map([[taskWithoutStart.id, taskWithoutStart]]);

    const { rerender } = render(
      <TaskCardSheet
        task={taskWithoutStart}
        allNodes={[taskWithoutStart]}
        allById={allById}
        projects={['直播运营']}
        today="2026-12-10"
        locked={false}
        onClose={() => undefined}
        onSelectTask={() => undefined}
        onMove={() => undefined}
        onAddChild={async () => true}
        onDelete={() => undefined}
      />,
    );

    expect(screen.getByTestId('task-auto-activate-section')).toBeInTheDocument();
    expect(screen.getByText(/仅自动跑只读采集\/起草/)).toBeInTheDocument();
    expect(screen.getByText('先设好具体开始小时（如 21:15）后可开启。')).toBeInTheDocument();
    expect(screen.getByTestId('task-auto-activate-toggle')).toBeDisabled();

    // Date-only startAt (missing HH:mm) must also stay disabled
    const dateOnlyTask = makeTaskNode({ startAt: '2026-12-10', dueDate: '2026-12-10' });
    rerender(
      <TaskCardSheet
        task={dateOnlyTask}
        allNodes={[dateOnlyTask]}
        allById={new Map([[dateOnlyTask.id, dateOnlyTask]])}
        projects={['直播运营']}
        today="2026-12-10"
        locked={false}
        onClose={() => undefined}
        onSelectTask={() => undefined}
        onMove={() => undefined}
        onAddChild={async () => true}
        onDelete={() => undefined}
      />,
    );

    expect(screen.getByTestId('task-auto-activate-toggle')).toBeDisabled();
  });

  it('enables toggle when startAt has exact HH:mm and calls setTaskAutoActivateFn on toggle & missed policy switch', async () => {
    const task = makeTaskNode({ startAt: '2026-12-10T21:15', dueDate: '2026-12-10T22:15' });
    const allById = new Map([[task.id, task]]);

    render(
      <TaskCardSheet
        task={task}
        allNodes={[task]}
        allById={allById}
        projects={['直播运营']}
        today="2026-12-10"
        locked={false}
        onClose={() => undefined}
        onSelectTask={() => undefined}
        onMove={() => undefined}
        onAddChild={async () => true}
        onDelete={() => undefined}
      />,
    );

    const toggle = screen.getByTestId('task-auto-activate-toggle');
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(setTaskAutoActivateMock).toHaveBeenCalledWith({
        data: {
          taskId: task.id,
          enabled: true,
          missedPolicy: 'run_within_30m',
        },
      });
    });
    expect(refreshMock).toHaveBeenCalled();

    // Missed policy selector should appear once enabled
    const skipBtn = await screen.findByRole('button', { name: '过点即跳过' });
    fireEvent.click(skipBtn);

    await waitFor(() => {
      expect(setTaskAutoActivateMock).toHaveBeenLastCalledWith({
        data: {
          taskId: task.id,
          enabled: true,
          missedPolicy: 'skip',
        },
      });
    });
  });

  it('hides task-auto-activate-section cleanly when bridge.supported is false (cloud mode)', () => {
    bridgeDevicesState.supported = false;
    const task = makeTaskNode({ startAt: '2026-12-10T21:15', dueDate: '2026-12-10T22:15' });
    const allById = new Map([[task.id, task]]);

    render(
      <TaskCardSheet
        task={task}
        allNodes={[task]}
        allById={allById}
        projects={['直播运营']}
        today="2026-12-10"
        locked={false}
        onClose={() => undefined}
        onSelectTask={() => undefined}
        onMove={() => undefined}
        onAddChild={async () => true}
        onDelete={() => undefined}
      />,
    );

    expect(screen.getByTestId('task-card-sheet')).toBeInTheDocument();
    expect(screen.queryByTestId('task-auto-activate-section')).not.toBeInTheDocument();
  });
});

describe('AgentConnectCard owner-notify section', () => {
  it('renders owner-notify-section, toggles channels, saves config, sends test notification, and displays recent logs', async () => {
    workbenchState.tasks = [
      { id: '11111111-1111-4111-8111-111111111111', title: '晚间复盘任务', state: {} },
    ];
    workbenchState.kb = kbShape.parse({
      autoActivation: {
        runs: [
          {
            slotKey: '11111111-1111-4111-8111-111111111111:s1:2026-12-10T21:15',
            taskId: '11111111-1111-4111-8111-111111111111',
            stepId: 's1',
            scheduleAt: '2026-12-10T21:15',
            status: 'dispatched',
            jobId: 'job-1',
            reason: '',
            at: '2026-12-10T13:15:00Z',
          },
        ],
        lastScanAt: '2026-12-10T13:15:00Z',
      },
      ownerNotify: {
        ...DEFAULT_OWNER_NOTIFY_SETTINGS,
        logs: [
          {
            id: 'log-1',
            kind: 'needs_review',
            taskId: '11111111-1111-4111-8111-111111111111',
            stepId: 's1',
            title: '【待验收】晚间复盘任务 · 采集纪要',
            status: 'sent',
            channels: ['feishuBot', 'desktop'],
            error: '',
            at: '2026-12-10T13:20:00Z',
          },
        ],
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AgentConnectCard />
      </QueryClientProvider>,
    );

    const section = screen.getByTestId('owner-notify-section');
    expect(section).toBeInTheDocument();
    expect(screen.getByTestId('owner-notify-summary-pill')).toHaveTextContent('未开启');
    expect(screen.getByTestId('owner-notify-feishu-status')).toHaveTextContent('本机飞书已就绪');

    // Expand collapsible owner-notify panel
    fireEvent.click(screen.getByTestId('owner-notify-toggle-panel'));

    const enabledSwitch = screen.getByTestId('owner-notify-enabled');
    fireEvent.click(enabledSwitch);
    expect(screen.getByTestId('owner-notify-summary-pill')).toHaveTextContent('已开启 · 飞书+桌面');

    // Fill optional open_id, toggle webhook on, pick platform + URL
    fireEvent.change(screen.getByTestId('owner-notify-feishu-openid'), {
      target: { value: 'ou_test_owner' },
    });
    fireEvent.click(screen.getByTestId('owner-notify-channel-webhook'));
    fireEvent.change(screen.getByTestId('owner-notify-webhook-platform'), {
      target: { value: 'feishu_webhook' },
    });
    fireEvent.change(screen.getByTestId('owner-notify-webhook-url'), {
      target: { value: 'https://open.feishu.cn/hook/abc' },
    });

    // Save config
    fireEvent.click(screen.getByTestId('owner-notify-save-btn'));
    await waitFor(() => {
      expect(saveOwnerNotifyConfigMock).toHaveBeenCalledWith({
        data: {
          enabled: true,
          notifyOnTaskDone: false,
          channels: {
            feishuBot: { enabled: true, targetOpenId: 'ou_test_owner' },
            desktop: { enabled: true },
            webhook: {
              enabled: true,
              platform: 'feishu_webhook',
              url: 'https://open.feishu.cn/hook/abc',
            },
          },
          quietHours: { enabled: false, start: '23:30', end: '07:30' },
        },
      });
    });

    // Trigger test notification
    fireEvent.click(screen.getByTestId('owner-notify-test-btn'));
    await waitFor(() => {
      expect(sendTestOwnerNotificationMock).toHaveBeenCalledTimes(1);
    });
    expect(toastSuccessMock).toHaveBeenCalled();

    // Expand recent 5 activation runs & notification logs
    fireEvent.click(screen.getByTestId('owner-notify-history-toggle'));
    expect(screen.getByTestId('owner-notify-history')).toBeInTheDocument();
    expect(screen.getByText('晚间复盘任务')).toBeInTheDocument();
    expect(screen.getByText('【待验收】晚间复盘任务 · 采集纪要')).toBeInTheDocument();
  });

  it('hides owner-notify-section cleanly when bridge.supported is false (cloud mode)', () => {
    bridgeDevicesState.supported = false;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <AgentConnectCard />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('agent-connect')).toBeInTheDocument();
    expect(screen.queryByTestId('owner-notify-section')).not.toBeInTheDocument();
  });
});

describe('TaskGantt auto-activation indicator', () => {
  it('shows ⏰ icon on bars with auto-activation enabled', () => {
    const task = makeTaskNode({
      startAt: '2026-12-10T10:00',
      dueDate: '2026-12-10T12:00',
    });
    const allById = new Map([[task.id, task]]);

    render(
      <TaskGantt
        groups={[{ key: '直播运营', path: ['直播运营'], tasks: [task] }]}
        allById={allById}
        today="2026-12-10"
        nowIso="2026-12-10T09:00"
        sortKey="smart"
        sortDesc={false}
        autoActivateTaskIds={new Set([task.id])}
        renderDateControl={() => null}
      />,
    );

    expect(screen.getByTestId('gantt-auto-activate-icon')).toHaveTextContent('⏰');
  });
});
