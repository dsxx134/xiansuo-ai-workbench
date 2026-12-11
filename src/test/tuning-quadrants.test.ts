import { describe, expect, it } from 'vitest';
import { activeMemoriesForRun } from '@/lib/memory-preferences';
import { TARGET_PAGE, classifyTuningBoundary, memoriesForVault } from '@/lib/tuning';

describe('四象限隔离（记忆偏好 / SOP / 知识库 / Skill）', () => {
  it('单句工具选用、避坑约束、覆写习惯误分进 SOP 时自动改归「记忆偏好」', () => {
    const xianyu = classifyTuningBoundary({
      rule: '闲鱼选品必须用 GT 开发机上的闲鱼采集工具（xianyu_collector）直接从闲鱼平台正向采集爆款，绝不反向先去 GitHub 找项目',
      proposedTarget: 'sop',
    });
    expect(xianyu.target).toBe('preference');
    expect(xianyu.reroutedFrom).toBe('sop');

    const kbOverwrite = classifyTuningBoundary({
      rule: '写入知识库前先查是否已有同主题旧文件，默认原地覆盖而非从零新建',
      proposedTarget: 'sop',
    });
    expect(kbOverwrite.target).toBe('preference');
    expect(kbOverwrite.reroutedFrom).toBe('sop');

    const styleRule = classifyTuningBoundary({
      rule: '朋友圈文案开头别写流水账，禁止出现专业工具词',
      proposedTarget: 'sop',
    });
    expect(styleRule.target).toBe('preference');
  });

  it('真正涉及多阶段流程步骤编排或人工卡点的建议仍保留在 SOP', () => {
    const multiStep = classifyTuningBoundary({
      rule: '在第二步后新增一步人工确认节点，先核对报价口径再发给客户',
      proposedTarget: 'sop',
      stepTitle: '第二步',
    });
    expect(multiStep.target).toBe('sop');
    expect(multiStep.reroutedFrom).toBeUndefined();

    const staged = classifyTuningBoundary({
      rule: '先拆出痛点角度，再写成稿，最后做发布前口径核对',
      proposedTarget: 'sop',
    });
    expect(staged.target).toBe('sop');
  });

  it('activeMemoriesForRun 仅注入已确认且 target === preference 的偏好，严禁混入 SOP / Skill / 知识库与待审条', () => {
    const pbId = '11111111-1111-4111-8111-111111111111';
    const rows = [
      { playbook_id: null, category: '表达语气', rule: '全局偏好：短句口语化', status: 'confirmed', enabled: true, target: 'preference' },
      { playbook_id: pbId, category: '禁词避坑', rule: '专属偏好：不提工具词', status: 'confirmed', enabled: true, target: 'preference' },
      { playbook_id: pbId, category: '其他', rule: '已写进 SOP 的条', status: 'adopted', enabled: true, target: 'sop' },
      { playbook_id: null, category: '其他', rule: '已写进 Skill 的条', status: 'adopted', enabled: true, target: 'skill' },
      { playbook_id: null, category: '其他', rule: '已写进知识库的条', status: 'adopted', enabled: true, target: 'knowledge' },
      { playbook_id: null, category: '其他', rule: '待确认偏好', status: 'pending', enabled: true, target: 'preference' },
      { playbook_id: null, category: '其他', rule: '被停用的偏好', status: 'confirmed', enabled: false, target: 'preference' },
    ];

    const injected = activeMemoriesForRun(rows, pbId);
    expect(injected.map((x) => x.偏好要求)).toEqual([
      '全局偏好：短句口语化',
      '专属偏好：不提工具词',
    ]);
  });

  it('memoriesForVault 与 TARGET_PAGE.preference 口径严格对齐到知识库页的 preference 条目', () => {
    expect(TARGET_PAGE.preference).toBe('/materials');
    const vault = memoriesForVault([
      { id: '1', target: 'preference' },
      { id: '2', target: null },
      { id: '3', target: 'sop' },
      { id: '4', target: 'skill' },
      { id: '5', target: 'knowledge' },
    ]);
    expect(vault.map((v) => v.id)).toEqual(['1', '2']);
  });
});
