import { describe, expect, it } from 'vitest';
import { resolveDeliverableDests } from '@/lib/deliverable-dest';
import type { WorkflowStep } from '@/lib/workbench-engine';

const step = (id: string, o: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id,
  title: `步骤${id}`,
  detail: '',
  kind: 'work',
  requiresConfirmation: true,
  pauseOnQuestion: false,
  needs: [],
  output: '文档',
  ask: '',
  outputName: '',
  outputPath: '',
  skill: null,
  ...o,
});

describe('产出物沉淀去向解析', () => {
  it('能具体分辨知识库目录与对象、缺目录预警、Skill、业务 SOP、未定位置与人工发布步', () => {
    const steps: WorkflowStep[] = [
      step('s1', {
        title: '定今天朋友圈选题方向',
        output: '内容',
        outputName: '朋友圈选题方向',
        outputPath: '内容素材/朋友圈选题',
        skill: { id: 'k1', name: '朋友圈口语化写法' },
      }),
      step('s2', {
        title: '按定好方向写成稿',
        output: '内容',
        outputName: '朋友圈定稿文案',
        outputPath: '尚未建立的分类',
      }),
      step('s3', {
        title: '沉淀本次方法经验',
        output: '文档',
        outputName: '',
        outputPath: '',
      }),
      step('s4', {
        title: '手机真实发布',
        kind: 'publish',
        output: '文档',
      }),
    ];

    const dests = resolveDeliverableDests(
      [
        '每天的朋友圈选题方向（每条写明圈型、给谁看、只讲哪个观点、第一句怎么写）',
        '最终可发圈定稿文案',
        '把本次写法习惯沉淀进朋友圈口语化写法 skill',
        '手机发布结果记录',
      ],
      {
        steps,
        playbookTitle: '不销而销朋友圈日更',
        kbPaths: ['内容素材/朋友圈选题', '业务口径'],
        skills: [{ name: '朋友圈口语化写法' }],
      },
    );

    expect(dests[0]).toMatchObject({
      board: 'knowledge',
      boardLabel: '知识库',
      badge: '知识库 · 内容素材/朋友圈选题',
      objectName: '朋友圈选题方向',
      path: '内容素材/朋友圈选题',
      missingPath: false,
      skillName: '朋友圈口语化写法',
      stepIndex: 0,
      href: '/materials',
    });

    expect(dests[1]).toMatchObject({
      board: 'knowledge',
      badge: '知识库 · 尚未建立的分类',
      objectName: '朋友圈定稿文案',
      missingPath: true,
      stepIndex: 1,
    });

    expect(dests[2]).toMatchObject({
      board: 'skill',
      boardLabel: 'Skill',
      badge: 'Skill · 朋友圈口语化写法',
      objectName: '朋友圈口语化写法',
      href: '/skills',
    });

    expect(dests[3]).toMatchObject({
      board: 'task',
      badge: '仅人工执行',
      stepIndex: 3,
    });

    // 显式沉淀业务 SOP 与未定位置场景
    const [sopDest, unsetDest] = resolveDeliverableDests(
      ['整理并更新流程 SOP 草稿', '未归档分析笔记'],
      {
        steps: [step('u1', { title: '整理 SOP', outputPath: '' }), step('u2', { title: '分析记录', outputName: '客户分析', outputPath: '' })],
        playbookTitle: '直播间私信跟进',
        kbPaths: [],
      },
    );
    expect(sopDest).toMatchObject({ board: 'sop', badge: '业务 SOP · 直播间私信跟进', href: '/playbooks' });
    expect(unsetDest).toMatchObject({ board: 'unset', badge: '未定沉淀位置', objectName: '客户分析' });
  });
});
