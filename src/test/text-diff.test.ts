import { describe, expect, it } from 'vitest';
import { diffTextBlocks, joinBodyAndMeta, splitBodyAndMeta } from '@/lib/text-diff';
import { applyAction, initialTask } from '@/lib/workbench-engine';

describe('成果卡片正文/附注拆分、行内红绿 Diff 与版本回退', () => {
  it('splitBodyAndMeta / joinBodyAndMeta 支持显式 --- 分隔线与无分隔线末尾附注', () => {
    const withSep = `昨天和老板复盘，把标题里的工具词全删掉后，报名涨到 18 人。\n\n---\n建议发布时间：今天 17:00\n配图建议：纯文不配图`;
    const p1 = splitBodyAndMeta(withSep);
    expect(p1.main).toBe('昨天和老板复盘，把标题里的工具词全删掉后，报名涨到 18 人。');
    expect(p1.meta).toContain('建议发布时间：今天 17:00');
    expect(joinBodyAndMeta(p1.main, p1.meta, p1.separator)).toBe(withSep);

    const noSep = `很多老板发内容习惯堆专业词。\n\n建议发布时间：今天 14:00\n配图建议：Day 3 海报\n口径核对：总课表`;
    const p2 = splitBodyAndMeta(noSep);
    expect(p2.main).toBe('很多老板发内容习惯堆专业词。');
    expect(p2.meta).toContain('口径核对：总课表');
    expect(joinBodyAndMeta('只改了正文第一句。', p2.meta, p2.separator)).toBe(
      '只改了正文第一句。\n\n建议发布时间：今天 14:00\n配图建议：Day 3 海报\n口径核对：总课表',
    );
  });

  it('diffTextBlocks 精确标记无变化与中英文红删绿增行内差异', () => {
    const same = diffTextBlocks('今天晚上八点实操直播。', '今天晚上八点实操直播。');
    expect(same.identical).toBe(true);
    expect(same.changedChars).toBe(0);

    const changed = diffTextBlocks(
      '今晚八点我们讲 AI 工具实操。',
      '今晚八点直接带大家跑通第一条获客流程。',
    );
    expect(changed.identical).toBe(false);
    expect(changed.removedChars).toBeGreaterThan(0);
    expect(changed.addedChars).toBeGreaterThan(0);
    expect(changed.segments.some((s) => s.kind === 'del')).toBe(true);
    expect(changed.segments.some((s) => s.kind === 'add')).toBe(true);
    expect(changed.segments.some((s) => s.kind === 'equal' && s.text.includes('今晚八点'))).toBe(true);
  });

  it('引擎 editItem 保存 prevBody/prevTitle 与 engineLabel，restoreItemPrev 一键恢复上一版', () => {
    let state = initialTask('写一条朋友圈', {});
    state = applyAction(state, { type: 'claim', target: 'understand' });
    state = applyAction(state, {
      type: 'understood',
      payload: {
        goal: '写朋友圈',
        materials: [],
        deliverables: ['1 条朋友圈'],
        question: null,
        questionWhy: '',
        options: [],
        basis: '已确认',
        materialIds: [],
        sopSource: 'skill',
        steps: [
          {
            id: 's1',
            title: '写成稿',
            detail: '写口语化朋友圈',
            kind: 'work',
            requiresConfirmation: true,
            pauseOnQuestion: false,
            needs: [],
            ask: '',
            output: '文档',
            outputName: '',
            outputPath: '',
            skill: null,
          },
        ],
      },
    });
    state = applyAction(state, { type: 'start' });
    state = applyAction(state, { type: 'tick' });
    state = applyAction(state, { type: 'claim', target: 's1' });
    state = applyAction(state, {
      type: 'output',
      payload: {
        stepId: 's1',
        title: '成稿',
        summary: '完成',
        content: '',
        items: [{ title: '第 1 条原题', body: '这是第一版原稿正文。' }],
        questions: [],
        engineLabel: 'Antigravity · Gemini 4 Neon (XHigh)',
      },
    });

    const itemId = state.outputs[0]!.items[0]!.id;
    const edited = applyAction(state, {
      type: 'editItem',
      stepId: 's1',
      itemId,
      title: '第 1 条新版标题',
      body: '这是重写后的痛点前置新版正文。',
      engineLabel: 'Antigravity · Gemini 4 Neon (XHigh)',
    });
    const itemAfterEdit = edited.outputs[0]!.items[0]!;
    expect(itemAfterEdit.body).toBe('这是重写后的痛点前置新版正文。');
    expect(itemAfterEdit.prevBody).toBe('这是第一版原稿正文。');
    expect(itemAfterEdit.prevTitle).toBe('第 1 条原题');
    expect(itemAfterEdit.engineLabel).toBe('Antigravity · Gemini 4 Neon (XHigh)');

    const restored = applyAction(edited, {
      type: 'restoreItemPrev',
      stepId: 's1',
      itemId,
    });
    const itemAfterRestore = restored.outputs[0]!.items[0]!;
    expect(itemAfterRestore.body).toBe('这是第一版原稿正文。');
    expect(itemAfterRestore.title).toBe('第 1 条原题');
    expect(itemAfterRestore.prevBody).toBeUndefined();
  });
});
