import { describe, expect, it } from 'vitest';
import { HUMAN_TEXT, copyableDeliverableText, deliverableOf, isHumanKind, partitionDeliverableNotes, splitDeliverable } from '@/lib/human-step';
import type { StepOutput } from '@/lib/workbench-engine';

const out = (stepId: string, held = false): StepOutput => ({ stepId, title: stepId, summary: '', content: stepId, questions: [], edited: false, items: [], ...(held ? { held } : {}) });

describe('轮到机主本人去做的步骤', () => {
  it('只有发布、联系客户、花钱这三类算', () => {
    expect(['publish', 'contact', 'spend'].every(isHumanKind)).toBe(true);
    expect(isHumanKind('work')).toBe(false);
  });

  it('按钮说清楚做完了什么', () => {
    expect(HUMAN_TEXT.publish.done).toBe('我已发完，继续下一步');
    expect(HUMAN_TEXT.contact.done).toBe('我已联系，继续下一步');
    expect(HUMAN_TEXT.spend.done).toBe('我已付款，继续下一步');
  });

  it('成品取前面离得最近、已确认的那份成果，不取先占位的和后面的', () => {
    const steps = [{ id: 'a', status: 'done' }, { id: 'b', status: 'done' }, { id: 'c', status: 'done' }, { id: 'pub', status: 'doing' }, { id: 'z', status: 'todo' }];
    expect(deliverableOf(steps, [out('a'), out('b'), out('c')], 'pub')?.step.id).toBe('c');
    expect(deliverableOf(steps, [out('a'), out('b'), out('c', true)], 'pub')?.step.id).toBe('b');
    expect(deliverableOf(steps, [out('z')], 'pub')).toBeNull();
  });

  it('前面有「内容」类成稿时优先给成稿，而不是它后面的说明文档', () => {
    const steps = [{ id: 'a', status: 'done', output: '文档' }, { id: 'copy', status: 'done', output: '内容' }, { id: 'pics', status: 'done', output: '文档' }, { id: 'pub', status: 'doing', output: '文档' }];
    expect(deliverableOf(steps, [out('a'), out('copy'), out('pics')], 'pub')?.step.id).toBe('copy');
  });

  it('分隔线以上是可直接用的正文，以下按「标签：」拆成附注，长的收起', () => {
    const long = '改'.repeat(130);
    const r = splitDeliverable(`第一句。\n第二句。\n\n\n---\n配图建议：一张聊天截图\n预审改动：${long}`);
    expect(r.text).toBe('第一句。\n第二句。');
    expect(r.notes).toEqual([{ label: '配图建议', text: '一张聊天截图', long: false }, { label: '预审改动', text: long, long: true }]);
  });

  it('没有分隔线时整段都是正文', () => {
    expect(splitDeliverable('只有正文\n第二行')).toEqual({ text: '只有正文\n第二行', notes: [] });
    expect(splitDeliverable('---\n只有附注').text).toBe('---\n只有附注');
  });

  it('建议发布时间与配图建议常驻展示，写法、口径核对与超长说明归入折叠区', () => {
    const notes = [
      { label: '建议发布时间', text: '今晚 22:00', long: false },
      { label: '配图建议', text: '书桌一角随手拍', long: false },
      { label: '写法', text: '生活圈｜状态感悟起手', long: false },
      { label: '口径核对', text: '无价格承诺', long: false },
      { label: '备注说明', text: '详'.repeat(130), long: true },
    ];
    const { visible, folded } = partitionDeliverableNotes(notes);
    expect(visible.map((n) => n.label)).toEqual(['建议发布时间', '配图建议']);
    expect(folded.map((n) => n.label)).toEqual(['写法', '口径核对', '备注说明']);
  });

  it('无 --- 分隔线时也能自动剥离末尾发布时间/配图建议/写法/口径核对，一键复制只留纯净正文', () => {
    const raw = [
      '今天下午跟两位老板聊完，发现大家最缺的不是工具，而是把重复动作固定下来。',
      '',
      '先把每天必干的一件事跑顺，省下来的时间自然就出来了。',
      '',
      '建议发布时间：今天 17:00',
      '配图建议：随手拍一张白板笔记',
      '写法：认知圈｜痛点前置',
      '口径核对：出自一线沟通笔记',
    ].join('\n');
    const split = splitDeliverable(raw);
    expect(split.text).toBe('今天下午跟两位老板聊完，发现大家最缺的不是工具，而是把重复动作固定下来。\n\n先把每天必干的一件事跑顺，省下来的时间自然就出来了。');
    expect(split.notes.map((n) => n.label)).toEqual(['建议发布时间', '配图建议', '写法', '口径核对']);
    expect(copyableDeliverableText(raw)).toBe(split.text);
  });
});
