import { describe, expect, it } from 'vitest';
import { activeMemoriesForRun, buildPositiveEvidence, collectPreferenceEvidence, memoryExemplar, memorySignal, mergePreferenceIntoSteps } from '@/lib/memory-preferences';
import { initialTask, type WorkflowStep } from '@/lib/workbench-engine';

const NOW = new Date('2026-12-07T04:00:00.000Z');

describe('记忆与偏好库核心规则', () => {
  it('汇总近 7 天真实成果改稿、补充意见与改稿台账，并排除示例任务与超期记录', () => {
    const real = initialTask('朋友圈日更', { playbookId: 'pb-1', playbookTitle: '朋友圈日更' });
    real.outputs = [{
      stepId: 's2', title: '五篇初稿', summary: '', content: '', questions: [], edited: true,
      items: [{ id: 'i1', title: '第 1 篇', body: '昨晚林总发来语音说省心', original: '你有没有发现工具很多？', edited: true, ok: true }],
    }];
    real.supplements = ['开头别用反问句'];

    const sample = initialTask('示例任务', { sample: true, playbookId: 'pb-1' });
    sample.supplements = ['示例里的意见不应被汇总'];

    const old = initialTask('两周前的任务', { playbookId: 'pb-1' });
    old.supplements = ['超期意见不应进入近 7 天窗口'];

    const res = collectPreferenceEvidence({
      tasks: [
        { id: 't1', title: '12-06 朋友圈', updated_at: '2026-12-06T08:00:00.000Z', state: real },
        { id: 't2', title: '示例', updated_at: '2026-12-06T08:00:00.000Z', state: sample },
        { id: 't3', title: '旧任务', updated_at: '2026-11-15T08:00:00.000Z', state: old },
      ],
      materials: [
        { id: 'm1', kind: 'knowledge', category: '内容素材/朋友圈/改稿台账', title: '2026-12-06-改稿差异台账', path: '台账.md', content: '删去赋能闭环等词', updated_at: '2026-12-06T12:00:00.000Z' },
        { id: 'm2', kind: 'business', category: '产品', title: '产品介绍', path: '', content: '无关业务资料', updated_at: '2026-12-06T12:00:00.000Z' },
      ],
      playbookId: 'pb-1',
      sopOutputPaths: ['内容素材/朋友圈/改稿台账'],
      windowDays: 7,
      now: NOW,
    });

    expect(res.stats).toEqual({ taskCount: 1, editCount: 1, noteCount: 1, ledgerCount: 1 });
    expect(res.evidence).toHaveLength(3);
    expect(res.evidence.map((e) => e.sourceType)).toEqual(['result_edit', 'decision_note', 'ledger_file']);
  });

  it('只有已确认且启用中的偏好才会进入 AI 执行上下文，待确认和已忽略绝不生效', () => {
    const out = activeMemoriesForRun([
      { playbook_id: null, category: '口径边界', rule: '不承诺具体数字', status: 'confirmed', enabled: true },
      { playbook_id: 'pb-1', category: '表达语气', rule: '开头不用反问', status: 'adopted', enabled: true },
      { playbook_id: 'pb-1', category: '禁词避坑', rule: '待确认的建议', status: 'pending', enabled: true },
      { playbook_id: 'pb-1', category: '禁词避坑', rule: '已暂停的偏好', status: 'confirmed', enabled: false },
      { playbook_id: 'pb-1', category: '配图排版', rule: '已忽略的建议', status: 'dismissed', enabled: true },
      { playbook_id: 'pb-2', category: '表达语气', rule: '其他 SOP 专属', status: 'confirmed', enabled: true },
    ], 'pb-1');

    expect(out.map((x) => x.偏好要求)).toEqual(['不承诺具体数字', '开头不用反问']);
  });

  it('将偏好写入 SOP 步骤时保留原要求并自动去重', () => {
    const steps: WorkflowStep[] = [
      { id: 's1', title: '整理素材', detail: '先核对素材', kind: 'work', requiresConfirmation: false, pauseOnQuestion: true, needs: [], output: '文档', ask: '', outputName: '', outputPath: '' },
      { id: 's2', title: '去 AI 味与终审', detail: '逐篇检查语气', kind: 'work', requiresConfirmation: true, pauseOnQuestion: false, needs: [], output: '内容', ask: '', outputName: '', outputPath: '' },
    ];
    const first = mergePreferenceIntoSteps(steps, 's2', '去 AI 味与终审', '开头不用反问句');
    expect(first.changed).toBe(true);
    expect(first.steps[1]?.detail).toContain('逐篇检查语气');
    expect(first.steps[1]?.detail).toContain('【已确认偏好】\n- 开头不用反问句');

    const second = mergePreferenceIntoSteps(first.steps, 's2', '去 AI 味与终审', '开头不用反问句！');
    expect(second.changed).toBe(false);
  });

  it('正向保留规则与标杆样张注入受 pending 门禁保护且最多带 3 条样张片段', () => {
    const ev1 = buildPositiveEvidence({ exemplarRef: 'task:1', exemplarSnippet: '样张片段一：先讲真痛点再讲做法', title: '朋友圈首条', date: '2026-12-08' });
    const ev2 = buildPositiveEvidence({ exemplarRef: 'task:2', exemplarSnippet: '样张片段二：短句拆行像聊天', title: '周三生活圈' });
    const ev3 = buildPositiveEvidence({ exemplarRef: 'task:3', exemplarSnippet: '样张片段三：收尾给具体小动作', title: '产品圈' });
    const ev4 = buildPositiveEvidence({ exemplarRef: 'task:4', exemplarSnippet: '样张片段四：超额条数只留规则不塞正文', title: '成交圈' });

    expect(memorySignal(ev1)).toBe('positive');
    expect(memoryExemplar(ev1)?.snippet).toContain('样张片段一');
    expect(memorySignal([])).toBe('negative');

    const active = activeMemoriesForRun([
      { playbook_id: null, category: '表达语气', rule: '待审核的正向样张不得进入', status: 'pending', enabled: true, evidence: ev1 },
      { playbook_id: null, category: '表达语气', rule: '正向一', status: 'confirmed', enabled: true, evidence: ev1 },
      { playbook_id: 'pb-1', category: '结构节奏', rule: '正向二', status: 'adopted', enabled: true, evidence: ev2 },
      { playbook_id: null, category: '表达语气', rule: '正向三', status: 'confirmed', enabled: true, evidence: ev3 },
      { playbook_id: null, category: '表达语气', rule: '正向四', status: 'confirmed', enabled: true, evidence: ev4 },
      { playbook_id: null, category: '禁词避坑', rule: '避坑一：禁用赋能闭环', status: 'confirmed', enabled: true, evidence: [] },
    ], 'pb-1');

    expect(active.map((x) => x.偏好要求)).toEqual(['正向一', '正向二', '正向三', '正向四', '避坑一：禁用赋能闭环']);
    expect(active[0]?.信号).toBe('正向保留');
    expect(active[4]?.信号).toBe('避坑纠偏');
    expect(active.filter((x) => x.标杆样张)).toHaveLength(3);
    expect(active[3]?.标杆样张).toBeUndefined();
  });
});