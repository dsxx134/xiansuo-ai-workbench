import { describe, expect, it } from 'vitest';
import { buildAuditRepairTaskInput, buildWorkbenchAudit, projectAuditRepair } from '@/lib/workbench-audit';
import { cleanEmptyFolders, createAuditRepairTask, runWorkbenchAudit } from '@/lib/workbench-audit.server';
import { initialTask, type WorkflowStep } from '@/lib/workbench-engine';

const makeStep = (overrides: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id: 's1',
  title: '写成稿',
  detail: '按规范输出',
  kind: 'work',
  requiresConfirmation: true,
  pauseOnQuestion: false,
  needs: [],
  ask: '',
  output: '文档',
  outputName: '',
  outputPath: '',
  skill: null,
  ...overrides,
});

describe('工作台四板块自检纯规则（buildWorkbenchAudit）', () => {
  it('覆盖 SOP / Skill / 知识库 / 任务四板块全部治理坏味道并计算健康分', () => {
    const nowMs = Date.parse('2026-12-09T16:00:00Z');
    const staleTaskState = {
      ...initialTask('卡死的后台任务', {}),
      status: 'running' as const,
      working: 's1',
      workingSince: '2026-12-09T15:30:00Z', // 30 分钟前，超过 12 分钟租约
    };

    const report = buildWorkbenchAudit({
      nowMs,
      playbooks: [
        {
          id: 'pb-single',
          title: '12/9 与Saki第1场销转对稿',
          status: 'trial',
          steps: [
            makeStep({
              id: 's1',
              title: '对稿报价',
              skill: { id: 'missing-skill-id', name: '已删掉的 Skill' },
            }),
          ],
        },
        {
          id: 'pb-sys',
          title: '整理知识库',
          status: 'fixed',
          isSystemDefault: true,
          steps: [makeStep()],
        },
      ],
      skills: [
        { id: 'sk-1', name: '朋友圈大白话写法' },
        { id: 'sk-2', name: '朋友圈-大白话写法' },
      ],
      materials: [
        { id: 'm1', title: '行动营总课表 v1 初稿', category: '课程/总课表', updatedAt: '2026-12-01T00:00:00Z' },
        { id: 'm2', title: '行动营总课表（官方真源）', category: '产品/总课表', updatedAt: '2026-12-09T00:00:00Z' },
        { id: 'm3', title: '未分类的零散笔记', category: '' },
        { id: 'm4', title: '山野茶事演示示例', category: '演示示例' },
      ],
      memories: [
        {
          id: 'mem-1',
          rule: '闲鱼选品必须用 GT 开发机上的闲鱼采集工具直接采集',
          target: 'sop',
          status: 'pending',
          playbook_title: '闲鱼长尾获客 SOP',
        },
      ],
      tasks: [
        { id: 't-stale', title: '卡死的后台任务', state: staleTaskState },
        { id: 't-child', title: '父节点丢了的子任务', state: initialTask('父节点丢了的子任务', {}) },
      ],
      taskMeta: {
        't-orphan': { startAt: '2026-12-09' },
        't-child': { parentId: 't-missing-parent' },
      },
    });

    // SOP 板块：单步 SOP（忽略系统默认 SOP）+ 一次性日期/人名命名 + 误分进 SOP 的记忆偏好
    expect(report.sop.singleStepSops.map((x) => x.id)).toEqual(['pb-single']);
    expect(report.sop.specificNamedSops).toHaveLength(1);
    expect(report.sop.specificNamedSops[0]!.suggested).not.toContain('12/9');
    expect(report.sop.misroutedTunings.map((x) => x.id)).toEqual(['mem-1']);

    // Skill 板块：重名 Skill + 失效引用
    expect(report.skill.duplicateNames).toHaveLength(1);
    expect(report.skill.brokenRefs).toHaveLength(1);
    expect(report.skill.brokenRefs[0]!.skillId).toBe('missing-skill-id');

    // 知识库板块：版本链 + 平行目录 + 根目录游离 + 测试示例计数
    expect(report.knowledge.versionChains).toHaveLength(1);
    expect(report.knowledge.folderAnomalies.parallelFolders).toHaveLength(1);
    expect(report.knowledge.folderAnomalies.rootStrays.map((x) => x.id)).toEqual(['m3']);
    expect(report.knowledge.testSampleCount).toBe(1);

    // 任务板块：孤儿 taskMeta + 悬空父任务 + 超时租约
    expect(report.tasks.orphanTaskMetaIds).toEqual(['t-orphan']);
    expect(report.tasks.danglingParentTaskIds.map((x) => x.id)).toEqual(['t-child']);
    expect(report.tasks.staleWorkingTasks.map((x) => x.id)).toEqual(['t-stale']);

    expect(report.totalIssues).toBe(
      report.counts.sop + report.counts.skill + report.counts.knowledge + report.counts.tasks,
    );
    expect(report.healthScore).toBeLessThan(100);
    expect(report.healthScore).toBeGreaterThanOrEqual(20);
  });

  it('runWorkbenchAudit 只查询 workbench_materials 元数据列，绝不拉取 content 正文', async () => {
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
          if (table === 'workbench_materials') {
            resolve({
              data: [
                {
                  id: 'm1',
                  kind: 'knowledge',
                  title: '产品价目表',
                  category: '产品',
                  source: 'manual',
                  path: 'price.md',
                  updated_at: '2026-12-09T00:00:00Z',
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
    expect(report.totalIssues).toBe(0);
    const matSelects = selectedByTable['workbench_materials'] ?? [];
    expect(matSelects).toHaveLength(1);
    const cols = matSelects[0]!.split(',').map((s) => s.trim());
    expect(cols).not.toContain('content');
    expect(cols).toEqual(expect.arrayContaining(['id', 'kind', 'title', 'category', 'source', 'path', 'updated_at']));
  });

  it('buildWorkbenchAudit 识别长期滞留草稿（staleDraftTasks）、未挂载 Skill 与重名 SOP，且跳过已完成任务', () => {
    const nowMs = Date.parse('2026-12-20T00:00:00Z');
    const report = buildWorkbenchAudit({
      nowMs,
      playbooks: [
        { id: 'pb-1', title: '客户跟进流程', status: 'trial', steps: [makeStep(), makeStep({ id: 's2', title: '第二步' })] },
        { id: 'pb-2', title: '客户-跟进流程', status: 'trial', steps: [makeStep(), makeStep({ id: 's2', title: '第二步' })] },
      ],
      skills: [{ id: 'sk-unused', name: '孤立 Skill' }],
      materials: [],
      memories: [],
      tasks: [
        {
          id: 't-draft-old',
          title: '20 天没推进的草稿任务',
          state: initialTask('20 天没推进的草稿任务', {}),
          updatedAt: '2026-11-30T00:00:00Z',
        },
        {
          id: 't-done-old',
          title: '已完成但状态为 confirming 的归档任务',
          state: initialTask('已完成但状态为 confirming 的归档任务', {}),
          updatedAt: '2026-11-01T00:00:00Z',
        },
      ],
      taskMeta: {
        't-done-old': { workflowStatus: 'done' },
      },
    });

    expect(report.sop.duplicateSops).toHaveLength(1);
    expect(report.skill.unusedSkills.map((s) => s.id)).toEqual(['sk-unused']);
    expect(report.tasks.staleDraftTasks.map((t) => t.id)).toEqual(['t-draft-old']);
    expect(report.counts.sop).toBeGreaterThan(0);
    expect(report.counts.skill).toBeGreaterThan(0);
    expect(report.counts.tasks).toBeGreaterThan(0);
  });

  it('projectAuditRepair 与 buildAuditRepairTaskInput 精确推演全量/单板块提分并守住 20 分保底诚实度', () => {
    const report = buildWorkbenchAudit({
      nowMs: Date.parse('2026-12-10T12:00:00Z'),
      playbooks: [],
      skills: [{ id: 'sk-1', name: '未挂载能力' }],
      materials: [
        { id: 'm1', title: '逐字稿A', category: '课程资料/直播逐字稿' },
        { id: 'm2', title: '逐字稿B', category: '流程方法/课程交付/直播逐字稿' },
      ],
      memories: [],
      tasks: [],
      taskMeta: {},
    });

    // 1 组平行目录(-4) + 1 个未挂载 Skill(-2) = 扣 6 分 -> 当前 94 分，全修可达 100 分 (+6)
    expect(report.healthScore).toBe(94);
    expect(report.repairProjection.currentScore).toBe(94);
    expect(report.repairProjection.projectedScore).toBe(100);
    expect(report.repairProjection.scoreGain).toBe(6);
    expect(report.repairProjection.boardProjectedScore.knowledge).toBe(98);
    expect(report.repairProjection.boardGain.knowledge).toBe(4);
    expect(report.repairProjection.boardProjectedScore.skill).toBe(96);
    expect(report.repairProjection.boardGain.skill).toBe(2);
    expect(report.repairProjection.items.map((x) => x.key)).toEqual(['parallelFolders', 'unusedSkills']);
    expect(report.repairProjection.stepsPreview).toHaveLength(4);

    const kbOnly = projectAuditRepair(report, { board: 'knowledge' });
    expect(kbOnly.projectedScore).toBe(98);
    expect(kbOnly.scoreGain).toBe(4);

    const brief = buildAuditRepairTaskInput(report);
    expect(brief.title).toContain('94→100');
    expect(brief.input).toContain('94 / 100');
    expect(brief.input).toContain('100 / 100');
    expect(brief.input).toContain('未挂载能力');
    expect(brief.input).toContain('直播逐字稿');

    // 超重扣分触底 20 分：总扣分 > 80 时全修仍为 20→100 (+80)，但单修小项 soloGain 如实为 0
    const heavyReport = buildWorkbenchAudit({
      nowMs: Date.parse('2026-12-10T12:00:00Z'),
      playbooks: [],
      skills: [{ id: 'sk-u', name: '孤立 Skill' }],
      materials: [],
      memories: Array.from({ length: 16 }, (_, i) => ({
        id: `mem-${i}`,
        rule: '闲鱼选品必须用 GT 开发机上的闲鱼采集工具直接采集',
        target: 'sop',
        status: 'pending',
        playbook_title: '闲鱼 SOP',
      })),
      tasks: [],
      taskMeta: {},
    });
    expect(heavyReport.healthScore).toBe(20);
    expect(heavyReport.repairProjection.projectedScore).toBe(100);
    expect(heavyReport.repairProjection.scoreGain).toBe(80);
    const unusedItem = heavyReport.repairProjection.items.find((x) => x.key === 'unusedSkills');
    expect(unusedItem?.penaltyPoints).toBe(2);
    expect(unusedItem?.soloGain).toBe(0);
  });

  it('createAuditRepairTask 幂等绑定「工作台健康治理与提分」SOP 建卡停在 confirming，满分时拒绝重复建卡', async () => {
    const AUDIT_PB_ID = '44444444-4444-4444-8444-444444444444';
    const CREATED_TASK_ID = '55555555-5555-4555-8555-555555555555';
    let savedKb: Record<string, unknown> = {};
    const insertedTasks: Record<string, unknown>[] = [];
    const playbooks: Record<string, unknown>[] = [];
    const versions: Record<string, unknown>[] = [];
    let seq = 0;
    let hasIssue = true;

    const makeMockDb = () => ({
      from: (table: string) => {
        if (table === 'workbench_playbooks') {
          let eqId = '';
          const chain: Record<string, unknown> = {
            select: () => chain,
            order: () => chain,
            limit: () => chain,
            eq: (_col: string, val: string) => {
              eqId = val;
              return chain;
            },
            single: async () => ({
              data: playbooks.find((p) => p['id'] === eqId) ?? playbooks[0] ?? null,
              error: null,
            }),
            maybeSingle: async () => ({
              data: playbooks.find((p) => p['id'] === eqId) ?? null,
              error: null,
            }),
            insert: (row: Record<string, unknown>) => ({
              select: () => ({
                single: async () => {
                  seq += 1;
                  const id = row['title'] === '工作台健康治理与提分' ? AUDIT_PB_ID : `00000000-0000-4000-8000-00000000000${seq}`;
                  const created = { id, status: 'trial', current_version: 1, revision: 1, created_at: '2026-12-10T00:00:00Z', ...row };
                  playbooks.push(created);
                  return { data: created, error: null };
                },
              }),
            }),
            then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) => {
              resolve({ data: [...playbooks], error: null });
            },
          };
          return chain;
        }
        if (table === 'workbench_versions') {
          let eqPb = '';
          const chain: Record<string, unknown> = {
            select: () => chain,
            in: () => chain,
            order: () => chain,
            limit: () => chain,
            eq: (col: string, val: unknown) => {
              if (col === 'playbook_id') eqPb = String(val);
              return chain;
            },
            single: async () => ({
              data: versions.find((v) => v['playbook_id'] === eqPb) ?? versions[0] ?? null,
              error: null,
            }),
            maybeSingle: async () => ({
              data: versions.find((v) => v['playbook_id'] === eqPb) ?? null,
              error: null,
            }),
            insert: (row: Record<string, unknown>) => ({
              select: () => ({
                single: async () => {
                  const created = { id: `10000000-0000-4000-8000-00000000000${seq}`, created_at: '2026-12-10T00:00:00Z', ...row };
                  versions.push(created);
                  return { data: created, error: null };
                },
              }),
            }),
            then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) => {
              resolve({ data: [...versions], error: null });
            },
          };
          return chain;
        }
        if (table === 'workbench_settings') {
          return {
            select: () => ({
              maybeSingle: async () => ({ data: { kb: savedKb }, error: null }),
            }),
            upsert: async (row: { kb?: Record<string, unknown> }) => {
              savedKb = row?.kb ?? savedKb;
              return { error: null };
            },
          };
        }
        if (table === 'workbench_tasks') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            order: () => chain,
            limit: () => chain,
            insert: (row: Record<string, unknown>) => ({
              select: () => ({
                single: async () => {
                  const created = {
                    id: CREATED_TASK_ID,
                    revision: 1,
                    project: '工作台治理',
                    priority: 'medium',
                    horizon: 'short',
                    updated_at: '2026-12-10T00:00:00Z',
                    ...row,
                  };
                  insertedTasks.push(created);
                  return { data: created, error: null };
                },
              }),
            }),
            then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) => {
              resolve({ data: [], error: null });
            },
          };
          return chain;
        }
        if (table === 'workbench_skills') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            limit: () => chain,
            then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) => {
              resolve({ data: hasIssue ? [{ id: 'sk-unused-1', name: '闲置能力' }] : [], error: null });
            },
          };
          return chain;
        }
        const empty: Record<string, unknown> = {
          select: () => empty,
          is: () => empty,
          in: () => empty,
          limit: () => empty,
          then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) => resolve({ data: [], error: null }),
        };
        return empty;
      },
    });

    const res = await createAuditRepairTask(
      { userId: 'owner-1', db: makeMockDb() as never },
      { skipProgression: true },
    );

    expect(res.taskId).toBe(CREATED_TASK_ID);
    expect(res.currentScore).toBe(98);
    expect(res.projectedScore).toBe(100);
    expect(res.scoreGain).toBe(2);
    expect(res.sopId).toBe(AUDIT_PB_ID);
    expect(res.sopTitle).toBe('工作台健康治理与提分');
    expect(insertedTasks).toHaveLength(1);
    const savedState = insertedTasks[0]!['state'] as { status: string; playbookId: string; steps: unknown[] };
    expect(savedState.status).toBe('confirming');
    expect(savedState.playbookId).toBe(AUDIT_PB_ID);
    expect(savedState.steps).toHaveLength(4);

    // 满分状态不再重复建卡
    hasIssue = false;
    await expect(
      createAuditRepairTask({ userId: 'owner-1', db: makeMockDb() as never }, { skipProgression: true }),
    ).rejects.toThrow('满分');
  });

  it('cleanEmptyFolders 仅清理二次核验确无文件的非预置空目录（如 Day2），绝不误删非空目录或预置分类', async () => {
    let savedKb: Record<string, unknown> = {
      folders: ['我的业务', 'Day2', '课程资料/直播逐字稿', '课程资料/闲置空夹'],
    };
    const mockDb = {
      from: (table: string) => {
        if (table === 'workbench_materials') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: () => chain,
            is: () => chain,
            limit: () => chain,
            then: (resolve: (v: { data: { category: string }[]; error: null }) => void) =>
              resolve({ data: [{ category: '课程资料/直播逐字稿' }], error: null }),
          };
          return chain;
        }
        return {
          select: () => ({ maybeSingle: async () => ({ data: { kb: savedKb }, error: null }) }),
          upsert: async (row: { kb?: Record<string, unknown> }) => {
            savedKb = row?.kb ?? savedKb;
            return { error: null };
          },
        };
      },
    };

    const res = await cleanEmptyFolders({ userId: 'u1', db: mockDb as never });
    expect(res.removed).toEqual(['Day2', '课程资料/闲置空夹']);
    expect((savedKb['folders'] as string[])).toEqual(['我的业务', '课程资料/直播逐字稿']);
  });

  it('自检捕获单卡超 3 小时的泛排期与同日小时撞车，并豁免 L1 母任务与已归档任务', () => {
    const nowMs = Date.parse('2026-12-10T12:00:00Z');
    const report = buildWorkbenchAudit({
      nowMs,
      playbooks: [],
      skills: [],
      materials: [],
      memories: [],
      tasks: [
        { id: 't-parent', title: '12-10｜第1场加餐直播发售', state: initialTask('发售', {}) },
        { id: 't-c1', title: '12-10｜发布权益海报', state: initialTask('海报', {}) },
        { id: 't-c2', title: '12-10｜写朋友圈日更', state: initialTask('朋友圈', {}) },
        { id: 't-coarse', title: '12-11｜重点客户1v1跟进', state: initialTask('跟进', {}) },
      ],
      taskMeta: {
        't-parent': { startAt: '2026-12-10T09:00', dueDate: '2026-12-10T23:00' },
        't-c1': { parentId: 't-parent', startAt: '2026-12-10T10:00', dueDate: '2026-12-10T12:00' },
        't-c2': { parentId: 't-parent', startAt: '2026-12-10T11:00', dueDate: '2026-12-10T13:00' },
        't-coarse': { startAt: '2026-12-11T09:00', dueDate: '2026-12-11T23:00' },
      },
    });

    expect(report.tasks.coarseSchedules?.map((x) => x.id)).toEqual(['t-coarse']);
    expect(report.tasks.scheduleOverlaps).toHaveLength(1);
    expect(report.tasks.scheduleOverlaps?.[0]?.overlapWindow).toBe('11:00–12:00');
    expect(report.repairProjection.items.some((i) => i.key === 'coarseSchedules')).toBe(true);
    expect(report.repairProjection.items.some((i) => i.key === 'scheduleOverlaps')).toBe(true);
    const repairInput = buildAuditRepairTaskInput(report, { board: 'tasks' });
    expect(repairInput.input).toContain('排期太泛或缺小时');
    expect(repairInput.input).toContain('小时时段撞车');
  });

  it('自检接入 5 条排期合理性规则：warn 预警扣分并写入修复任务清单，info 建议不扣分', () => {
    const nowMs = new Date(2026, 11, 10, 8, 30).getTime();
    const warnReport = buildWorkbenchAudit({
      nowMs,
      playbooks: [],
      skills: [],
      materials: [],
      memories: [],
      tasks: [
        { id: 't-p', title: '12-10｜行动营直播发售', state: initialTask('发售', {}) },
        { id: 't-1', title: '12-10｜1. 直播备课PPT', state: initialTask('备课', {}) },
        { id: 't-2', title: '12-10｜2. 正式直播', state: initialTask('直播', {}) },
        { id: 't-3', title: '12-10｜深度架构方案设计', state: initialTask('设计', {}) },
      ],
      taskMeta: {
        't-p': { startAt: '2026-12-10T18:00', dueDate: '2026-12-10T22:00' },
        't-1': { parentId: 't-p', startAt: '2026-12-10T18:30', dueDate: '2026-12-10T19:30' },
        't-2': { parentId: 't-p', startAt: '2026-12-10T20:00', dueDate: '2026-12-10T22:00' },
        't-3': { startAt: '2026-12-10T21:00', dueDate: '2026-12-10T23:00' },
      },
    });

    expect(warnReport.tasks.scheduleRationality?.some((x) => x.kind === 'anchor_no_buffer')).toBe(true);
    expect(warnReport.tasks.scheduleRationality?.some((x) => x.kind === 'late_heavy_work' && x.severity === 'info')).toBe(true);
    // 仅 1 条 warn（anchor_no_buffer）计入扣分 (-2)，late_heavy_work 为 info 不扣分
    const srItem = warnReport.repairProjection.items.find((i) => i.key === 'scheduleRationality');
    expect(srItem).toMatchObject({ count: 1, penaltyPoints: 2 });
    expect(warnReport.healthScore).toBeLessThan(100);

    const repairBrief = buildAuditRepairTaskInput(warnReport, { board: 'tasks' });
    expect(repairBrief.input).toContain('排期合理性预警');
    expect(repairBrief.input).toContain('缺少 1 小时缓冲');

    // 只有 info 建议（late_heavy_work）时保持 100 分不误扣分
    const infoOnlyReport = buildWorkbenchAudit({
      nowMs,
      playbooks: [],
      skills: [],
      materials: [],
      memories: [],
      tasks: [{ id: 't-late', title: '12-10｜系统架构方案设计', state: initialTask('架构', {}) }],
      taskMeta: { 't-late': { startAt: '2026-12-10T21:00', dueDate: '2026-12-10T23:00' } },
    });
    expect(infoOnlyReport.tasks.scheduleRationality).toHaveLength(1);
    expect(infoOnlyReport.tasks.scheduleRationality?.[0]?.kind).toBe('late_heavy_work');
    expect(infoOnlyReport.healthScore).toBe(100);
    expect(infoOnlyReport.totalIssues).toBe(0);
  });
});
