import { describe, expect, it } from 'vitest';
import { diffLines, diffSteps } from '@/lib/sop-diff';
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
