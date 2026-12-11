import { describe, expect, it } from 'vitest';
import { StepOutputValidationError, validateAndBuildStepOutput } from '@/lib/step-output-validator';

describe('共用步骤产出校验器（step-output-validator）', () => {
  const materials = [
    { id: '11111111-1111-4111-8111-111111111111', title: '示例产品介绍' },
    { id: '22222222-2222-4222-8222-222222222222', title: '客户案例库' },
  ];

  it('items 为空或全部空正文时抛 StepOutputValidationError 并说明具体原因', () => {
    expect(() =>
      validateAndBuildStepOutput({
        stepId: 's1',
        fallbackTitle: '默认标题',
        title: '成稿',
        summary: '说明',
        items: [],
        questions: [],
        previouslyAsked: [],
        allowedMaterials: materials,
      }),
    ).toThrow(StepOutputValidationError);

    expect(() =>
      validateAndBuildStepOutput({
        stepId: 's1',
        fallbackTitle: '默认标题',
        title: '成稿',
        summary: '说明',
        items: [{ title: '卡片一', body: '   \n  ' }],
        questions: [],
        previouslyAsked: [],
        allowedMaterials: materials,
      }),
    ).toThrow(/非空正文/);
  });

  it('只保留实际挂载资料里的 materialIds 与 sourceIndexes（去重）', () => {
    const out = validateAndBuildStepOutput({
      stepId: 's1',
      fallbackTitle: '默认标题',
      title: '  ',
      summary: '一段总结',
      items: [
        {
          title: ' 条目一 ',
          body: '正文内容',
          materialIds: [
            '11111111-1111-4111-8111-111111111111',
            '99999999-9999-4999-8999-999999999999',
            '11111111-1111-4111-8111-111111111111',
          ],
          sourceIndexes: [2, 99],
        },
      ],
      questions: ['问题一？', '问题二？', '问题三？', '问题四？', '已经问过的问题？'],
      previouslyAsked: ['已经问过的问题？'],
      allowedMaterials: materials,
      calls: [{ kind: 'agent', name: 'Antigravity', at: '2026-12-08T00:00:00Z', ok: true, chars: 4 }],
    });

    expect(out.title).toBe('默认标题');
    expect(out.items).toHaveLength(1);
    expect(out.items[0]?.title).toBe('条目一');
    expect(out.items[0]?.refs).toEqual([
      { id: '22222222-2222-4222-8222-222222222222', title: '客户案例库' },
      { id: '11111111-1111-4111-8111-111111111111', title: '示例产品介绍' },
    ]);
    expect(out.questions).toEqual(['问题一？', '问题二？', '问题三？']);
    expect(out.calls?.[0]?.kind).toBe('agent');
  });

  it('校验并保留每张卡片直接挂载的压缩配图（真实截图或脑图），拦截非法格式与超限', () => {
    const validImg = { name: 'mindmap.webp', dataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ' };
    const out = validateAndBuildStepOutput({
      stepId: 'final',
      fallbackTitle: '朋友圈成稿',
      title: '成稿',
      summary: '说明',
      items: [{ title: '卡片一', body: '正文内容', images: [validImg] }],
      questions: [],
      previouslyAsked: [],
      allowedMaterials: materials,
    });
    expect(out.items[0]?.images).toEqual([validImg]);

    expect(() =>
      validateAndBuildStepOutput({
        stepId: 'final',
        fallbackTitle: '朋友圈成稿',
        title: '成稿',
        summary: '说明',
        items: [{ title: '卡片一', body: '正文内容', images: [{ name: 'bad.png', dataUrl: 'https://example.com/a.png' }] }],
        questions: [],
        previouslyAsked: [],
        allowedMaterials: materials,
      }),
    ).toThrow(StepOutputValidationError);
  });
});
