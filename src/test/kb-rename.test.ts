import { describe, expect, it } from 'vitest';
import {
  detectAmbiguousTitleReason,
  extractNormalizedDate,
  formatFiledTaskOutputTitle,
} from '@/lib/kb-naming';
import {
  AI_NAMING_PRESETS,
  DEFAULT_AI_NAMING_FORMAT,
  normalizeSuggestedTitle,
  planFolderRename,
  rewriteCategoryPrefix,
  validateFileTitle,
} from '@/lib/kb-rename';

describe('知识库非破坏行内改名与 AI 智能命名规则', () => {
  it('校验文件标题并清除控制字符', () => {
    expect(validateFileTitle('  【案例】某公司试点复盘（2026-12）\u0000  ')).toEqual({
      ok: true,
      title: '【案例】某公司试点复盘（2026-12）',
    });
    expect(validateFileTitle('   ').ok).toBe(false);
    expect(validateFileTitle('a'.repeat(121)).ok).toBe(false);
  });

  it('重命名文件夹时精确级联迁移所有子文件夹和同前缀分类', () => {
    expect(rewriteCategoryPrefix('案例/大健康', '案例', '标杆案例')).toBe('标杆案例/大健康');
    expect(rewriteCategoryPrefix('案例补充', '案例', '标杆案例')).toBe('案例补充');

    const plan = planFolderRename({
      oldPath: '客户沟通',
      newPath: '高意向客户',
      categories: ['客户沟通', '客户沟通/A轮客户', '客户沟通补充'],
      folders: ['客户沟通', '客户沟通/A轮客户', '客户沟通/空子目录'],
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.conflict).toBe(false);
    expect(plan.affectedFileCount).toBe(2);
    expect(plan.nextFolders).toContain('高意向客户');
    expect(plan.nextFolders).toContain('高意向客户/A轮客户');
    expect(plan.nextFolders).toContain('高意向客户/空子目录');
    expect(plan.nextFolders).not.toContain('客户沟通');
  });

  it('检测到目标文件夹已存在时明确返回 conflict，避免静默覆盖', () => {
    const plan = planFolderRename({
      oldPath: '临时目录',
      newPath: '成交案例',
      categories: ['临时目录/笔记', '成交案例/老张'],
      folders: ['成交案例/空白归档'],
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.conflict).toBe(true);
    expect(plan.existingCount).toBe(2);
  });

  it('禁止对系统保留分类改名或把文件夹移进自己内部', () => {
    expect(planFolderRename({ oldPath: '我的业务', newPath: '业务', categories: [], folders: [] }).ok).toBe(false);
    expect(planFolderRename({ oldPath: '未分类', newPath: '其他', categories: [], folders: [] }).ok).toBe(false);
    expect(planFolderRename({ oldPath: '案例', newPath: '案例/子目录', categories: [], folders: [] }).ok).toBe(false);
  });

  it('AI 建议标题清洗和回退规则安全', () => {
    expect(DEFAULT_AI_NAMING_FORMAT).toContain('【主题/类型】');
    expect(DEFAULT_AI_NAMING_FORMAT).toContain('YYYY-MM-DD');
    expect(AI_NAMING_PRESETS.length).toBeGreaterThanOrEqual(3);
    expect(normalizeSuggestedTitle('  【会议纪要】产品讨论（2026-12-08） ', '原标题')).toBe('【会议纪要】产品讨论（2026-12-08）');
    expect(normalizeSuggestedTitle('', 'fallback.md')).toBe('fallback.md');
  });

  it('智能任务成果命名自动补齐日期与场次/场景，替换「本场」并保持幂等', () => {
    const moments14 = formatFiledTaskOutputTitle({
      rawTitle: '建议 14:00 发｜产品圈｜今晚八点 Day 3 实操预告',
      taskTitle: '12/9 朋友圈日更（行动营 Day 3）',
      playbookTitle: '不销而销朋友圈日更',
      filedAtIso: '2026-12-09T06:00:00Z',
    });
    // 正文标题已包含「Day 3」，前缀自动避免重复「Day3」，同时前置日期与发布时段便于跨天与按时段排序
    expect(moments14).toBe('2026-12-09｜朋友圈·14:00｜产品圈｜今晚八点 Day 3 实操预告');
    expect(formatFiledTaskOutputTitle({ rawTitle: moments14, taskTitle: '12/9 朋友圈日更（行动营 Day 3）', playbookTitle: '不销而销朋友圈日更', filedAtIso: '2026-12-09T06:00:00Z' })).toBe(moments14);

    const copyCard = formatFiledTaskOutputTitle({
      rawTitle: '文案一｜从获客卡点切入：每天想起什么做什么',
      taskTitle: '12/8 朋友圈日更',
      playbookTitle: '朋友圈日更',
      filedAtIso: '2026-12-08T10:00:00Z',
    });
    expect(copyCard).toBe('2026-12-08｜朋友圈｜文案一｜从获客卡点切入：每天想起什么做什么');

    const livePrep = formatFiledTaskOutputTitle({
      rawTitle: '本场备课素材汇总',
      taskTitle: '行动营 Day 2 直播备课',
      playbookTitle: '直播课备课流程',
      filedAtIso: '2026-12-08T08:00:00Z',
    });
    expect(livePrep).toBe('2026-12-08｜直播备课·行动营Day2｜备课素材汇总');
    expect(livePrep).not.toContain('本场');

    const pptOutline = formatFiledTaskOutputTitle({
      rawTitle: '21 页海报对齐 PPT 逐页大纲（75 分钟）',
      taskTitle: '行动营 Day 3 直播海报与 PPT 制作',
      playbookTitle: '直播PPT大纲',
      scheduleDate: '2026-12-09',
      filedAtIso: '2026-12-09T09:00:00Z',
    });
    expect(pptOutline).toBe('2026-12-09｜直播PPT·行动营Day3｜21 页海报对齐 PPT 逐页大纲（75 分钟）');

    // 已经自带明确日期和场景的标题保持原样，不二次套壳
    expect(
      formatFiledTaskOutputTitle({
        rawTitle: '12/9 认知圈重做定稿',
        taskTitle: '朋友圈日更测试',
        playbookTitle: '朋友圈日更',
        filedAtIso: '2026-12-09T10:00:00Z',
      }),
    ).toBe('12/9 认知圈重做定稿');

    expect(extractNormalizedDate({ taskTitle: '12/9 朋友圈日更', filedAtIso: '2026-12-10T01:00:00Z' })).toBe('2026-12-09');
  });

  it('detectAmbiguousTitleReason 准确揪出无日期/含「本场」「文案一」的任务成果并放行规范命名', () => {
    expect(detectAmbiguousTitleReason({ title: '本场备课素材汇总', source: '任务成果：本场备课素材汇总' })).toBeTruthy();
    expect(detectAmbiguousTitleReason({ title: '文案一｜从获客卡点切入：每天想起什么做什么', source: '任务成果：朋友圈文案' })).toBeTruthy();
    expect(detectAmbiguousTitleReason({ title: '定稿说明｜核对结果与两条文案的分工', source: '任务成果：文案定稿' })).toBeTruthy();
    expect(detectAmbiguousTitleReason({ title: '21 页海报对齐 PPT 逐页大纲（75 分钟）', taskId: 'task-1' })).toBeTruthy();

    expect(detectAmbiguousTitleReason({ title: '2026-12-09｜朋友圈·14:00｜产品圈实操预告', taskId: 'task-1' })).toBeNull();
    expect(detectAmbiguousTitleReason({ title: '12/9 认知圈重做定稿', taskId: 'task-1' })).toBeNull();
  });
});
