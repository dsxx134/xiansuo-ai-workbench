import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REFERENCE_PATH_NOTICE, SKILL_GOAL_LOOP_TEMPLATE } from '@/lib/goal-loop-contract';
import {
  addSkillDirFn,
  deleteSkillFn,
  getSavedSkillFn,
  getSavedSkillsFn,
  importLocalSkillFn,
  listLocalSkillsFn,
  saveSkillFn,
} from '@/lib/skills.functions';
import {
  buildAuditRepairTaskInput,
  buildWorkbenchAudit,
  type WorkbenchAuditReport,
} from '@/lib/workbench-audit';
import { getWorkbenchAuditFn } from '@/lib/workbench-audit.functions';
import { runWorkbenchAudit } from '@/lib/workbench-audit.server';
import type { WorkflowStep } from '@/lib/workbench-engine';

const makeStep = (overrides: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: 's1',
  title: '起草成稿',
  detail: '根据资料产出首版内容',
  kind: 'work',
  requiresConfirmation: false,
  pauseOnQuestion: false,
  needs: [],
  ask: '',
  output: '文档',
  outputName: '',
  outputPath: '',
  skill: null,
  ...overrides,
});

const RIGID_SKILL_WITH_GOAL = `# 竞品监控采集规范

## 目标
整理本周竞品更新摘要。

1. 先打开采集脚本读取列表
2. 再调用接口抓全文
3. 然后写入临时文件
4. 接着运行清洗命令生成表格
`;

const RIGID_LOCK_SKILL = `# 报价单核对规范

必须按顺序执行以下步骤，任一步失败即终止：
1. 先核对客户级别
2. 再核对折扣区间
`;

const saveSkillSpy = vi.fn(async ({ data }: { data: { id?: string; name: string; content: string } }) => ({
  id: data.id ?? 'sk-saved-1',
  name: data.name || '新建 Skill',
}));
const deleteSkillSpy = vi.fn(async () => ({ ok: true }));
const getSavedSkillSpy = vi.fn(async ({ data }: { data: { id: string } }) => ({
  id: data.id,
  name: '竞品监控采集规范',
  content: RIGID_SKILL_WITH_GOAL,
}));

let mockAuditReport: WorkbenchAuditReport;

vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ mode: 'cloud', user: { id: 'u1' } }),
}));

vi.mock('@/hooks/use-bridge-state', () => ({
  useBridgeState: () => ({ data: { devices: [] } }),
}));

vi.mock('@/hooks/use-cloud-auto-sync', () => ({
  notifyLocalWorkspaceWrite: () => undefined,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children: ReactNode }) => <a {...rest}>{children}</a>,
  useNavigate: () => vi.fn(async () => undefined),
}));

vi.mock('@/lib/workbench-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench-store')>();
  return {
    ...actual,
    useWorkbench: () => ({
      userId: 'u1',
      refresh: vi.fn(async () => undefined),
      playbooks: [],
      versions: [],
      tasks: [],
      taskMeta: {},
      kbPaths: ['我的业务', '客户资料'],
      addFolder: vi.fn(async () => true),
      kb: { systemDefaultSops: {}, taskMeta: {} },
    }),
    useMethodologyStore: () => ({ playbooks: [], versions: [] }),
    useSessionStore: () => ({ mask: (t: string) => t }),
    useTuningStore: () => ({ memories: [] }),
    useUiPanelStore: () => ({
      viewPrefs: {},
      saveViewPref: vi.fn(async () => undefined),
    }),
  };
});

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => {
      if (fn === getWorkbenchAuditFn) return async () => mockAuditReport;
      if (fn === getSavedSkillsFn) {
        return async () => [
          {
            id: 'sk-rigid-1',
            name: '竞品监控采集规范',
            description: '每周竞品摘要',
            chars: RIGID_SKILL_WITH_GOAL.length,
            updatedAt: '2026-12-10T00:00:00Z',
          },
          {
            id: 'sk-clean-1',
            name: '朋友圈大白话写法',
            description: '目标优先朋友圈写法',
            chars: 280,
            updatedAt: '2026-12-10T00:00:00Z',
          },
        ];
      }
      if (fn === getSavedSkillFn) return getSavedSkillSpy;
      if (fn === saveSkillFn) return saveSkillSpy;
      if (fn === deleteSkillFn) return deleteSkillSpy;
      if (fn === listLocalSkillsFn) return async () => ({ available: false, skills: [] });
      if (fn === addSkillDirFn) return async () => ({ ok: true });
      if (fn === importLocalSkillFn) return async () => ({ id: 'x', name: 'x' });
      return async () => ({});
    },
  };
});

import { SkillsBoard } from '@/components/workbench/SkillsBoard';
import { SopStepStage } from '@/components/workbench/SopStepStage';
import { WorkbenchAuditBanner, WorkbenchAuditCard } from '@/components/workbench/WorkbenchAuditCard';

function wrapQuery(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  saveSkillSpy.mockClear();
  deleteSkillSpy.mockClear();
  getSavedSkillSpy.mockClear();
  mockAuditReport = buildWorkbenchAudit({
    nowMs: Date.parse('2026-12-11T10:00:00Z'),
    playbooks: [],
    skills: [],
    materials: [],
    memories: [],
    tasks: [],
    taskMeta: {},
  });
});

describe('Goal + Loop 4-board health audit rules', () => {
  it('flags 3+ consecutive auto work steps as overfragmentedSops while sparing checkpoints, ask, strict_checklist, and system defaults', () => {
    const report = buildWorkbenchAudit({
      nowMs: Date.parse('2026-12-11T10:00:00Z'),
      playbooks: [
        {
          id: 'pb-overfrag',
          title: '短视频选题与脚本生产 SOP',
          status: 'trial',
          steps: [
            makeStep({ id: 's1', title: '查爆款素材' }),
            makeStep({ id: 's2', title: '拆解钩子结构' }),
            makeStep({ id: 's3', title: '写口播脚本' }),
            makeStep({ id: 's4', title: '机主定稿确认', requiresConfirmation: true }),
          ],
        },
        {
          id: 'pb-checkpoint-breaks',
          title: '朋友圈日更',
          status: 'fixed',
          steps: [
            makeStep({ id: 'a1', title: '定选题方向', requiresConfirmation: true }),
            makeStep({ id: 'a2', title: '写初稿' }),
            makeStep({ id: 'a3', title: '自检润色' }),
            makeStep({ id: 'a4', title: '人工发布', kind: 'publish', requiresConfirmation: true }),
          ],
        },
        {
          id: 'pb-ask-breaks',
          title: '客户方案交付 SOP',
          status: 'trial',
          steps: [
            makeStep({ id: 'b1', title: '查客户历史' }),
            makeStep({ id: 'b2', title: '明确本次主推项', ask: '这次主推哪套方案？' }),
            makeStep({ id: 'b3', title: '生成报价方案' }),
            makeStep({ id: 'b4', title: '生成交付排期' }),
          ],
        },
        {
          id: 'pb-strict-breaks',
          title: '财务对账核验 SOP',
          status: 'fixed',
          steps: [
            makeStep({ id: 'c1', title: '核对收款流水', executionStyle: 'strict_checklist' }),
            makeStep({ id: 'c2', title: '核对发票抬头', executionStyle: 'strict_checklist' }),
            makeStep({ id: 'c3', title: '核对税额汇总', executionStyle: 'strict_checklist' }),
          ],
        },
        {
          id: 'pb-sys-default',
          title: '工作台健康治理与提分',
          status: 'fixed',
          isSystemDefault: true,
          steps: [
            makeStep({ id: 'd1', title: '扫描四板块' }),
            makeStep({ id: 'd2', title: '排序扣分项' }),
            makeStep({ id: 'd3', title: '产出修复清单' }),
          ],
        },
      ],
      skills: [],
      materials: [],
      memories: [],
      tasks: [],
      taskMeta: {},
    });

    expect(report.sop.overfragmentedSops?.map((x) => x.id)).toEqual(['pb-overfrag']);
    expect(report.sop.overfragmentedSops?.[0]?.chainLength).toBe(3);
    expect(report.counts.sop).toBe(1);
    expect(report.healthScore).toBe(97);
    expect(report.repairProjection.items.find((i) => i.key === 'overfragmentedSops')).toMatchObject({
      board: 'sop',
      label: '过细伪步骤 SOP',
      count: 1,
      penaltyPoints: 3,
      soloGain: 3,
    });

    const brief = buildAuditRepairTaskInput(report, { board: 'sop' });
    expect(brief.input).toContain('过细伪步骤 SOP');
    expect(brief.input).toContain('短视频选题与脚本生产 SOP');
  });

  it('flags rigid procedural Skills without reference-path notice and clears once REFERENCE_PATH_NOTICE is added', () => {
    const linkedPb = {
      id: 'pb-linked',
      title: '周度竞品复盘 SOP',
      status: 'fixed',
      steps: [
        makeStep({
          id: 's1',
          title: '拉取竞品变化并成稿',
          requiresConfirmation: true,
          skill: { id: 'sk-rigid', name: '竞品监控采集规范' },
        }),
        makeStep({
          id: 's2',
          title: '复核报价规则',
          requiresConfirmation: true,
          skill: { id: 'sk-lock', name: '报价单核对规范' },
        }),
      ],
    };

    const flagged = buildWorkbenchAudit({
      nowMs: Date.parse('2026-12-11T10:00:00Z'),
      playbooks: [linkedPb],
      skills: [
        { id: 'sk-rigid', name: '竞品监控采集规范', content: RIGID_SKILL_WITH_GOAL },
        { id: 'sk-lock', name: '报价单核对规范', content: RIGID_LOCK_SKILL },
      ],
      materials: [],
      memories: [],
      tasks: [],
      taskMeta: {},
    });

    expect(flagged.skill.rigidPipelineSkills?.map((x) => x.id)).toEqual(['sk-rigid', 'sk-lock']);
    expect(flagged.counts.skill).toBe(2);
    expect(flagged.healthScore).toBe(94);
    expect(flagged.repairProjection.items.find((i) => i.key === 'rigidPipelineSkills')).toMatchObject({
      board: 'skill',
      label: '硬编排 Skill',
      count: 2,
      penaltyPoints: 6,
      soloGain: 6,
    });

    const brief = buildAuditRepairTaskInput(flagged, { board: 'skill' });
    expect(brief.input).toContain('硬编排 Skill');
    expect(brief.input).toContain('竞品监控采集规范');

    // Once REFERENCE_PATH_NOTICE is added, both Skills clear cleanly and workspace hits 100
    const cleared = buildWorkbenchAudit({
      nowMs: Date.parse('2026-12-11T10:00:00Z'),
      playbooks: [linkedPb],
      skills: [
        {
          id: 'sk-rigid',
          name: '竞品监控采集规范',
          content: `${RIGID_SKILL_WITH_GOAL}\n${REFERENCE_PATH_NOTICE}\n`,
        },
        {
          id: 'sk-lock',
          name: '报价单核对规范',
          content: `${RIGID_LOCK_SKILL}\n${REFERENCE_PATH_NOTICE}\n`,
        },
      ],
      materials: [],
      memories: [],
      tasks: [],
      taskMeta: {},
    });

    expect(cleared.skill.rigidPipelineSkills).toEqual([]);
    expect(cleared.counts.skill).toBe(0);
    expect(cleared.healthScore).toBe(100);
  });

  it('runWorkbenchAudit selects id,name,description,content on workbench_skills and detects rigidPipelineSkills', async () => {
    const selectedByTable: Record<string, string[]> = {};
    const makeChain = (table: string) => {
      const chain: Record<string, unknown> = {
        select: (cols: string) => {
          (selectedByTable[table] ??= []).push(cols);
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        is: () => chain,
        in: () => chain,
        maybeSingle: async () => ({ data: { kb: {} }, error: null }),
        then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) => {
          if (table === 'workbench_skills') {
            resolve({
              data: [
                {
                  id: 'sk-1',
                  name: '竞品监控采集规范',
                  description: '周度竞品整理',
                  content: RIGID_SKILL_WITH_GOAL,
                },
              ],
              error: null,
            });
            return;
          }
          resolve({ data: [], error: null });
        },
      };
      return chain;
    };

    const report = await runWorkbenchAudit({
      userId: 'u1',
      db: { from: (t: string) => makeChain(t) } as never,
    });

    expect(selectedByTable['workbench_skills']).toEqual(['id,name,description,content']);
    expect(selectedByTable['workbench_materials']?.[0]).not.toContain('content');
    expect(report.skill.rigidPipelineSkills?.map((x) => x.id)).toEqual(['sk-1']);
  });
});

describe('SopStepStage goal, acceptance rubric & executionStyle editing', () => {
  it('renders view mode goal, acceptance tags & strict_checklist badge cleanly and stays uncluttered for default goal_loop', () => {
    const defaultStep = makeStep({ id: 's-default', title: '普通步骤', detail: '直接起草文案' });
    const { rerender } = wrapQuery(
      <SopStepStage
        step={defaultStep}
        idx={0}
        total={2}
        editing={false}
        onToggleEdit={vi.fn()}
        onPatch={vi.fn()}
        onMove={vi.fn()}
        onRemove={vi.fn()}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('step-view-goal')).toBeNull();
    expect(screen.queryByTestId('step-view-acceptance')).toBeNull();
    expect(screen.queryByTestId('step-view-strict-badge')).toBeNull();

    const richStep = makeStep({
      id: 's-rich',
      title: '财务核对',
      detail: '逐笔检查回款明细',
      goal: '输出无差异的对账核验表',
      acceptance: ['每笔收款匹配合同编号', '汇总金额与银行回单一致'],
      executionStyle: 'strict_checklist',
    });
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SopStepStage
          step={richStep}
          idx={0}
          total={2}
          editing={false}
          onToggleEdit={vi.fn()}
          onPatch={vi.fn()}
          onMove={vi.fn()}
          onRemove={vi.fn()}
          onSelect={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('step-view-goal').textContent).toContain('目标：输出无差异的对账核验表');
    expect(screen.getByTestId('step-view-acceptance').textContent).toContain('每笔收款匹配合同编号');
    expect(screen.getByTestId('step-view-acceptance').textContent).toContain('汇总金额与银行回单一致');
    expect(screen.getByTestId('step-view-strict-badge').textContent).toContain('严格清单核对');
  });

  it('patches goal, line-separated acceptance (capped at 8), and executionStyle in edit mode while hiding them on risky steps', () => {
    const onPatch = vi.fn();
    const workStep = makeStep({ id: 's-work', title: '写朋友圈定稿' });
    const { unmount } = wrapQuery(
      <SopStepStage
        step={workStep}
        idx={0}
        total={2}
        editing
        onToggleEdit={vi.fn()}
        onPatch={onPatch}
        onMove={vi.fn()}
        onRemove={vi.fn()}
        onSelect={vi.fn()}
      />,
    );

    const goalInput = screen.getByTestId('sop-step-goal-input');
    fireEvent.change(goalInput, { target: { value: '交出 1 条可直接发的朋友圈正文' } });
    expect(onPatch).toHaveBeenCalledWith('s-work', { goal: '交出 1 条可直接发的朋友圈正文' });

    const acceptanceInput = screen.getByTestId('sop-step-acceptance-input') as HTMLTextAreaElement;
    const tenLines = Array.from({ length: 10 }, (_, i) => `  标准 ${i + 1}  `).join('\n');
    fireEvent.change(acceptanceInput, { target: { value: `\n${tenLines}\n` } });
    expect(onPatch).toHaveBeenLastCalledWith('s-work', {
      acceptance: ['标准 1', '标准 2', '标准 3', '标准 4', '标准 5', '标准 6', '标准 7', '标准 8'],
    });
    // Interactive trailing newline is preserved in textarea draft so typing Enter works smoothly
    expect(acceptanceInput.value.endsWith('\n')).toBe(true);

    fireEvent.click(screen.getByTestId('execution-style-strict-checklist'));
    expect(onPatch).toHaveBeenLastCalledWith('s-work', { executionStyle: 'strict_checklist' });

    fireEvent.click(screen.getByTestId('execution-style-goal-loop'));
    expect(onPatch).toHaveBeenLastCalledWith('s-work', { executionStyle: 'goal_loop' });

    unmount();

    // Risky steps (publish / contact / spend) keep human-only locked boundary and hide Goal + Loop inputs
    const publishStep = makeStep({
      id: 's-pub',
      title: '发布朋友圈',
      kind: 'publish',
      requiresConfirmation: true,
      goal: '不应展示',
      acceptance: ['不应展示'],
      executionStyle: 'strict_checklist',
    });
    wrapQuery(
      <SopStepStage
        step={publishStep}
        idx={1}
        total={2}
        editing
        onToggleEdit={vi.fn()}
        onPatch={vi.fn()}
        onMove={vi.fn()}
        onRemove={vi.fn()}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('sop-step-goal-input')).toBeNull();
    expect(screen.queryByTestId('sop-step-acceptance-input')).toBeNull();
    expect(screen.queryByTestId('sop-step-execution-style')).toBeNull();
  });
});

describe('SkillsBoard goal-first template & reference-path helper', () => {
  it('fills SKILL_GOAL_LOOP_TEMPLATE on empty form and offers 1-click reference-path append for rigid skills without auto-saving', async () => {
    wrapQuery(<SkillsBoard />);

    // Open create form
    fireEvent.click(screen.getByRole('button', { name: /添加 Skill/ }));
    const textarea = screen.getByLabelText('Skill 说明') as HTMLTextAreaElement;
    expect(textarea.value).toBe('');

    // 1-click apply goal-first template fills empty content immediately, does not auto-save
    fireEvent.click(screen.getByTestId('skill-apply-template'));
    expect(textarea.value).toBe(SKILL_GOAL_LOOP_TEMPLATE);
    expect(saveSkillSpy).not.toHaveBeenCalled();

    // Typing rigid procedural steps triggers amber helper hint + 1-click append button
    fireEvent.change(textarea, { target: { value: RIGID_SKILL_WITH_GOAL } });
    const hint = screen.getByTestId('skill-rigid-pipeline-hint');
    expect(hint.textContent).toContain('检测到多条顺序步骤但缺少「仅供参考路径」声明');

    // Non-empty form also exposes secondary quick action without overwriting text
    expect(screen.getByTestId('skill-quick-reference-notice')).toBeTruthy();

    // Clicking 1-click button appends REFERENCE_PATH_NOTICE while keeping original text intact
    fireEvent.click(screen.getByTestId('skill-append-reference-notice'));
    expect(textarea.value).toContain('整理本周竞品更新摘要');
    expect(textarea.value).toContain(REFERENCE_PATH_NOTICE);
    expect(screen.queryByTestId('skill-rigid-pipeline-hint')).toBeNull();
    expect(saveSkillSpy).not.toHaveBeenCalled();

    // Only saved when user explicitly clicks 保存
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(saveSkillSpy).toHaveBeenCalledTimes(1);
    });
    expect(saveSkillSpy.mock.calls[0]?.[0]?.data.content).toContain(REFERENCE_PATH_NOTICE);
  });

  it('guards non-empty draft when clicking template button and supports quick reference-path append on existing saved Skill', async () => {
    wrapQuery(<SkillsBoard />);

    const editBtn = await screen.findByLabelText('查看或修改 竞品监控采集规范');
    fireEvent.click(editBtn);

    const textarea = (await screen.findByLabelText('Skill 说明')) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.value).toContain('整理本周竞品更新摘要');
    });

    // Clicking template on non-empty content shows confirmation instead of overwriting immediately
    fireEvent.click(screen.getByTestId('skill-apply-template'));
    expect(screen.getByTestId('skill-template-confirm')).toBeTruthy();
    expect(textarea.value).toContain('整理本周竞品更新摘要');

    // Quick non-destructive append inserts REFERENCE_PATH_NOTICE and dismisses confirmation
    fireEvent.click(screen.getByTestId('skill-quick-reference-notice'));
    expect(textarea.value).toContain('整理本周竞品更新摘要');
    expect(textarea.value).toContain(REFERENCE_PATH_NOTICE);
    expect(screen.queryByTestId('skill-template-confirm')).toBeNull();
    expect(saveSkillSpy).not.toHaveBeenCalled();
  });

  it('displays compact amber rigid-pipeline badge on flagged Skills in both gallery and table views without clicking Edit', async () => {
    mockAuditReport = buildWorkbenchAudit({
      nowMs: Date.parse('2026-12-11T10:00:00Z'),
      playbooks: [],
      skills: [
        {
          id: 'sk-rigid-1',
          name: '竞品监控采集规范',
          content: RIGID_SKILL_WITH_GOAL,
        },
        {
          id: 'sk-clean-1',
          name: '朋友圈大白话写法',
          content: `${RIGID_SKILL_WITH_GOAL}\n${REFERENCE_PATH_NOTICE}\n`,
        },
      ],
      materials: [],
      memories: [],
      tasks: [],
      taskMeta: {},
    });

    wrapQuery(<SkillsBoard />);

    // Gallery view (default): only the flagged Skill card shows the amber badge
    const galleryBadges = await screen.findAllByTestId('skill-rigid-badge');
    expect(galleryBadges).toHaveLength(1);
    expect(galleryBadges[0]?.textContent).toContain('建议补参考路径');
    const cards = screen.getAllByTestId('skill-card');
    const rigidCard = cards.find((c) => c.textContent?.includes('竞品监控采集规范'));
    const cleanCard = cards.find((c) => c.textContent?.includes('朋友圈大白话写法'));
    expect(rigidCard?.textContent).toContain('建议补参考路径');
    expect(cleanCard?.textContent).not.toContain('建议补参考路径');

    // Switch to table view: only the flagged Skill row shows the amber badge
    fireEvent.click(screen.getByRole('tab', { name: /表格/ }));
    const table = await screen.findByTestId('skill-table');
    const tableBadges = screen.getAllByTestId('skill-rigid-badge');
    expect(tableBadges).toHaveLength(1);
    expect(tableBadges[0]?.textContent).toContain('建议补参考路径');
    const rows = Array.from(table.querySelectorAll('tbody tr'));
    const rigidRow = rows.find((r) => r.textContent?.includes('竞品监控采集规范'));
    const cleanRow = rows.find((r) => r.textContent?.includes('朋友圈大白话写法'));
    expect(rigidRow?.textContent).toContain('建议补参考路径');
    expect(cleanRow?.textContent).not.toContain('建议补参考路径');
  });
});

describe('WorkbenchAuditCard & WorkbenchAuditBanner Goal+Loop governance items', () => {
  it('renders overfragmentedSops under SOP section and rigidPipelineSkills under Skill section', async () => {
    mockAuditReport = buildWorkbenchAudit({
      nowMs: Date.parse('2026-12-11T10:00:00Z'),
      playbooks: [
        {
          id: 'pb-overfrag',
          title: '短视频选题与脚本生产 SOP',
          status: 'trial',
          steps: [
            makeStep({ id: 's1', title: '查爆款素材' }),
            makeStep({ id: 's2', title: '拆解结构' }),
            makeStep({ id: 's3', title: '写口播脚本' }),
          ],
        },
      ],
      skills: [
        {
          id: 'sk-rigid-1',
          name: '竞品监控采集规范',
          content: RIGID_SKILL_WITH_GOAL,
        },
      ],
      materials: [],
      memories: [],
      tasks: [],
      taskMeta: {},
    });

    wrapQuery(
      <div>
        <WorkbenchAuditBanner board="sop" />
        <WorkbenchAuditBanner board="skill" />
        <WorkbenchAuditCard />
      </div>,
    );

    const sopBanner = await screen.findByTestId('audit-banner-sop');
    expect(sopBanner.textContent).toContain('过细伪步骤 1');

    const skillBanner = await screen.findByTestId('audit-banner-skill');
    expect(skillBanner.textContent).toContain('硬编排 1 个');

    const overfragItem = await screen.findByTestId('audit-overfragmented-sop-item');
    expect(overfragItem.textContent).toContain('过细伪步骤 SOP');
    expect(overfragItem.textContent).toContain('短视频选题与脚本生产 SOP');
    expect(overfragItem.textContent).toContain('去 SOP 编辑合并连续 AI 微操步');

    const rigidItem = await screen.findByTestId('audit-rigid-skill-item');
    expect(rigidItem.textContent).toContain('硬编排 Skill');
    expect(rigidItem.textContent).toContain('竞品监控采集规范');
    expect(rigidItem.textContent).toContain('去 Skill 板块补充目标与参考路径声明');
  });
});
