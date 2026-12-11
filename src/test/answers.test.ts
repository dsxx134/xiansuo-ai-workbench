import { describe, expect, it } from 'vitest';
import { answerKey, answerRemarks, composeAnswers, prefill, prefillMaterials, questionCount } from '@/lib/answers';
import { acceptGate, rankCandidateDocsForQuestion, suggestFromKnowledgeDocs, type GateDoc } from '@/lib/question-gate';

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

  it('prefillMaterials 与 suggested 预填：自动带出推荐知识库引用并兼容单份 materialId 兜底', () => {
    const g = [
      {
        from: '',
        stepId: 's1',
        questions: ['退费政策怎么写？', '报名口径是什么？', '配图用哪张？'],
        settled: {
          '0': {
            answer: '建议参考《行动营售后与退费说明》中的对应口径，如：开课前 7 天支持全额退款',
            from: 'suggested' as const,
            quote: '开课前 7 天支持全额退款',
            materialId: 'doc-refund',
            title: '行动营售后与退费说明',
            recommendedMaterialIds: ['doc-refund', 'doc-faq', 'doc-refund'],
            recommendedTitles: ['行动营售后与退费说明', '常见问题汇总'],
          },
          '1': {
            answer: '老学员免费、新学员 50 元',
            from: 'material' as const,
            quote: '老学员免费、新学员 50 元',
            materialId: 'doc-price',
            title: '产品价格表',
          },
          '2': {
            answer: '用第一张现场照片',
            from: 'said' as const,
            quote: '配图用哪张？',
            remarkId: 'rem-1',
          },
        },
      },
    ];
    expect(prefill(g)).toEqual({
      '0-0': '建议参考《行动营售后与退费说明》中的对应口径，如：开课前 7 天支持全额退款',
      '0-1': '老学员免费、新学员 50 元',
      '0-2': '用第一张现场照片',
    });
    expect(prefillMaterials(g)).toEqual({
      '0-0': ['doc-refund', 'doc-faq'],
      '0-1': ['doc-price'],
    });
    const remarks = answerRemarks(
      g,
      { '0-0': g[0]!.settled['0'].answer },
      '',
      { stepId: 's1', extraKind: 'supplement', mats: { '0-0': ['doc-refund', 'doc-faq'] } },
    );
    expect(remarks[0]?.about.materialIds).toEqual(['doc-refund', 'doc-faq']);
    expect(remarks[0]?.about.excerpt).toContain('按知识库建议《行动营售后与退费说明》');
  });

  it('全库自检 rankCandidateDocsForQuestion 与 suggestFromKnowledgeDocs：未手动挂载也能命中高相关文档并预填引用', () => {
    const kbDocs: GateDoc[] = [
      {
        id: 'kb-target',
        title: '目标客户画像与痛点',
        content: '核心目标客户为 30-45 岁一人公司创始人与个体创业者，核心痛点是获客不稳定与交付耗时。',
      },
      {
        id: 'kb-refund',
        title: '课程退费与售后口径',
        content: '开课前 7 天内可无条件全额退款；开课后因已发放全套资料，不支持退费但可免费顺延下一期。',
      },
      {
        id: 'kb-offer',
        title: '行动营报名政策与价格',
        content: '行动营早鸟价 199 元，老学员复训免费，退费政策按课程退费与售后口径执行。',
      },
      {
        id: 'kb-unrelated',
        title: '办公室绿植养护清单',
        content: '龟背竹每周浇水一次，避免阳光直射，叶片定期擦拭灰尘。',
      },
    ];

    const ranked = rankCandidateDocsForQuestion('这次行动营的课程退费政策和售后口径怎么写？', kbDocs, 2);
    expect(ranked.length).toBeGreaterThanOrEqual(1);
    expect(ranked[0]?.id).toBe('kb-refund');
    expect(ranked.some((d) => d.id === 'kb-unrelated')).toBe(false);

    // acceptGate 命中后自动补齐 recommendedMaterialIds / recommendedTitles
    const accepted = acceptGate(
      [{ q: 1, doc: 1, quote: '核心目标客户为 30-45 岁一人公司创始人与个体创业者', answer: '30-45 岁一人公司创始人与个体创业者' }],
      ['目标客户是谁？'],
      [kbDocs[0]!],
    );
    expect(accepted[0]).toMatchObject({
      from: 'material',
      materialId: 'kb-target',
      recommendedMaterialIds: ['kb-target'],
      recommendedTitles: ['目标客户画像与痛点'],
    });

    // suggestFromKnowledgeDocs 跳过已被 taken 占用的第 0 题，为第 1 题生成 suggested，忽略毫不相关的第 2 题
    const suggested = suggestFromKnowledgeDocs(
      ['目标客户是谁？', '行动营退费与售后口径怎么说明？', '今天午餐吃什么面条？'],
      kbDocs,
      accepted,
    );
    expect(suggested[0]).toBeUndefined();
    expect(suggested[1]).toMatchObject({
      from: 'suggested',
      materialId: 'kb-refund',
      title: '课程退费与售后口径',
    });
    expect(suggested[1]?.recommendedMaterialIds).toContain('kb-refund');
    expect(suggested[1]?.recommendedTitles).toContain('课程退费与售后口径');
    expect(suggested[1]?.answer).toContain('建议参考《课程退费与售后口径》');
    expect(suggested[1]?.answer.length).toBeLessThanOrEqual(300);
    expect(suggested[2]).toBeUndefined();
  });
});
