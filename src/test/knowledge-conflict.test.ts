import { describe, expect, it } from 'vitest';
import { acceptFound, addMutedPair, conflictExcerpt, conflictPairKey, CONFLICT_EXCERPT, openConflicts, pendingDocs, pruneConflicts, relatedDocs, removeMutedPair, rulingsFor, settleConflict, type ConflictDoc } from '@/lib/knowledge-conflict';

const doc = (id: string, title: string, content: string, o: Partial<ConflictDoc> = {}): ConflictDoc => ({ id, title, content, updatedAt: '2026-12-01T00:00:00Z', kind: 'knowledge', source: '', ...o });
const price1 = doc('a', '私教课介绍', '我们的一对一私教课每个月收费 3980 元，包含四次直播答疑和一次作业批改，适合刚起步的一人公司老板。');
const price2 = doc('b', '报价口径', '一对一私教课统一报价 2980 元每月，包含四次直播答疑，不单独议价，适合刚起步的一人公司老板。');
const other = doc('c', '茶叶冲泡方法', '白桃乌龙建议用八十五度的水冲泡三十秒，第二泡可以延长到四十五秒，冷泡需要放冰箱四个小时以上。');
const found = { a: 1, b: 2, topic: '私教课价格', a_quote: '每个月收费 3980 元', b_quote: '统一报价 2980 元每月', why: '两份写的月费不一样' };

describe('知识库冲突', () => {
  it('只查没查过或改过的知识库和业务资料；客户资料和任务成果不查', () => {
    const client = doc('d', '王总', price1.content, { kind: 'client' });
    const result = doc('e', '成稿', price1.content, { source: '任务成果：朋友圈' });
    expect(pendingDocs([price1, price2, client, result], { a: price1.updatedAt }).map((d) => d.id)).toEqual(['b']);
    expect(pendingDocs([price1], { a: '2026-11-01T00:00:00Z' }).map((d) => d.id)).toEqual(['a']);
  });
  it('只和讲同一类事的资料比', () => {
    expect(relatedDocs(price1, [price1, price2, other]).map((d) => d.id)).toEqual(['b']);
  });
  it('引的原话必须真的在资料里才算冲突；同一处不重复提', () => {
    const got = acceptFound([found], [price1, price2], [], 'now');
    expect(got).toHaveLength(1); expect(got[0]).toMatchObject({ status: 'open', topic: '私教课价格', a: { id: 'a' }, b: { id: 'b' } });
    expect(acceptFound([{ ...found, a_quote: '每个月收费 9999 元' }], [price1, price2], [], 'now')).toEqual([]);
    expect(acceptFound([{ ...found, b: 1 }], [price1, price2], [], 'now')).toEqual([]);
    expect(acceptFound([{ ...found, topic: '换个名字' }], [price1, price2], got, 'now')).toEqual([]);
  });
  it('机主说不算冲突之后不再提；改掉资料里的那句话，没对齐的冲突自动消失', () => {
    const got = acceptFound([found], [price1, price2], [], 'now');
    const ignored = settleConflict(got, got[0]!.id, 'both', '一个是老价', 'later');
    expect(openConflicts(ignored)).toEqual([]);
    expect(acceptFound([found], [price1, price2], ignored, 'now')).toEqual([]);
    const fixed = { ...price2, content: price2.content.replace('2980', '3980') };
    expect(pruneConflicts(got, [price1, fixed])).toEqual([]);
    expect(pruneConflicts(got, [price1])).toEqual([]);
    expect(pruneConflicts(got, [price1, price2])).toHaveLength(1);
  });
  it('对齐后写稿带上机主定的口径；没对齐的标出来不让 AI 自己挑', () => {
    const got = acceptFound([found], [price1, price2], [], 'now');
    expect(rulingsFor(got, ['a']).open[0]).toContain('老板还没定以哪个为准');
    const done = settleConflict(got, got[0]!.id, 'b', '', 'later');
    const r = rulingsFor(done, ['a']);
    expect(r.open).toEqual([]); expect(r.settled[0]).toContain('以《报价口径》的「统一报价 2980 元每月」为准');
    expect(rulingsFor(done, ['c'])).toEqual({ settled: [], open: [] });
    expect(() => settleConflict(got, 'nope', 'a', '', 'x')).toThrow();
  });
  it('长资料不只看开头：全文里和对方讲同一件事的那一段也给 AI 看；引的原话在全文里就算数', () => {
    const filler = '今天天气晴朗适合出门散步顺便买菜做饭洗衣打扫房间整理书架。'.repeat(200);
    const long = doc('L', '产品手册', `${filler}一对一私教课每个月收费 3980 元，包含四次直播答疑。${filler}`);
    expect(long.content.length).toBeGreaterThan(CONFLICT_EXCERPT * 2);
    const shown = conflictExcerpt(long, [long, price2]);
    expect(shown).toContain('每个月收费 3980 元');
    expect(shown.length).toBeLessThanOrEqual(CONFLICT_EXCERPT + 20);
    expect(conflictExcerpt(price1, [price2])).toBe(price1.content);
    expect(acceptFound([found], [long, price2], [], 'now')).toHaveLength(1);
  });
  it('忽略与「这两份以后不再提醒」生效，不再重复报，且可撤销', () => {
    const got = acceptFound([found], [price1, price2], [], 'now');
    const ignored = settleConflict(got, got[0]!.id, 'ignore', '', 'later');
    expect(openConflicts(ignored)).toEqual([]);
    expect(ignored[0]?.note).toBe('已忽略');
    expect(acceptFound([found], [price1, price2], ignored, 'now')).toEqual([]);

    const muted = settleConflict(got, got[0]!.id, 'mute_pair', '', 'later');
    const mutedPairs = addMutedPair([], got[0]!);
    expect(openConflicts(muted)).toEqual([]);
    expect(relatedDocs(price1, [price1, price2, other], undefined, mutedPairs)).toEqual([]);
    expect(acceptFound([found], [price1, price2], [], 'now', mutedPairs)).toEqual([]);

    const restored = removeMutedPair(mutedPairs, conflictPairKey(got[0]!));
    expect(relatedDocs(price1, [price1, price2, other], undefined, restored).map((d) => d.id)).toEqual(['b']);
  });
});
