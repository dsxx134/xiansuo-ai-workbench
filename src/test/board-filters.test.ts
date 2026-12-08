import { describe, expect, it } from 'vitest';
import {
  NO_SKILL_FILTER,
  countSkillFilters,
  countSopFilters,
  filterSkills,
  filterSops,
  flattenBoardGroups,
  getSkillViewRule,
  getSopViewRule,
  groupSkillsNested,
  groupSopsNested,
  setSkillViewRule,
  setSopViewRule,
  skillViewPrefSchema,
  sopViewPrefSchema,
  sortSkills,
  sortSops,
  type SkillRowMeta,
  type SopRowMeta,
} from '@/lib/board-filters';
import { kbShape } from '@/lib/settings-shape';

describe('业务 SOP 与 Skill 板块对齐筛选、排序、级联分组与展示偏好保存', () => {
  const sops: SopRowMeta[] = [
    {
      id: '1',
      title: '不销而销朋友圈日更',
      purpose: '每天三条日常朋友圈',
      status: 'fixed',
      currentVersion: 3,
      updatedAt: '2026-12-08T10:00:00Z',
      stepCount: 3,
      runs: 5,
      activeTasks: 1,
      totalTasks: 6,
      pendingTuning: 1,
      skillKeys: ['s1'],
      skillNames: ['朋友圈口语化写法'],
    },
    {
      id: '2',
      title: '直播氛围组话术制作',
      purpose: '生成直播互动文案',
      status: 'trial',
      currentVersion: 1,
      updatedAt: '2026-12-08T12:00:00Z',
      stepCount: 4,
      runs: 1,
      activeTasks: 0,
      totalTasks: 1,
      pendingTuning: 0,
      skillKeys: [],
      skillNames: [],
    },
    {
      id: '3',
      title: '空白新SOP',
      purpose: '试跑草稿',
      status: 'trial',
      currentVersion: 1,
      updatedAt: '2026-12-07T08:00:00Z',
      stepCount: 2,
      runs: 0,
      activeTasks: 0,
      totalTasks: 0,
      pendingTuning: 0,
      skillKeys: [],
      skillNames: [],
    },
  ];

  it('SOP 筛选（状态/使用/Skill/可固化/待调优）、排序与多层分组正确', () => {
    expect(filterSops(sops, { status: 'fixed' }).map((x) => x.id)).toEqual(['1']);
    expect(filterSops(sops, { usage: 'active' }).map((x) => x.id)).toEqual(['1']);
    expect(filterSops(sops, { skill: NO_SKILL_FILTER }).map((x) => x.id)).toEqual(['2', '3']);
    expect(filterSops(sops, { onlyTunable: true }).map((x) => x.id)).toEqual(['1']);
    expect(filterSops(sops, { onlyFixable: true }).map((x) => x.id)).toEqual(['2']);
    expect(countSopFilters({ status: 'fixed', q: '朋友圈', onlyTunable: true })).toBe(3);

    expect(sortSops(sops, 'runs', false).map((x) => x.id)).toEqual(['1', '2', '3']);
    expect(sortSops(sops, 'steps', false).map((x) => x.id)).toEqual(['2', '1', '3']);
    expect(sortSops(sops, 'title', false).map((x) => x.id)).toEqual(['1', '3', '2']);
    expect(sortSops(sops, 'title', true).map((x) => x.id)).toEqual(['2', '3', '1']);

    const groups = flattenBoardGroups(groupSopsNested(sops, ['status', 'usage'], ['status']));
    expect(groups.map((g) => g.path)).toEqual([
      ['试跑中', '完整跑完过'],
      ['试跑中', '暂未使用'],
      ['已固化', '有任务正在用'],
    ]);
    expect(groups.reduce((acc, g) => acc + g.items.length, 0)).toBe(3);
  });

  const skills: SkillRowMeta[] = [
    {
      id: 'k1',
      name: '朋友圈口语化写法',
      description: '不销而销风格与口语化要求',
      chars: 4200,
      updatedAt: '2026-12-08T11:00:00Z',
      usedBySteps: ['不销而销朋友圈日更 · 第 2 步'],
      usedBySops: ['不销而销朋友圈日更'],
      pendingTuning: 1,
    },
    {
      id: 'k2',
      name: '聊天记录分析 skill',
      description: '提取客户真实卡点',
      chars: 900,
      updatedAt: '2026-12-08T12:00:00Z',
      usedBySteps: [],
      usedBySops: [],
      pendingTuning: 0,
    },
  ];

  it('Skill 筛选（引用/SOP/篇幅/待调优）、排序与分组正确', () => {
    expect(filterSkills(skills, { usage: 'used' }).map((x) => x.id)).toEqual(['k1']);
    expect(filterSkills(skills, { usage: 'unused' }).map((x) => x.id)).toEqual(['k2']);
    expect(filterSkills(skills, { size: 'short' }).map((x) => x.id)).toEqual(['k2']);
    expect(filterSkills(skills, { size: 'medium' }).map((x) => x.id)).toEqual(['k1']);
    expect(filterSkills(skills, { sop: NO_SKILL_FILTER }).map((x) => x.id)).toEqual(['k2']);
    expect(filterSkills(skills, { onlyTunable: true }).map((x) => x.id)).toEqual(['k1']);
    expect(countSkillFilters({ usage: 'used', size: 'medium' })).toBe(2);

    expect(sortSkills(skills, 'chars', false).map((x) => x.id)).toEqual(['k1', 'k2']);
    expect(sortSkills(skills, 'usage', false).map((x) => x.id)).toEqual(['k1', 'k2']);

    const groups = flattenBoardGroups(groupSkillsNested(skills, ['usage', 'sop']));
    expect(groups.map((g) => g.path)).toEqual([
      ['已被 SOP 引用', '不销而销朋友圈日更'],
      ['暂未被引用', '未关联 SOP'],
    ]);
  });

  it('viewPrefs schema 与 kbShape 解析、按视图独立保存及坏数据兜底正确', () => {
    // 兼容旧版单条格式迁移到对应 view，不影响同板块另一视图
    const sopPref = sopViewPrefSchema.parse({ view: 'table', by: ['status'], sortKey: 'runs', sortDesc: true, filter: { status: 'fixed' } });
    const skillPref = skillViewPrefSchema.parse({ view: 'gallery', by: ['usage'], sortKey: 'chars', filter: { size: 'medium' } });
    const kb = kbShape.parse({ viewPrefs: { playbooks: sopPref, skills: skillPref } });
    expect(getSopViewRule(kb.viewPrefs.playbooks, 'table')?.sortKey).toBe('runs');
    expect(getSopViewRule(kb.viewPrefs.playbooks, 'gallery')).toBeNull();
    expect(getSkillViewRule(kb.viewPrefs.skills, 'gallery')?.sortKey).toBe('chars');
    expect(getSkillViewRule(kb.viewPrefs.skills, 'table')).toBeNull();

    // 画册与表格互相独立增删
    const nextSop = setSopViewRule(kb.viewPrefs.playbooks, 'gallery', { by: ['usage'], desc: [], sortKey: 'title', sortDesc: false, filter: {} });
    expect(getSopViewRule(nextSop, 'table')?.sortKey).toBe('runs');
    expect(getSopViewRule(nextSop, 'gallery')?.sortKey).toBe('title');
    const clearedTable = setSopViewRule(nextSop, 'table', null);
    expect(getSopViewRule(clearedTable, 'table')).toBeNull();
    expect(getSopViewRule(clearedTable, 'gallery')?.sortKey).toBe('title');

    const nextSkill = setSkillViewRule(kb.viewPrefs.skills, 'table', { by: ['sop'], desc: [], sortKey: 'usage', sortDesc: true, filter: {} });
    expect(getSkillViewRule(nextSkill, 'table')?.sortKey).toBe('usage');
    expect(getSkillViewRule(nextSkill, 'gallery')?.sortKey).toBe('chars');

    // 坏数据兜底不炸
    const bad = kbShape.parse({ viewPrefs: 'corrupted' });
    expect(bad.viewPrefs).toEqual({});
  });
});
