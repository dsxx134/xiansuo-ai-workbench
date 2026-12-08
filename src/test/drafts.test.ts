import { describe, expect, it } from 'vitest';
import { DRAFT_MAX, draftId, dropDraft, parseDrafts, putDraft, takeDraft } from '@/lib/drafts';

const now = 1_800_000_000_000;
describe('填到一半自动保存', () => {
  it('存了就能取回，按「哪件事的哪张卡」分开；提交后清掉', () => {
    let s = putDraft({}, draftId('t1', 'confirm-final'), { note: '短一点', answers: { '0-0': '12 单' } }, now).store;
    s = putDraft(s, draftId('t1', 'chat'), { msg: '以后都这样' }, now).store;
    expect(takeDraft(s, 't1:confirm-final', now)).toEqual({ note: '短一点', answers: { '0-0': '12 单' } });
    expect(takeDraft(parseDrafts(JSON.stringify(s)), 't1:chat', now)).toEqual({ msg: '以后都这样' });
    expect(takeDraft(dropDraft(s, 't1:chat'), 't1:chat', now)).toBeUndefined();
  });
  it('清空了内容等于没有草稿；过期和超出份数的旧草稿不留', () => {
    let s = putDraft({}, 'a', { note: 'x' }, now).store;
    s = putDraft(s, 'a', { note: '', answers: {}, materialIds: [] }, now).store;
    expect(s['a']).toBeUndefined();
    s = putDraft({}, 'old', { note: 'x' }, now - 15 * 86_400_000).store;
    expect(takeDraft(s, 'old', now)).toBeUndefined();
    let many = {};
    for (let i = 0; i < DRAFT_MAX + 5; i += 1) many = putDraft(many, `k${i}`, { note: 'x' }, now + i).store;
    expect(Object.keys(many).length).toBe(DRAFT_MAX);
    expect(takeDraft(many, 'k0', now + 100)).toBeUndefined();
  });
  it('图片太大存不下时只留文字和引用', () => {
    const big = { note: '留着', images: [{ name: 'a', dataUrl: 'x'.repeat(500_000) }] };
    const r = putDraft({}, 'k', big, now, (v) => ({ ...(v as object), images: [] }));
    expect(r.trimmed).toBe(true);
    expect(takeDraft(r.store, 'k', now)).toEqual({ note: '留着', images: [] });
    expect(parseDrafts('坏的')).toEqual({});
  });
});
