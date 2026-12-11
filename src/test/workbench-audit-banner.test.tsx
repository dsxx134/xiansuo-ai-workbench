import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectAuditRepair, type WorkbenchAuditReport } from '@/lib/workbench-audit';
import { cleanupStaleTasksFn, convertAuditSopToSkillFn } from '@/lib/tuning.functions';
import {
  cleanOrphanTaskMetaFn,
  createAuditRepairTaskFn,
  getWorkbenchAuditFn,
  retargetMisroutedTuningsFn,
} from '@/lib/workbench-audit.functions';

const baseAuditData = {
  counts: { sop: 2, skill: 1, knowledge: 1, tasks: 3 },
  sop: {
    singleStepSops: [{ id: 'pb-single-1', title: '单步改写文案', stepTitle: '改写', reason: '单步可转 Skill' }],
    specificNamedSops: [],
    duplicateSops: [],
    misroutedTunings: [{ id: 'mem-mis-1', rule: '别用感叹号', playbookTitle: '朋友圈日更', reason: '属于记忆偏好' }],
  },
  skill: {
    duplicateNames: [],
    brokenRefs: [],
    unusedSkills: [{ id: 'sk-unused', name: '旧模板写法' }],
  },
  knowledge: {
    versionChains: [],
    folderAnomalies: { parallelFolders: [], rootStrays: [{ id: 'm-stray', title: '根目录散落资料' }] },
    testSampleCount: 0,
    testSamples: [],
  },
  tasks: {
    orphanTaskMetaIds: ['t-orphan-1'],
    danglingParentTaskIds: [],
    staleWorkingTasks: [{ id: 't-stale-work', title: '卡死任务', working: 's1', workingSince: '2026-12-09T10:00:00Z' }],
    staleDraftTasks: [{ id: 't-stale-draft', title: '滞留草稿任务', updatedAt: '2026-11-20T00:00:00Z', ageDays: 19 }],
  },
};

const mockAuditReport: WorkbenchAuditReport = {
  checkedAt: '2026-12-09T18:00:00Z',
  healthScore: projectAuditRepair(baseAuditData).currentScore,
  totalIssues: 7,
  repairProjection: projectAuditRepair(baseAuditData),
  ...baseAuditData,
};

const convertSopSpy = vi.fn(async () => ({ skillId: 'sk-new', skillName: '单步改写文案' }));
const cleanupTasksSpy = vi.fn(async () => ({ updated: 2, releasedIds: ['t-stale-work'] }));
const retargetSpy = vi.fn(async () => ({ updated: 1 }));
const cleanMetaSpy = vi.fn(async () => ({ cleaned: 1 }));
const createRepairSpy = vi.fn(async () => ({
  taskId: '55555555-5555-4555-8555-555555555555',
  title: '工作台健康修复（预计 75→100 分）',
  currentScore: 75,
  projectedScore: 100,
  scoreGain: 25,
  totalIssues: 7,
  sopId: '44444444-4444-4444-8444-444444444444',
  sopTitle: '工作台健康治理与提分',
}));
const navigateSpy = vi.fn(async () => {});
const refreshSpy = vi.fn(async () => {});

vi.mock('@/lib/workbench-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench-store')>();
  return {
    ...actual,
    useWorkbench: () => ({
      userId: 'u1',
      refresh: refreshSpy,
      playbooks: [],
      versions: [],
      kb: { systemDefaultSops: {} },
    }),
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children: ReactNode }) => <a {...rest}>{children}</a>,
  useNavigate: () => navigateSpy,
}));

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === getWorkbenchAuditFn) return async () => mockAuditReport;
      if (fn === convertAuditSopToSkillFn) return convertSopSpy;
      if (fn === cleanupStaleTasksFn) return cleanupTasksSpy;
      if (fn === retargetMisroutedTuningsFn) return retargetSpy;
      if (fn === cleanOrphanTaskMetaFn) return cleanMetaSpy;
      if (fn === createAuditRepairTaskFn) return createRepairSpy;
      return async () => ({});
    },
  };
});

import { AuditRepairLoopStrip, WorkbenchAuditBanner, WorkbenchAuditCard } from '@/components/workbench/WorkbenchAuditCard';

function renderBanner(board: 'sop' | 'skill' | 'knowledge' | 'tasks') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <WorkbenchAuditBanner board={board} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  convertSopSpy.mockClear();
  cleanupTasksSpy.mockClear();
  retargetSpy.mockClear();
  cleanMetaSpy.mockClear();
  createRepairSpy.mockClear();
  navigateSpy.mockClear();
  refreshSpy.mockClear();
});

describe('WorkbenchAuditBanner across all 4 boards', () => {
  it('renders sop banner with 1-click convert-to-Skill & retarget actions', async () => {
    renderBanner('sop');
    const banner = await screen.findByTestId('audit-banner-sop');
    expect(banner.textContent).toContain('发现 2 处 SOP 边界提醒');

    fireEvent.click(screen.getByTestId('audit-banner-convert-sop-skill'));
    await waitFor(() => {
      expect(convertSopSpy).toHaveBeenCalledWith({
        data: { playbookId: 'pb-single-1', removeSop: false, overwrite: false },
      });
    });

    fireEvent.click(screen.getByTestId('audit-banner-retarget'));
    await waitFor(() => {
      expect(retargetSpy).toHaveBeenCalledWith({ data: { ids: ['mem-mis-1'] } });
    });
  });

  it('renders skill and knowledge banners when issues exist', async () => {
    renderBanner('skill');
    const skillBanner = await screen.findByTestId('audit-banner-skill');
    expect(skillBanner.textContent).toContain('发现 1 处 Skill 整理提醒');

    renderBanner('knowledge');
    const kbBanner = await screen.findByTestId('audit-banner-knowledge');
    expect(kbBanner.textContent).toContain('发现 1 处知识库整理提醒');
  });

  it('renders tasks banner with release-lock, archive-stale-tasks, and clean-meta actions', async () => {
    renderBanner('tasks');
    const banner = await screen.findByTestId('audit-banner-tasks');
    expect(banner.textContent).toContain('发现 3 处任务健康提醒');

    fireEvent.click(screen.getByTestId('audit-banner-archive-stale-tasks'));
    await waitFor(() => {
      expect(cleanupTasksSpy).toHaveBeenCalledWith({
        data: { ids: ['t-stale-work', 't-stale-draft'], mode: 'archive' },
      });
    });

    fireEvent.click(screen.getByTestId('audit-banner-release-locks'));
    await waitFor(() => {
      expect(cleanupTasksSpy).toHaveBeenCalledWith({
        data: { ids: ['t-stale-work'], mode: 'release_lock' },
      });
    });

    fireEvent.click(screen.getByTestId('audit-banner-clean-meta'));
    await waitFor(() => {
      expect(cleanMetaSpy).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('audit-banner-repair-tasks'));
    await waitFor(() => {
      expect(createRepairSpy).toHaveBeenCalledWith({ data: { board: 'tasks' } });
      expect(navigateSpy).toHaveBeenCalledWith({
        to: '/tasks/$id',
        params: { id: '55555555-5555-4555-8555-555555555555' },
      });
    });
  });

  it('WorkbenchAuditCard 展示提分预测、4 步 SOP 链路并支持一键按 SOP 修复直达任务页', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <WorkbenchAuditCard />
      </QueryClientProvider>,
    );

    const loop = await screen.findByTestId('audit-repair-loop');
    expect(loop.textContent).toContain(`${mockAuditReport.healthScore} → 100 分`);
    expect(loop.textContent).toContain('拆解扣分项与提分优先级');
    expect(loop.textContent).toContain('复测健康度并验收提分闭环');

    fireEvent.click(screen.getByTestId('audit-one-click-repair'));
    await waitFor(() => {
      expect(createRepairSpy).toHaveBeenCalledWith({ data: {} });
      expect(navigateSpy).toHaveBeenCalledWith({
        to: '/tasks/$id',
        params: { id: '55555555-5555-4555-8555-555555555555' },
      });
    });
  });

  it('AuditRepairLoopStrip 在修复任务顶部提供统一执行处置与复测健康分闭环', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AuditRepairLoopStrip />
      </QueryClientProvider>,
    );

    const strip = await screen.findByTestId('audit-repair-loop-strip');
    expect(strip.textContent).toContain(`实时健康度 ${mockAuditReport.healthScore} / 100`);

    fireEvent.click(screen.getByTestId('audit-loop-actions-toggle'));
    const panel = await screen.findByTestId('audit-loop-actions-panel');
    expect(panel.textContent).toContain('改归记忆偏好（1）');
    expect(panel.textContent).toContain('清理残留元数据');
  });
});
