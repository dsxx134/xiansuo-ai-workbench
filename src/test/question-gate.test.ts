import { describe, expect, it } from 'vitest';
import { acceptGate, bestWindows, isHedge, reuseAnswers, similarity } from '@/lib/question-gate';
import { answeredBefore, backfillRemarks, chainParent, threadOf, threadsOfTask, type Remark } from '@/lib/remark-graph';

const doc = { id: 'd1', title: '02_产品介绍', content: `${'铺垫的话。'.repeat(400)}首期于 2030 年 3 月 1 日小范围开测。近期已明确老学员免费、新学员 50 元的报名口径。具体日程与权益以当期正式通知为准。` };
const q1 = '这次预热就是 3 月 1 日首期开测那场吗？报名口径按老学员免费、新学员 50 元，还是统一写免费？';

describe('提问之前先过关', () => {
  it('资料全文里写明的算已有答案，哪怕在很靠后的位置', () => {
    const windows = bestWindows(q1, doc.content);
    expect(windows.join('')).toContain('老学员免费、新学员 50 元');
    const got = acceptGate([{ q: 1, doc: 1, quote: '近期已明确老学员免费、新学员 50 元的报名口径', answer: '老学员免费、新学员 50 元' }], [q1], [doc]);
    expect(got[0]).toMatchObject({ from: 'material', materialId: 'd1', answer: '老学员免费、新学员 50 元' });
  });
  it('引的话不在资料里、或资料自己说还没定，都不算答案，照常问', () => {
    expect(acceptGate([{ q: 1, doc: 1, quote: '名额限 30 人，小范围内测', answer: '30 人' }], [q1], [doc])).toEqual({});
    expect(acceptGate([{ q: 1, doc: 1, quote: '具体日程与权益以当期正式通知为准', answer: '以通知为准' }], ['有没有正式日程？'], [doc])).toEqual({});
    expect(isHedge('价格待定')).toBe(true);
    expect(acceptGate([{ q: 1, doc: 3, quote: '近期已明确老学员免费', answer: 'x' }], [q1], [doc])).toEqual({});
  });
  it('以前答过的同一个问题带出上次的回答，不相干的问题不带', () => {
    const past = [{ id: 'r1', asked: '报名口径按老学员免费、新学员 50 元，还是统一写免费？', said: '老学员免费，新学员 50' }];
    const got = reuseAnswers(['报名口径是老学员免费、新学员 50 元还是统一免费？', '配图用哪一张？'], past);
    expect(got[0]).toMatchObject({ from: 'said', remarkId: 'r1', answer: '老学员免费，新学员 50' });
    expect(got[1]).toBeUndefined();
    expect(similarity('配图用哪一张？', past[0]!.asked)).toBeLessThan(0.3);
    expect(reuseAnswers(['报名口径是老学员免费、新学员 50 元还是统一免费？'], past, { 0: { answer: 'a', from: 'material', quote: 'q' } })).toEqual({});
  });
});

const r = (id: string, step: string, at: string, parent: string | null, extra: Partial<Remark> = {}): Remark => ({ id, task_id: 't', step_id: step, step_title: step, kind: 'redo', said: id, asked: '', parent_id: parent, status: 'raw', created_at: at, ...extra });

describe('每句话的前后关联', () => {
  const all = [r('a', 'final', '2026-12-08T10:30:00Z', null), r('b', 'final', '2026-12-08T10:32:00Z', 'a'), r('c', 'final', '2026-12-08T10:39:00Z', 'b'), r('x', 'material', '2026-12-08T10:05:00Z', null)];
  it('新说的一句接在同一步最近那一句后面，别的步骤不串', () => {
    expect(chainParent(all, 'final')).toBe('c');
    expect(chainParent(all, 'material')).toBe('x');
    expect(chainParent(all, 'publish')).toBeNull();
  });
  it('从任何一句都能找回整条线，按时间排', () => {
    expect(threadOf(all, 'b').map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(threadOf(all, 'x').map((x) => x.id)).toEqual(['x']);
    expect(threadsOfTask(all).map((g) => [g.stepId, g.lines.length])).toEqual([['material', 1], ['final', 3]]);
  });
  it('回答过的问题只留带问题的回答，同一个问题留最新一次', () => {
    const list = [r('1', 's', '2026-12-01T00:00:00Z', null, { kind: 'answer', asked: '名额多少？', said: '30' }), r('2', 's', '2026-12-02T00:00:00Z', null, { kind: 'answer', asked: '名额多少？', said: '50' }), r('3', 's', '2026-12-03T00:00:00Z', null, { kind: 'redo', said: '短一点' })];
    expect(answeredBefore(list)).toEqual([{ id: '2', asked: '名额多少？', said: '50', taskId: 't' }]);
  });
});

describe('旧任务的补充回填', () => {
  const steps = [{ id: 's1', title: '写成稿' }, { id: 's2', title: '定选题' }];
  it('关于某一步的归到那一步，其余算整件事的；只回填原话', () => {
    const got = backfillRemarks({ answer: '先做朋友圈', supplements: ['关于「写成稿」：语气再平一点', '多放两个案例', '关于「不存在的步骤」：照旧'], steps }, []);
    expect(got).toEqual([
      { kind: 'answer', said: '先做朋友圈', stepId: '' },
      { kind: 'redo', said: '语气再平一点', stepId: 's1' },
      { kind: 'supplement', said: '多放两个案例', stepId: '' },
      { kind: 'supplement', said: '关于「不存在的步骤」：照旧', stepId: '' },
    ]);
  });
  it('已经记过的不重复补（含逐条回答被合成一段的情况），重复运行不再新增', () => {
    const state = { answer: null, supplements: ['关于「写成稿」：我的回答：\n1. 报名口径是什么 → 老学员免费', '语气再平一点', '语气再平一点'], steps };
    const first = backfillRemarks(state, ['老学员免费，新学员 50']);
    expect(first.map((r) => r.said)).toEqual(['我的回答：\n1. 报名口径是什么 → 老学员免费', '语气再平一点']);
    expect(backfillRemarks(state, ['老学员免费', ...first.map((r) => r.said)])).toEqual([]);
    expect(backfillRemarks(state, ['老学员免费']).map((r) => r.said)).toEqual(['语气再平一点']);
  });
});
