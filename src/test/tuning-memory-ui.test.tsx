import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MemoryItem } from '@/lib/workbench-store';

const mockMemories: MemoryItem[] = [
  {
    id: 'mem-adopted-sop',
    owner_id: 'u1',
    target: 'sop',
    target_ref: 'pb-1',
    task_id: 'task-1',
    remark_id: null,
    used_in: [],
    said: '写进SOP的步骤习惯',
    playbook_id: 'pb-1',
    playbook_title: '朋友圈日更',
    step_id: 's1',
    step_title: '拟题',
    category: '表达语气',
    rule: '先给客户痛点再讲产品',
    rationale: '已沉淀进 SOP',
    status: 'adopted',
    enabled: true,
    source: 'owner',
    evidence_count: 1,
    evidence: [],
    window_days: 7,
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T01:00:00Z',
    confirmed_at: '2026-12-09T01:00:00Z',
  },
  {
    id: 'mem-pending-kb',
    owner_id: 'u1',
    target: 'knowledge',
    target_ref: '',
    task_id: 'task-1',
    remark_id: null,
    used_in: [],
    said: '这是产品交付口径',
    playbook_id: 'pb-1',
    playbook_title: '朋友圈日更',
    step_id: '',
    step_title: '',
    category: '业务事实',
    rule: '交付周期为 5 天',
    rationale: '待存知识库',
    status: 'pending',
    enabled: true,
    source: 'ai',
    evidence_count: 1,
    evidence: [],
    window_days: 7,
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T01:00:00Z',
    confirmed_at: null,
  },
];

vi.mock('@/lib/workbench-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench-store')>();
  return {
    ...actual,
    useWorkbench: () => ({
      userId: 'u1',
      playbooks: [{ id: 'pb-1', title: '朋友圈日更', purpose: '', status: 'trial', current_version: 1 }],
      versions: [],
      memories: mockMemories,
      tasks: [],
      kb: { bridge: { devices: [], jobs: [], primaryEngine: { mode: 'builtin', deviceId: '', agentId: 'deepseek', model: 'deepseek-chat', strictNoFallback: false, updatedAt: '' } } },
      kbPaths: ['客户资料', '产品研发'],
      mask: (s: string) => s,
      refresh: async () => {},
      askLogin: () => {},
      setReturnTo: () => {},
      settleMemory: async () => true,
      adoptMemoryToSop: async () => ({ changed: true, playbookTitle: '朋友圈日更', version: 2 }),
      saveMemory: async () => true,
    }),
  };
});

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: () => async () => [],
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children: ReactNode }) => <a {...rest}>{children}</a>,
}));

import { MemoryVault } from '@/components/workbench/MemoryVault';
import { TuningCard } from '@/components/workbench/TuningCard';

describe('MemoryVault & TuningCard H0 UI regressions', () => {
  it('MemoryVault counts target=sop adopted memories in 已写 SOP', () => {
    render(<MemoryVault />);
    const dt = screen.getByText('已写 SOP');
    const dd = dt.parentElement?.querySelector('dd');
    expect(dd?.textContent).toBe('1');
  });

  it('TuningCard defaults empty knowledge target_ref folder select to 业务口径 matching server applyTuning', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TuningCard taskId="task-1" />
      </QueryClientProvider>,
    );
    const select = screen.getByTestId('tuning-kb-folder-select') as HTMLSelectElement;
    expect(select.value).toBe('业务口径');
  });
});
