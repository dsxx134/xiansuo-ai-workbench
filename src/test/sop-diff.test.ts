import { describe, expect, it } from 'vitest';
import { diffLines, diffSteps, stepFieldChanges } from '@/lib/sop-diff';
import { diffSteps as matchDiffSteps, restoreSteps, settleSop, type DraftStep, type SopCandidate } from '@/lib/sop-match';
import { usablePairs } from '@/lib/memory-preferences';
import type { WorkflowStep } from '@/lib/workbench-engine';

const step = (id: string, title: string, detail = '', extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id, title, detail, kind: 'work', requiresConfirmation: false, pauseOnQuestion: false, needs: [], ask: '', output: '文档', outputName: '', outputPath: '', ...extra,
});

describe('SOP 版本对比', () => {
  it('标出新增、删去、改过和没变的步骤', () => {
    const v1 = [step('a', '写初稿', '写五篇'), step('b', 'AI 自审'), step('c', '手机发布', '', { kind: 'publish', requiresConfirmation: true })];
    const v2 = [step('x', '定今天发什么'), step('a', '写成稿', '写五篇\n不用感叹号'), step('c', '手机发布', '', { kind: 'publish', requiresConfirmation: true })];
    const d = diffSteps(v1, v2);
    expect([d.added, d.removed, d.changed, d.same]).toEqual([1, 1, 1, 1]);
    const changed = d.steps.find((s) => s.status === 'changed')!;
    expect(changed.changes).toEqual([{ label: '步骤名称', before: '写初稿', after: '写成稿' }]);
    expect(changed.rules).toEqual([{ type: 'same', text: '写五篇' }, { type: 'added', text: '不用感叹号' }]);
    expect(d.steps.find((s) => s.status === 'removed')!.before!.title).toBe('AI 自审');
  });

  it('两版完全一样时没有任何差异', () => {
    const v = [step('a', '写成稿', '平稳地写')];
    const d = diffSteps(v, v);
    expect([d.added, d.removed, d.changed, d.same]).toEqual([0, 0, 0, 1]);
  });

  it('绑定的写法规范换了也算差异', () => {
    const d = diffSteps([step('a', '写成稿')], [step('a', '写成稿', '', { skill: { id: '11111111-1111-4111-8111-111111111111', name: '朋友圈写法' } })]);
    expect(d.steps[0]!.changes).toEqual([{ label: '写法规范（Skill）', before: '（无）', after: '朋友圈写法' }]);
  });

  it('写作要求逐行对比：删去的行和新增的行分开标', () => {
    expect(diffLines('甲\n乙\n丙', '甲\n丁\n丙')).toEqual([
      { type: 'same', text: '甲' }, { type: 'removed', text: '乙' }, { type: 'added', text: '丁' }, { type: 'same', text: '丙' },
    ]);
  });

  it('stepFieldChanges 精准识别 executor / tools / skills / fanOut / pauseOnQuestion / requiresConfirmation 变更', () => {
    const before = step('a', '写成稿', '旧要求', {
      requiresConfirmation: false,
      pauseOnQuestion: false,
      executor: { mode: 'builtin', deviceId: '', deviceName: '', agentId: '', agentLabel: '', cwd: '', cwdMode: 'direct' },
      skills: [{ id: '11111111-1111-4111-8111-111111111111', name: '口语化' }],
      tools: [{ connectorId: 'dedao', actionId: 'recall', timing: 'before_step', inputHint: '课表' }],
    });
    const after = step('a', '写成稿', '新要求', {
      requiresConfirmation: true,
      pauseOnQuestion: true,
      executor: { mode: 'device', deviceId: 'dev-1', deviceName: 'GT开发机', agentId: 'agy-app', agentLabel: 'Antigravity', cwd: '', cwdMode: 'direct' },
      skills: [
        { id: '11111111-1111-4111-8111-111111111111', name: '口语化' },
        { id: '22222222-2222-4222-8222-222222222222', name: '报价结构' },
      ],
      tools: [{ connectorId: 'feishu', actionId: 'search', timing: 'on_demand', inputHint: '案例' }],
      fanOut: {
        enabled: true,
        targetMode: 'skill',
        targetPlaybookId: null,
        targetPlaybookTitle: '',
        targetSkills: [{ id: '22222222-2222-4222-8222-222222222222', name: '报价结构' }],
        inheritProject: true,
        inheritPriority: true,
        extractSchedule: true,
      },
    });

    const withDetail = stepFieldChanges(before, after);
    expect(withDetail.map((c) => c.label)).toEqual([
      '步骤要求',
      '做完要你确认',
      '有疑问先停下',
      '写法规范（Skill）',
      '执行设备',
      '产前外部工具',
      '子任务扇出（L1→L2）',
    ]);

    const withoutDetail = stepFieldChanges(before, after, { includeDetail: false });
    expect(withoutDetail.map((c) => c.label)).not.toContain('步骤要求');
    expect(withoutDetail).toHaveLength(6);
  });

  it('sop-match.ts 的 diffSteps 复用 stepFieldChanges 识别结构字段变化', () => {
    const base: DraftStep[] = [
      {
        title: '成稿',
        detail: '按大白话输出',
        kind: 'work',
        requiresConfirmation: false,
        pauseOnQuestion: false,
        needs: [],
        ask: '',
        output: '文档',
        outputName: '',
        outputPath: '',
        executor: { mode: 'builtin', deviceId: '', deviceName: '', agentId: '', agentLabel: '', cwd: '', cwdMode: 'direct' },
      },
    ];
    const next: DraftStep[] = [
      {
        ...base[0]!,
        requiresConfirmation: true,
        pauseOnQuestion: true,
        executor: { mode: 'device', deviceId: 'dev-1', deviceName: 'GT开发机', agentId: 'agy-app', agentLabel: 'Antigravity', cwd: '', cwdMode: 'direct' },
        tools: [{ connectorId: 'dedao', actionId: 'notes', timing: 'before_step', inputHint: '' }],
        skills: [{ id: '11111111-1111-4111-8111-111111111111', name: '大白话' }],
      },
    ];
    const diff = matchDiffSteps(base, next);
    expect(diff).toEqual({ added: [], changed: ['成稿'], removed: [] });
  });

  it('只改 goal / acceptance / executionStyle 时也能在 diffSteps 产出真实差异，且空白与默认 goal_loop 不产生误报', () => {
    const base = step('a', '写成稿', '按业务资料写');

    // 1. 只改 goal
    const goalDiff = diffSteps([base], [step('a', '写成稿', '按业务资料写', { goal: '交出可直接发的朋友圈成稿' })]);
    expect([goalDiff.added, goalDiff.removed, goalDiff.changed, goalDiff.same]).toEqual([0, 0, 1, 0]);
    expect(goalDiff.steps[0]!.changes).toEqual([
      { label: '目标', before: '（无）', after: '交出可直接发的朋友圈成稿' },
    ]);

    // goal 首尾空白一致不误报
    const goalSame = diffSteps(
      [step('a', '写成稿', '按业务资料写', { goal: '  交出成稿 ' })],
      [step('a', '写成稿', '按业务资料写', { goal: '交出成稿' })],
    );
    expect(goalSame.steps[0]!.status).toBe('same');

    // 2. 只改 acceptance（去前后空格与空项归一化）
    const accDiff = diffSteps(
      [step('a', '写成稿', '按业务资料写', { acceptance: ['首行直出正文'] })],
      [step('a', '写成稿', '按业务资料写', { acceptance: ['  首行直出正文 ', '不编造价格'] })],
    );
    expect([accDiff.added, accDiff.removed, accDiff.changed, accDiff.same]).toEqual([0, 0, 1, 0]);
    expect(accDiff.steps[0]!.changes).toEqual([
      { label: '验收标准', before: '首行直出正文', after: '首行直出正文；不编造价格' },
    ]);

    const accSame = diffSteps(
      [step('a', '写成稿', '按业务资料写', { acceptance: [' 首行直出正文 ', ''] })],
      [step('a', '写成稿', '按业务资料写', { acceptance: ['首行直出正文'] })],
    );
    expect(accSame.steps[0]!.status).toBe('same');

    // 3. 只改 executionStyle（undefined 等价于默认 goal_loop）
    const styleSame = diffSteps([base], [step('a', '写成稿', '按业务资料写', { executionStyle: 'goal_loop' })]);
    expect(styleSame.steps[0]!.status).toBe('same');

    const styleDiff = diffSteps([base], [step('a', '写成稿', '按业务资料写', { executionStyle: 'strict_checklist' })]);
    expect([styleDiff.added, styleDiff.removed, styleDiff.changed, styleDiff.same]).toEqual([0, 0, 1, 0]);
    expect(styleDiff.steps[0]!.changes).toEqual([
      { label: '执行方式', before: '目标自主循环', after: '严格清单核对' },
    ]);
  });

  it('sop-match 的 restoreSteps 在模型省略 goal / acceptance / executionStyle 时保留原步骤配置，显式改动时识别差异', () => {
    const richBefore: DraftStep = {
      title: '核对报价与回款',
      detail: '逐笔核对收款与合同',
      goal: '输出无差异的对账核验表',
      acceptance: ['每笔收款匹配合同编号', '汇总金额与银行回单一致'],
      executionStyle: 'strict_checklist',
      kind: 'work',
      requiresConfirmation: true,
      pauseOnQuestion: false,
      needs: ['client'],
      ask: '',
      output: '表格',
      outputName: '对账核验表',
      outputPath: '客户资料/对账',
    };

    // 模型交回同名步骤但省略 goal / acceptance / executionStyle：应无损保留且不误报改动
    const omittedAfter: DraftStep = {
      title: '核对报价与回款',
      detail: '逐笔核对收款与合同',
      kind: 'work',
      requiresConfirmation: true,
      pauseOnQuestion: false,
      needs: ['client'],
      ask: '',
      output: '表格',
      outputName: '对账核验表',
      outputPath: '客户资料/对账',
    };
    const restored = restoreSteps([richBefore], [omittedAfter]);
    expect(restored[0]!.goal).toBe('输出无差异的对账核验表');
    expect(restored[0]!.acceptance).toEqual(['每笔收款匹配合同编号', '汇总金额与银行回单一致']);
    expect(restored[0]!.executionStyle).toBe('strict_checklist');
    expect(matchDiffSteps([richBefore], [omittedAfter])).toEqual({ added: [], changed: [], removed: [] });

    // 新增一步时 settleSop 仍完整保留原有同名步骤的 goal / acceptance / executionStyle
    const candidate: SopCandidate = {
      id: 'builtin:reconcile',
      uuid: null,
      title: '财务对账',
      version: 1,
      steps: [{ ...richBefore, id: 's1' }],
      basis: '参考草稿',
    };
    const settled = settleSop(
      {
        playbook: candidate.id,
        adapt: true,
        sop_why: '补一步汇总异常项',
        steps: [omittedAfter, { ...omittedAfter, title: '汇总异常项', detail: '列出差异明细' }],
      },
      [candidate],
    );
    expect(settled.adapted).toBe(true);
    expect(settled.steps[0]).toMatchObject({
      title: '核对报价与回款',
      goal: '输出无差异的对账核验表',
      acceptance: ['每笔收款匹配合同编号', '汇总金额与银行回单一致'],
      executionStyle: 'strict_checklist',
    });

    // 模型显式改了 goal / acceptance / executionStyle：保留新值并计入 changed
    const modifiedAfter: DraftStep = {
      ...omittedAfter,
      goal: '输出异常差异摘要',
      acceptance: ['标出超过 100 元的差异项'],
      executionStyle: 'goal_loop',
    };
    const restoredMod = restoreSteps([richBefore], [modifiedAfter]);
    expect(restoredMod[0]!.goal).toBe('输出异常差异摘要');
    expect(restoredMod[0]!.acceptance).toEqual(['标出超过 100 元的差异项']);
    expect(restoredMod[0]!.executionStyle).toBe('goal_loop');
    expect(matchDiffSteps([richBefore], [modifiedAfter])).toEqual({ added: [], changed: ['核对报价与回款'], removed: [] });
  });
});

describe('提交原稿和修改稿', () => {
  it('没改动或缺一边的组不送去提炼', () => {
    expect(usablePairs([
      { before: ' 原稿一 ', after: '修改稿一' },
      { before: '一样', after: '一样 ' },
      { before: '', after: '只有修改稿' },
    ])).toEqual([{ before: '原稿一', after: '修改稿一' }]);
  });
});
