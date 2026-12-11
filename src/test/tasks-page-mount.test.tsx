import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initialTask } from '@/lib/workbench-engine';

const saveViewPrefMock = vi.fn(async () => true);

const savedTasksPref = {
  byView: {
    list: {
      by: ['project' as const],
      desc: [],
      sortKey: 'smart' as const,
      sortDesc: false,
      filter: {},
    },
  },
};

const sampleTask = {
  id: '99999999-9999-4999-8999-999999999901',
  owner_id: 'u1',
  title: '回归测试任务一',
  state: initialTask('回归测试任务一', {}),
  revision: 1,
  project: '研发',
  priority: 'high',
  horizon: 'short',
  created_at: '2026-12-09T00:00:00Z',
  updated_at: '2026-12-09T10:00:00Z',
};

vi.mock('@/lib/workbench-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench-store')>();
  return {
    ...actual,
    useSessionStore: () => ({
      userId: 'u1',
      mask: (s: string) => s,
      refresh: async () => undefined,
    }),
    useTasksStore: () => ({
      tasks: [sampleTask],
      results: [],
      taskMeta: {},
      busy: false,
      hasMore: false,
      submit: async () => true,
      removeTasks: async () => true,
      changeLayout: async () => true,
      loadMore: async () => undefined,
    }),
    useKnowledgeStore: () => ({
      materials: [],
    }),
    useUiPanelStore: () => ({
      assistant: { busy: false },
      ask: () => undefined,
      layoutProposal: null,
      setLayoutProposal: () => undefined,
      taskPlan: null,
      setTaskPlan: () => undefined,
      viewPrefs: { tasks: savedTasksPref },
      saveViewPref: saveViewPrefMock,
    }),
  };
});

vi.mock('@/components/workbench/ChatPanel', () => ({
  ChatBubbleTrigger: () => null,
  ChatSide: () => null,
  useChatOpen: () => [false, () => undefined] as const,
}));

vi.mock('@/components/workbench/WorkbenchAuditCard', () => ({
  WorkbenchAuditBanner: () => null,
}));

vi.mock('@/components/workbench/TodayDueBanner', () => ({
  TodayDueBanner: () => null,
}));

vi.mock('@/components/workbench/TaskListChat', () => ({
  TaskListChat: () => null,
}));

vi.mock('@/components/workbench/PageTools', () => ({
  ResultTools: () => null,
  TaskListTools: () => null,
}));

vi.mock('@/components/workbench/TaskCardSheet', () => ({
  TaskCardSheet: () => null,
  TaskTitleHover: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: () => async () => [],
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    createFileRoute: () => (opts: Record<string, unknown>) => ({
      options: opts,
      useSearch: () => ({}),
    }),
    Link: ({ children, ...props }: { children: ReactNode }) => <a {...props}>{children}</a>,
  };
});

import { Route } from '@/routes/tasks/index';

beforeEach(() => {
  saveViewPrefMock.mockClear();
});

describe('TasksPage (/tasks) mount & zero-lag filter/saveView regression', () => {
  it('mounts without TDZ ReferenceError and updates SaveViewButton + saved filter on the exact filter change render', async () => {
    const TasksPage = Route.options.component!;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <TasksPage />
      </QueryClientProvider>,
    );

    expect(screen.getByText('回归测试任务一')).toBeInTheDocument();

    const saveBtn = screen.getByTestId('tasks-save-view') as HTMLButtonElement;
    expect(saveBtn).toBeDisabled();
    expect(saveBtn.textContent).toContain('清单规则已保存');

    // Toggle "隐藏已完成": must immediately mark prefDirty=true and enable SaveViewButton on this exact render
    const hideDoneBtn = screen.getByRole('button', { name: '隐藏已完成' });
    fireEvent.click(hideDoneBtn);

    expect(hideDoneBtn).toHaveAttribute('aria-pressed', 'true');
    expect(saveBtn).not.toBeDisabled();
    expect(saveBtn.textContent).toContain('保存清单规则');

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(saveViewPrefMock).toHaveBeenCalledTimes(1);
    });
    expect(saveViewPrefMock).toHaveBeenCalledWith('tasks', {
      byView: {
        list: expect.objectContaining({
          filter: { hideDone: true },
        }),
      },
    });
  });
});
