import { describe, expect, it } from 'vitest';
import { appendToSkill, fallbackItem, isStale, recordUse, usesByTask, settleTarget, tuneOutputSchema, tuneStage, tuningInbox, tuningOfTask } from '@/lib/tuning';

const row = (o: Partial<{ id: string; status: string; target: string; task_id: string | null }>) => ({ id: 'a', status: 'pending', target: 'preference', task_id: 't1', playbook_id: null, updated_at: '', ...o });

describe('调优去向', () => {
  it('没有对应 SOP 或 Skill 时退回写作偏好，不丢意见', () => {
    expect(settleTarget({ target: 'sop', ref_name: '' }, { playbook: false, skills: [] })).toEqual({ target: 'preference', ref: '' });
    expect(settleTarget({ target: 'skill', ref_name: '不存在' }, { playbook: true, skills: [] })).toEqual({ target: 'preference', ref: '' });
  });
  it('Skill 按名字对上账号里的那一个', () => {
    const skills = [{ id: 's1', name: '朋友圈写法' }, { id: 's2', name: '小红书' }];
    expect(settleTarget({ target: 'skill', ref_name: '朋友圈写法' }, { playbook: true, skills })).toEqual({ target: 'skill', ref: 's1' });
    expect(settleTarget({ target: 'skill', ref_name: '朋友圈' }, { playbook: true, skills })).toEqual({ target: 'skill', ref: 's1' });
  });
  it('模型把去向写错时当写作偏好', () => {
    const out = tuneOutputSchema.parse({ kind: 'x', reply: '', items: [{ rule: '开头先说痛点', target: '别的' }] });
    expect(out.kind).toBe('opinion');
    expect(out.items[0]?.target).toBe('preference');
  });
  it('模型没给提议时，原话照样记下来', () => {
    const it0 = fallbackItem('  语气再平一点  ');
    expect(it0.rule).toBe('语气再平一点');
    expect(it0.said).toBe('语气再平一点');
    expect(it0.target).toBe('preference');
  });
});

describe('调优清单', () => {
  it('任务名下不显示不要了的；板块收件箱只留还没写进去的', () => {
    const rows = [row({ id: '1' }), row({ id: '2', status: 'dismissed' }), row({ id: '3', target: 'sop', status: 'confirmed' }), row({ id: '4', target: 'sop', status: 'adopted' }), row({ id: '5', target: 'sop', task_id: null })];
    expect(tuningOfTask(rows, 't1').map((r) => r.id)).toEqual(['1', '3', '4']);
    expect(tuningInbox(rows, 'sop').map((r) => r.id)).toEqual(['3']);
  });
  it('状态用大白话', () => {
    expect(tuneStage('pending')).toBe('等你看');
    expect(tuneStage('adopted')).toBe('已写进去');
  });
});

describe('写进 Skill', () => {
  it('追加到「调优补充」，同一句不重复加', () => {
    const a = appendToSkill('# 写法\n正文', '开头先说痛点');
    expect(a.changed).toBe(true);
    expect(a.content).toContain('## 调优补充\n- 开头先说痛点');
    const b = appendToSkill(a.content, '结尾给一个行动');
    expect(b.content.match(/## 调优补充/g)?.length).toBe(1);
    expect(appendToSkill(b.content, '开头先说痛点').changed).toBe(false);
  });
});

describe('规则用在了哪几件事里', () => {
  const use = (taskId: string, stepId: string, at: string) => ({ taskId, taskTitle: `事${taskId}`, stepId, stepTitle: `步${stepId}`, at });
  it('同一件事同一步只记一次，最多留最近 20 处', () => {
    let list = recordUse([], use('t1', 's1', '2026-12-01'));
    list = recordUse(list, use('t1', 's1', '2026-12-02'));
    expect(list).toHaveLength(1);
    expect(list[0]?.at).toBe('2026-12-02');
    for (let i = 0; i < 30; i++) list = recordUse(list, use(`x${i}`, 's', `2026-12-03T00:00:${String(i).padStart(2, '0')}`));
    expect(list).toHaveLength(20);
    expect(list.at(-1)?.taskId).toBe('x29');
  });
  it('记坏了的数据当作没用过，不报错', () => { expect(recordUse('乱写', use('t', 's', 'a'))).toHaveLength(1); });
  it('展示时同一件事并成一行', () => {
    const rows = usesByTask([use('t1', 'a', '1'), use('t1', 'b', '3'), use('t2', 'a', '2')]);
    expect(rows.map((r) => r.taskId)).toEqual(['t1', 't2']);
    expect(rows[0]?.steps).toEqual(['步a', '步b']);
  });
  it('生效 30 天一次没用上才提示可以清理；用过的、没生效的不提示', () => {
    const now = Date.parse('2026-12-08T00:00:00Z');
    const base = { status: 'confirmed', enabled: true, used_in: [], confirmed_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' };
    expect(isStale(base, now)).toBe(true);
    expect(isStale({ ...base, confirmed_at: '2026-12-01T00:00:00Z' }, now)).toBe(false);
    expect(isStale({ ...base, used_in: [use('t', 's', 'a')] }, now)).toBe(false);
    expect(isStale({ ...base, status: 'pending' }, now)).toBe(false);
  });
});
