import { describe, expect, it } from 'vitest';
import {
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
    expect(normalizeSuggestedTitle('  【会议纪要】产品讨论（2026-12-08） ', '原标题')).toBe('【会议纪要】产品讨论（2026-12-08）');
    expect(normalizeSuggestedTitle('', 'fallback.md')).toBe('fallback.md');
  });
});
