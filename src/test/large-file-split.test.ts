import { describe, expect, it } from 'vitest';
import {
  LARGE_FILE_MAX_CHARS,
  buildDeterministicPlan,
  buildSplitPreviews,
  formatProvenanceNote,
  inspectLargeFile,
  sliceVerbatim,
  subdivideSpecByChars,
} from '@/lib/large-file-split';

const WECHAT_SAMPLE = [
  '2026-10-12 09:15:02 顾问小王',
  '早上好张总，昨天发的报价方案您看了吗？',
  '2026-10-12 09:18:10 张总',
  '看了，主要担心团队交付周期和售后响应速度。',
  '2026-11-03 14:02:11 顾问小王',
  '我们把实施拆成两周试点，首月包含专属群答疑。',
  '2026-11-03 14:10:00 张总',
  '这个试点报价 19800 是含全部上线指导吗？',
].join('\n');

const MD_SAMPLE = [
  '# 第一章 产品定位与边界',
  '这里讲清楚只解决什么核心痛点。',
  '不做大而全的复杂配置。',
  '# 第二章 成交异议与应答口径',
  '客户问为什么不直接用免费工具时，按三步解释。',
  '保留真实案例。',
].join('\n');

describe('超大文件体检与 100% 原文精准切片', () => {
  it('能准确识别微信聊天记录的时间跨度、月份分布、高频说话人与分段样本', () => {
    const insp = inspectLargeFile('全量微信沟通记录.txt', WECHAT_SAMPLE);
    expect(insp.archetype).toBe('wechat_chat');
    expect(insp.dateSpan).toEqual({ start: '2026-10-12', end: '2026-11-03' });
    expect(insp.months.map((m) => m.month)).toEqual(['2026-10', '2026-11']);
    expect(insp.speakers.map((s) => s.name)).toContain('顾问小王');
    expect(insp.speakers.map((s) => s.name)).toContain('张总');
    expect(insp.segments.length).toBeGreaterThanOrEqual(1);
    expect(insp.suggestedPrompts.length).toBeGreaterThanOrEqual(3);
  });

  it('能识别 Markdown 章节长文档结构', () => {
    const insp = inspectLargeFile('业务手册.md', MD_SAMPLE);
    expect(insp.archetype).toBe('markdown_doc');
    expect(insp.sections.length).toBe(2);
    expect(insp.sections[0]?.heading).toContain('第一章');
    expect(insp.sections[1]?.heading).toContain('第二章');
    expect(insp.sections[0]?.lineEnd).toBe(3);
    expect(insp.sections[1]?.lineStart).toBe(4);
  });

  it('原文精准切片（date_range / speakers / keywords / line_range / combined）100% 一字不改且去重', () => {
    const byDate = sliceVerbatim(WECHAT_SAMPLE, { type: 'date_range', startDate: '2026-11-01', endDate: '2026-11-30' });
    expect(byDate.content).not.toContain('2026-10-12');
    expect(byDate.content).toContain('这个试点报价 19800 是含全部上线指导吗？');

    const bySpeaker = sliceVerbatim(WECHAT_SAMPLE, { type: 'speakers', speakers: ['张总'] });
    expect(bySpeaker.itemCount).toBe(2);
    expect(bySpeaker.content).toContain('主要担心团队交付周期和售后响应速度。');
    expect(bySpeaker.content).not.toContain('早上好张总');

    const byKw = sliceVerbatim(WECHAT_SAMPLE, { type: 'keywords', keywords: ['报价'], contextLines: 1 });
    expect(byKw.content).toContain('19800');
    // 命中两条带上下文时不会重复包含同一条
    expect(byKw.content.match(/早上好张总/g)?.length ?? 0).toBe(1);

    const byLine = sliceVerbatim(MD_SAMPLE, { type: 'line_range', lineStart: 4, lineEnd: 6 });
    expect(byLine.content).toBe(MD_SAMPLE.split('\n').slice(3, 6).join('\n'));
    expect(byLine.lineRange).toBe('4-6');
  });

  it('零模型预设方案、超 4 万字检测与一键再细分', () => {
    const insp = inspectLargeFile('沟通.txt', WECHAT_SAMPLE);
    const byMonth = buildDeterministicPlan(insp, 'by_month', '客户资料');
    expect(byMonth).toHaveLength(2);

    const bigLine = `${'这是一段很长的真实客户沟通记录原文。'.repeat(250)}\n`;
    const overText = bigLine.repeat(12); // ~6万字
    expect(overText.length).toBeGreaterThan(40_000);
    const bigInsp = inspectLargeFile('超长正文.txt', overText);
    const fullSpec = {
      id: 'all',
      title: '完整记录',
      category: '客户资料',
      reason: '整份',
      rule: { type: 'line_range' as const, lineStart: 1, lineEnd: bigInsp.totalLines },
    };
    const previews = buildSplitPreviews(overText, [fullSpec]);
    expect(previews[0]?.overCap).toBe(true);

    const sub = subdivideSpecByChars(overText, fullSpec, 30_000);
    expect(sub.length).toBeGreaterThanOrEqual(2);
    const subPreviews = buildSplitPreviews(overText, sub);
    expect(subPreviews.every((p) => !p.overCap && !p.empty)).toBe(true);
    expect(formatProvenanceNote('a.txt', '1-10', 'verbatim')).toContain('原文精准切片');
    expect(LARGE_FILE_MAX_CHARS).toBe(2_000_000);
  });
});
