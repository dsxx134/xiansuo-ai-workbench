import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReplaySnapshotBundle } from '@/lib/replay-trace';
import { initialTask, type TaskState } from '@/lib/workbench-engine';

const navigateMock = vi.fn();
const serverFnMock = vi.fn(async () => null);
const toastInfoMock = vi.fn();
const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock('sonner', () => ({
  toast: {
    info: (...args: unknown[]) => toastInfoMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: () => serverFnMock,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    createFileRoute: () => (opts: Record<string, unknown>) => ({
      options: opts,
      useSearch: () => ({}),
      useParams: () => ({}),
    }),
    useNavigate: () => navigateMock,
    useLocation: () => ({ pathname: '/replay/TR-V-test-s1', searchStr: '' }),
    useParams: () => ({}),
    Link: ({
      children,
      to,
      params: _params,
      search: _search,
      activeOptions: _activeOptions,
      activeProps: _activeProps,
      ...rest
    }: {
      children: ReactNode;
      to?: string;
      params?: unknown;
      search?: unknown;
      activeOptions?: unknown;
      activeProps?: unknown;
      [k: string]: unknown;
    }) => (
      <a href={typeof to === 'string' ? to : '#'} {...rest}>
        {children}
      </a>
    ),
  };
});

vi.mock('@/components/workbench/ChatPanel', () => ({
  ChatBubbleTrigger: () => null,
  ChatSide: () => null,
  useChatOpen: () => [false, () => undefined] as const,
  useWide: () => false,
}));

vi.mock('@/components/workbench/TaskChatPanel', () => ({
  AiProgressCard: () => null,
  ScrollToBottomButton: () => null,
  TaskChatPanel: () => null,
}));

vi.mock('@/components/workbench/TaskListChat', () => ({
  TaskListChat: () => null,
}));

vi.mock('@/components/workbench/SopChat', () => ({
  SopChat: () => null,
}));

vi.mock('@/components/workbench/KnowledgeChat', () => ({
  KnowledgeChat: () => null,
}));

vi.mock('@/components/workbench/PageTools', () => ({
  ResultTools: () => null,
  TaskListTools: () => null,
  MaterialTools: () => null,
}));

vi.mock('@/components/workbench/WorkbenchAuditCard', () => ({
  AuditRepairLoopStrip: () => null,
  WorkbenchAuditBanner: () => null,
}));

vi.mock('@/components/workbench/TodayDueBanner', () => ({
  TodayDueBanner: () => null,
}));

vi.mock('@/components/workbench/TaskCardSheet', () => ({
  TaskCardSheet: () => null,
  TaskTitleHover: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/workbench/ReviewPanel', () => ({
  ReviewPanel: () => null,
}));

vi.mock('@/components/workbench/RemoteStepCard', () => ({
  RemoteStepCard: () => null,
}));

vi.mock('@/hooks/use-bridge-state', () => ({
  useBridgeState: () => ({ data: { devices: [], jobs: [] } }),
}));

import {
  REPLAY_READONLY_TOAST,
  ReplayWorkbenchProvider,
  maskClientNames,
} from '@/components/workbench/ReplayWorkbenchProvider';
import { ReplayStage } from '@/components/workbench/ReplayStage';
import { useWorkbench } from '@/lib/workbench-store';

const TASK_ID = '11111111-1111-4111-8111-111111111101';
const PLAYBOOK_ID = '22222222-2222-4222-8222-222222222201';
const CLIENT_MAT_ID = '33333333-3333-4333-8333-333333333301';
const KB_MAT_ID = '33333333-3333-4333-8333-333333333302';

function makeRunningTaskState(): TaskState {
  const base = initialTask('给王建国准备季度合作方案', {});
  return {
    ...base,
    status: 'running',
    playbookId: PLAYBOOK_ID,
    playbookTitle: '客户季度复盘方案 SOP',
    playbookVersion: 2,
    understanding: {
      ...base.understanding,
      ready: true,
      goal: '为王建国输出季度复盘与下阶段方案',
    },
    steps: [
      {
        id: 'step-1',
        title: '梳理客户现状',
        detail: '整理王建国近 30 天转化数据',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '',
        outputPath: '',
        status: 'doing',
      },
      {
        id: 'step-2',
        title: '起草合作提案',
        detail: '输出一页纸建议',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '',
        outputPath: '',
        status: 'todo',
      },
    ],
    outputs: [
      {
        stepId: 'step-1',
        title: '王建国现状诊断摘要',
        summary: '王建国近 30 天私域转化诊断结论',
        content: '王建国当前私域线索转化率 18%，核心瓶颈在回访节奏。',
        edited: false,
        items: [
          {
            id: 'item-1',
            title: '王建国现状诊断',
            body: '王建国目前每周触达 2 次，建议调整为 3 天一次跟进。',
            edited: false,
            original: '',
            ok: false,
            refs: [],
          },
        ],
        questions: [],
      },
    ],
    decisions: [],
  };
}

function makeBaseWorkspace(): ReplaySnapshotBundle['workspace'] {
  const taskState = makeRunningTaskState();
  return {
    activeTaskId: TASK_ID,
    tasks: [
      {
        id: TASK_ID,
        owner_id: 'owner-1',
        title: '给王建国准备季度合作方案',
        project: '大客户交付',
        priority: 'high',
        horizon: 'short',
        revision: 3,
        state: taskState,
        created_at: '2026-12-09T08:00:00Z',
        updated_at: '2026-12-10T10:30:00Z',
      },
    ],
    results: [],
    playbooks: [
      {
        id: PLAYBOOK_ID,
        owner_id: 'owner-1',
        title: '客户季度复盘方案 SOP',
        purpose: '用于老客户季度续费与增购复盘',
        status: 'fixed',
        current_version: 2,
        revision: 2,
        created_at: '2026-12-01T08:00:00Z',
      },
    ],
    versions: [
      {
        id: 'ver-2',
        owner_id: 'owner-1',
        playbook_id: PLAYBOOK_ID,
        version: 2,
        steps: [
          {
            id: 's1',
            title: '核对历史交付数据',
            detail: '提取近 90 天复盘指标',
            kind: 'work',
            requiresConfirmation: true,
            pauseOnQuestion: false,
            needs: [],
            output: '文档',
            ask: '',
            outputName: '',
            outputPath: '',
          },
        ],
        change_note: '补齐历史指标核对步骤',
        created_at: '2026-12-08T09:00:00Z',
      },
    ],
    materials: [
      {
        id: CLIENT_MAT_ID,
        owner_id: 'owner-1',
        kind: 'client',
        category: '',
        title: '王建国（社区团购）',
        content: '华东区社区团购负责人，关注复购率提升。',
        alias: '客户A',
        real_name: '王建国',
        source: 'manual',
        path: '',
        proposed_category: null,
        task_id: null,
        created_at: '2026-12-05T08:00:00Z',
        updated_at: '2026-12-05T08:00:00Z',
        deleted_at: null,
      },
      {
        id: KB_MAT_ID,
        owner_id: 'owner-1',
        kind: 'knowledge',
        category: '案例/客户交付与口碑',
        title: '2026 季度复盘话术模板',
        content: '先讲结果，再讲下一步动作。',
        alias: '',
        real_name: '',
        source: 'manual',
        path: '案例/客户交付与口碑/复盘话术.md',
        proposed_category: null,
        task_id: null,
        created_at: '2026-12-06T08:00:00Z',
        updated_at: '2026-12-06T08:00:00Z',
        deleted_at: null,
      },
    ],
    memories: [
      {
        id: 'mem-1',
        owner_id: 'owner-1',
        playbook_id: PLAYBOOK_ID,
        playbook_title: '客户季度复盘方案 SOP',
        step_id: '',
        step_title: '',
        category: 'writing',
        rule: '给客户发方案时先写 3 条核心结论',
        rationale: '老板强调减少铺垫',
        enabled: true,
        status: 'confirmed',
        source: 'manual',
        target: 'preference',
        target_ref: '',
        task_id: null,
        said: '',
        remark_id: null,
        evidence: [],
        evidence_count: 1,
        used_in: [],
        window_days: 30,
        confirmed_at: '2026-12-07T08:00:00Z',
        created_at: '2026-12-07T08:00:00Z',
        updated_at: '2026-12-07T08:00:00Z',
      },
    ],
    taskMeta: {},
    kbFolders: ['案例/客户交付与口碑'],
  };
}

function makeBundle(board: ReplaySnapshotBundle['board'], overrides?: Partial<ReplaySnapshotBundle>): ReplaySnapshotBundle {
  const workspace = makeBaseWorkspace();
  if (board === 'playbooks') {
    workspace.highlightPlaybookId = PLAYBOOK_ID;
  }
  const codeByBoard: Record<ReplaySnapshotBundle['board'], string> = {
    task: 'TR-T-11111111-r3',
    tasks: 'TR-L-aaaaaaaa',
    playbooks: 'TR-S-22222222-v2',
    materials: 'TR-K-2',
  };
  return {
    code: codeByBoard[board],
    board,
    title:
      board === 'task'
        ? '给王建国准备季度合作方案'
        : board === 'tasks'
          ? '任务清单历史快照'
          : board === 'playbooks'
            ? '客户季度复盘方案 SOP v2'
            : '知识库历史快照',
    summary: '测试历史快照摘要',
    capturedAt: '2026-12-10T10:30:00Z',
    exact: board !== 'materials',
    targetId: TASK_ID,
    timeline: [
      {
        code: 'TR-T-11111111-r1',
        label: 'r1 · 初始态',
        action: 'init',
        at: '2026-12-10T09:00:00Z',
        active: false,
        exact: true,
      },
      {
        code: codeByBoard[board],
        label: '当前节点',
        action: 'current',
        at: '2026-12-10T10:30:00Z',
        active: true,
        exact: true,
      },
    ],
    workspace,
    ...overrides,
  };
}

function renderWithQuery(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  navigateMock.mockReset();
  serverFnMock.mockReset();
  toastInfoMock.mockReset();
  toastSuccessMock.mockReset();
  toastErrorMock.mockReset();
});

describe('ReplayWorkbenchProvider & maskClientNames', () => {
  it('masks client real_name and title longest-first and blocks all mutating callbacks safely', async () => {
    const mats = makeBaseWorkspace().materials;
    expect(maskClientNames('给王建国（社区团购）和王建国发消息', mats)).toBe('给客户A和客户A发消息');

    const bundle = makeBundle('task');
    let capturedWb: ReturnType<typeof useWorkbench> | null = null;
    function Probe() {
      capturedWb = useWorkbench();
      return <span data-testid="probe-title">{capturedWb.mask('王建国需求')}</span>;
    }

    const { rerender } = renderWithQuery(
      <ReplayWorkbenchProvider bundle={bundle} masked={false}>
        <Probe />
      </ReplayWorkbenchProvider>,
    );

    expect(screen.getByTestId('probe-title')).toHaveTextContent('王建国需求');

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ReplayWorkbenchProvider bundle={bundle} masked={true}>
          <Probe />
        </ReplayWorkbenchProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('probe-title')).toHaveTextContent('客户A需求');
    expect(capturedWb!.userId).toBe('replay-readonly');
    expect(await capturedWb!.act({ type: 'pause' })).toBe(false);
    expect(await capturedWb!.submit('新建任务')).toBeNull();
    expect(await capturedWb!.removeTasks([TASK_ID], false)).toBe(false);
    expect(await capturedWb!.changeLayout([{ id: TASK_ID, project: '其他' }])).toBe(false);
    expect(await capturedWb!.ask('tasks', '整理')).toBeNull();
    expect(toastInfoMock).toHaveBeenCalledWith(REPLAY_READONLY_TOAST);
    expect(serverFnMock).not.toHaveBeenCalled();
  });
});

describe('ReplayStage across all 4 boards', () => {
  it('renders task board, toggles live client masking, switches to 390px mobile frame, toggles clean mode, and blocks mutating pause button', async () => {
    const onNav = vi.fn();
    renderWithQuery(<ReplayStage bundle={makeBundle('task')} onNavigateCode={onNav} />);

    // 真实任务内容与控制条索引码渲染
    expect(screen.getByTestId('replay-control-bar')).toBeInTheDocument();
    expect(screen.getByTestId('replay-code-badge')).toHaveTextContent('TR-T-11111111-r3');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('给王建国准备季度合作方案');

    // 实时客户脱敏切换
    fireEvent.click(screen.getByTestId('replay-mask-toggle'));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('给客户A准备季度合作方案');
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent('王建国');

    // 视口切换至手机 390px 画框
    const viewportSelect = screen.getByTestId('replay-viewport-select') as HTMLSelectElement;
    fireEvent.change(viewportSelect, { target: { value: 'mobile' } });
    const frame = screen.getByTestId('replay-viewport-frame');
    expect(frame).toHaveAttribute('data-viewport', 'mobile');
    expect(frame.className).toContain('w-[390px]');

    // 点击真实页面里的写操作按钮（暂停）不报错且触发只读保护，不发起服务端写入
    const pauseBtn = screen.getByRole('button', { name: /暂停/ });
    fireEvent.click(pauseBtn);
    await waitFor(() => {
      expect(toastInfoMock).toHaveBeenCalledWith(REPLAY_READONLY_TOAST);
    });
    expect(serverFnMock).not.toHaveBeenCalled();

    // 点击时间轴节点跳转对应索引码
    fireEvent.click(screen.getByRole('button', { name: /r1 · 初始态/ }));
    expect(onNav).toHaveBeenCalledWith('TR-T-11111111-r1', expect.objectContaining({ mask: true, viewport: 'mobile' }));

    // 进入纯净录屏模式隐藏控制条，按 Esc 恢复
    fireEvent.click(screen.getByTestId('replay-clean-mode'));
    expect(screen.queryByTestId('replay-control-bar')).not.toBeInTheDocument();
    expect(screen.getByTestId('replay-exit-clean')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('replay-control-bar')).toBeInTheDocument();
  });

  it('renders tasks board snapshot with view mode switching and read-only view pref protection', async () => {
    renderWithQuery(<ReplayStage bundle={makeBundle('tasks')} />);

    expect(screen.getByTestId('replay-code-badge')).toHaveTextContent('TR-L-aaaaaaaa');
    expect(screen.getByText('给王建国准备季度合作方案')).toBeInTheDocument();
    expect(screen.getByTestId('replay-tasks-mode-switch')).toBeInTheDocument();

    // 开启脱敏后任务清单里的客户真实姓名同步替换
    fireEvent.click(screen.getByTestId('replay-mask-toggle'));
    expect(screen.getByText('给客户A准备季度合作方案')).toBeInTheDocument();

    // 触发任务清单里的“隐藏已完成”并尝试点击“保存清单规则” -> 触发只读提示且不报错
    fireEvent.click(screen.getByRole('button', { name: '隐藏已完成' }));
    const saveViewBtn = screen.getByTestId('tasks-save-view');
    fireEvent.click(saveViewBtn);
    await waitFor(() => {
      expect(toastInfoMock).toHaveBeenCalledWith(REPLAY_READONLY_TOAST);
    });
  });

  it('renders playbooks board snapshot opening highlighted SOP version and blocks save mutation', async () => {
    renderWithQuery(<ReplayStage bundle={makeBundle('playbooks')} />);

    expect(screen.getByTestId('replay-code-badge')).toHaveTextContent('TR-S-22222222-v2');
    // 打开了 highlightPlaybookId 对应的 SOP 编辑器，展示第 2 版步骤
    await waitFor(() => {
      expect(screen.getByTestId('sop-editor-panel')).toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: '客户季度复盘方案 SOP' })).toBeInTheDocument();
    expect(screen.getAllByText('核对历史交付数据').length).toBeGreaterThan(0);

    // 尝试打开保存弹窗并确认保存 -> 触发只读保护，绝不调用服务端写入
    fireEvent.click(screen.getByRole('button', { name: '存为新的一版' }));
    const confirmSaveBtn = await screen.findByRole('button', { name: /确认存为新的一版|保存这一版|存为新的一版/ });
    fireEvent.click(confirmSaveBtn);
    await waitFor(() => {
      expect(toastInfoMock).toHaveBeenCalledWith(REPLAY_READONLY_TOAST);
    });
    expect(serverFnMock).not.toHaveBeenCalled();
  });

  it('renders materials board snapshot with restored knowledge files and live client masking', async () => {
    renderWithQuery(<ReplayStage bundle={makeBundle('materials')} />);

    expect(screen.getByTestId('replay-code-badge')).toHaveTextContent('TR-K-2');
    expect(screen.getByRole('heading', { name: '知识库' })).toBeInTheDocument();
    // 客户档案与知识库文件真实渲染
    expect(screen.getByText('2026 季度复盘话术模板')).toBeInTheDocument();
    expect(screen.getByText('王建国（社区团购）')).toBeInTheDocument();

    // 开启脱敏后客户资料标题切换为演示代称
    fireEvent.click(screen.getByTestId('replay-mask-toggle'));
    expect(screen.getByText('客户A')).toBeInTheDocument();

    // 切换到「记忆与偏好」留在当前回放页，不跳离 /replay/$code
    fireEvent.click(screen.getByRole('tab', { name: /记忆与偏好/ }));
    expect(screen.getByText('给客户发方案时先写 3 条核心结论')).toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('supports quick-jump trace code navigation and Playwright screenshot export popover', async () => {
    const writeTextMock = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    const onNav = vi.fn();
    renderWithQuery(<ReplayStage bundle={makeBundle('task')} onNavigateCode={onNav} />);

    // 快速索引码输入并回车跳转
    const jumpInput = screen.getByTestId('replay-bar-jump-input');
    fireEvent.change(jumpInput, { target: { value: 'tr-v-11111111-s1' } });
    fireEvent.submit(jumpInput.closest('form')!);
    expect(onNav).toHaveBeenCalledWith('TR-V-11111111-s1', expect.any(Object));

    // 打开案例出图/录屏弹出层并复制 Playwright 高清截图命令
    fireEvent.click(screen.getByTestId('replay-export-btn'));
    const pngBtn = await screen.findByTestId('replay-export-playwright-png');
    fireEvent.click(pngBtn);
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(
        expect.stringContaining('npx playwright screenshot'),
      );
    });
    expect(writeTextMock.mock.calls[0]?.[0]).toContain('/replay/TR-T-11111111-r3?clean=1&mask=1');
  });
});
