import { describe, expect, it } from 'vitest';
import { answerKey, answerRemarks, composeAnswers, prefill, questionCount } from '@/lib/answers';

const groups = [{ from: '', questions: ['成交数是多少？', '要不要提价格？'] }, { from: '定选题方向', questions: ['配图用哪张？'] }];

describe('逐条回答 AI 的问题', () => {
  it('只带答了的几条，没答的不出现', () => {
    const text = composeAnswers(groups, { [answerKey(0, 1)]: ' 不提 ', [answerKey(1, 0)]: '第二张' }, '');
    expect(text).toBe('我的回答：\n1. 要不要提价格？ → 不提\n2. （定选题方向）配图用哪张？ → 第二张');
    expect(text).not.toContain('成交数');
  });
  it('另外补充的话接在回答后面；都没写就是空', () => {
    expect(composeAnswers(groups, { [answerKey(0, 0)]: '12 单' }, '语气轻一点')).toBe('我的回答：\n1. 成交数是多少？ → 12 单\n\n语气轻一点');
    expect(composeAnswers(groups, {}, '  ')).toBe('');
  });
  it('超长会截到上限以内，问题总数按组相加', () => {
    expect(composeAnswers(groups, { [answerKey(0, 0)]: 'x'.repeat(3000) }, '').length).toBe(2000);
    expect(questionCount(groups)).toBe(3);
  });
  it('资料里已有答案的先填在回答框里；提交时每条都记下回答的是哪个问题', () => {
    const g = [{ from: '', stepId: 'material', questions: ['报名口径是什么？', '名额多少？'], settled: { '0': { answer: '老学员免费、新学员 50 元', from: 'material' as const, quote: '近期已明确老学员免费、新学员 50 元的报名口径', title: '产品介绍' } } }];
    expect(prefill(g)).toEqual({ '0-0': '老学员免费、新学员 50 元' });
    const remarks = answerRemarks(g, { '0-0': '老学员免费、新学员 50 元', '0-1': '' }, '语气轻一点', { stepId: 'material', extraKind: 'redo', mats: { '0-1': ['11111111-1111-4111-8111-111111111111'] } });
    expect(remarks.map((r) => [r.kind, r.asked, r.said])).toEqual([['answer', '报名口径是什么？', '老学员免费、新学员 50 元'], ['answer', '名额多少？', '见我附上的资料'], ['redo', '', '语气轻一点']]);
    expect(remarks[0]?.about.excerpt).toContain('按资料《产品介绍》');
    expect(composeAnswers(g, {}, '', 2000, { '0-1': true })).toBe('我的回答：\n1. 名额多少？ → 见我附上的资料');
  });
});
