import { describe, expect, it } from 'vitest';
import { findDuplicates, pairKey, type DupDoc } from '@/lib/knowledge-dedupe';

const body = ['今天见了一位做中药饮片批发的老板，聊了两个小时。', '他最头疼的是老客户复购越来越慢。', '我给他的建议是先把三十个老客户重新打一遍电话。', '一周之后他告诉我回来了七单。', '所以很多时候不是没有客户，是没有回头去找。'].join('\n');
const doc = (id: string, content: string, extra: Partial<DupDoc> = {}): DupDoc => ({ id, title: id, content, category: '', path: '', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra });

describe('知识库查重', () => {
  it('内容一样（只差空格和标点）算重复，建议留已经分好类的那份', () => {
    const g = findDuplicates([doc('a', body), doc('b', body.replace(/\n/g, '  \n\n').replace(/。/g, '.'), { category: '内容素材' }), doc('c', '完全是另一件事，讲的是报价单怎么写才不会被砍价，一共三条经验。')]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ kind: 'same', keepId: 'b' });
    expect(g[0]?.ids.sort()).toEqual(['a', 'b']);
  });
  it('内容一样、都没分类时，建议留先存进来的那份', () => {
    const g = findDuplicates([doc('new', body, { createdAt: '2026-12-07T00:00:00Z' }), doc('old', body, { createdAt: '2026-03-01T00:00:00Z' })]);
    expect(g[0]?.keepId).toBe('old');
  });
  it('一份是另一份的加长版算相近，建议留更完整的那份', () => {
    const longer = `${body}\n后来他把这个动作固定成每月一次。\n三个月后复购额涨了四成。`;
    const g = findDuplicates([doc('short', body, { category: '案例' }), doc('long', longer)]);
    expect(g[0]).toMatchObject({ kind: 'similar', keepId: 'long', reason: '这份内容更完整' });
  });
  it('不相干的文件、太短的内容不算重复', () => {
    expect(findDuplicates([doc('a', body), doc('b', '另一篇讲怎么写朋友圈开头，第一句要从具体的事说起。\n第二句交代人物。\n第三句给出转折。\n第四句收住。')])).toEqual([]);
    expect(findDuplicates([doc('a', '好的'), doc('b', '好的')])).toEqual([]);
  });
  it('机主说过都留着的那一对，不再提', () => {
    expect(findDuplicates([doc('a', body), doc('b', body)], [pairKey('b', 'a')])).toEqual([]);
  });
});
