import { describe, expect, it } from 'vitest';
import {
  detectDuplicateTaskGroups,
  detectTaskTitleIssues,
  normalizeTaskTitle,
} from '@/lib/task-naming';

const NOW = new Date('2026-12-10T11:00:00Z'); // 2026-12-10 19:00 CST

describe('全工作台任务统一命名与去重规则（task-naming）', () => {
  it('把相对时间词按真实排期/创建日期换算成绝对日期前缀', () => {
    const yesterdayMoments = normalizeTaskTitle('写今天的朋友圈', {
      startAt: '2026-12-09T09:00',
      dueDate: '2026-12-09T23:00',
      now: NOW,
    });
    expect(yesterdayMoments.title).toBe('12-09｜朋友圈');
    expect(yesterdayMoments.reasons).toContain('relative_time');

    const weeklyShortVideo = normalizeTaskTitle('本周公域获客短视频新选题（L1）', {
      startAt: '2026-12-09T09:00',
      now: NOW,
    });
    expect(weeklyShortVideo.title).toBe('12-09周｜公域获客短视频新选题');
    expect(weeklyShortVideo.isWeekly).toBe(true);
    expect(weeklyShortVideo.reasons).toContain('relative_time');

    const nextWeekNoStart = normalizeTaskTitle('下周短视频选题', { now: NOW });
    expect(nextWeekNoStart.title).toBe('12-14周｜短视频选题');

    const lastNight = normalizeTaskTitle('昨晚直播复盘', { now: NOW });
    expect(lastNight.title).toBe('12-09｜直播复盘');
  });

  it('统一斜杠/中文/方括号日期前缀，并清理换行与截断未闭合括号', () => {
    expect(
      normalizeTaskTitle('12/10 朋友圈日更（行动营 Day 4）', {
        startAt: '2026-12-10T09:00',
        now: NOW,
      }).title,
    ).toBe('12-10｜朋友圈日更（行动营 Day 4）');

    expect(
      normalizeTaskTitle('12月8日朋友圈全天分类与补写', {
        startAt: '2026-12-08T09:00',
        now: NOW,
      }).title,
    ).toBe('12-08｜朋友圈全天分类与补写');

    expect(
      normalizeTaskTitle('【阶段｜12/10】第1场加餐销转直播与正式发售（发权益海报、开播转化及意向登记', {
        startAt: '2026-12-10T09:00',
        now: NOW,
      }).title,
    ).toBe('12-10｜第1场加餐销转直播与正式发售');

    expect(
      normalizeTaskTitle('【长期｜私教交付】私域触达回访与资产沉淀（每日进线回访、线索巡检及案例入库）\n1', {
        now: NOW,
      }).title,
    ).toBe('私域触达回访与资产沉淀');

    expect(
      normalizeTaskTitle('补齐公域「图文生成器」前置工具与多套固定换模板流程\n\n做什么：为小红书、公众号等', {
        now: NOW,
      }).title,
    ).toBe('补齐公域「图文生成器」前置工具与多套固定换模板流程');

    expect(
      normalizeTaskTitle('建一套以后每次发版可复用的业务 SOP，建议叫《工作台版本更新日志与极简群通知》', {
        now: NOW,
      }).title,
    ).toBe('搭建《工作台版本更新日志与极简群通知》SOP');
  });

  it('保留已规范标题、工程前缀与示例任务不误报', () => {
    expect(
      detectTaskTitleIssues(
        {
          id: 't1',
          title: '12-10｜朋友圈日更（行动营 Day 4）',
          status: 'waiting',
          startAt: '2026-12-10T09:00',
        },
        NOW,
      ),
    ).toBeNull();

    expect(
      detectTaskTitleIssues(
        {
          id: 't2',
          title: '研发P0｜父子任务扇出与今日待开工联动',
          status: 'done',
          startAt: '2026-12-10T09:00',
        },
        NOW,
      ),
    ).toBeNull();

    expect(
      detectTaskTitleIssues(
        {
          id: 't3',
          title: '【示例】家庭教育老师：明天给家长发的朋友圈',
          status: 'confirming',
          isSample: true,
        },
        NOW,
      ),
    ).toBeNull();
  });

  it('精准识别同日同主题重复旧任务并保留最新/产出最深项，绝不跨日期误合并', () => {
    const groups = detectDuplicateTaskGroups(
      [
        {
          id: 'day4',
          title: '12/10 朋友圈日更（行动营 Day 4）',
          status: 'waiting',
          startAt: '2026-12-10T09:00',
          updatedAt: '2026-12-10T10:58:00Z',
          outputsCount: 2,
        },
        {
          id: 'day3-new',
          title: '12/9 朋友圈日更（行动营 Day 3）',
          status: 'waiting',
          startAt: '2026-12-09T09:00',
          updatedAt: '2026-12-09T14:42:00Z',
          outputsCount: 2,
        },
        {
          id: 'day3-old',
          title: '写今天的朋友圈',
          status: 'waiting',
          startAt: '2026-12-09T09:00',
          updatedAt: '2026-12-09T07:00:00Z',
          outputsCount: 1,
        },
        {
          id: 'live1-new',
          title: '【阶段｜12/10】第1场加餐销转直播与正式发售',
          status: 'confirming',
          startAt: '2026-12-10T09:00',
          updatedAt: '2026-12-09T10:41:00Z',
          outputsCount: 0,
        },
        {
          id: 'live1-old',
          title: '【阶段｜12/10】第1场加餐销转直播与正式发售（发权益海报、开播转化及意向登记',
          status: 'confirming',
          startAt: '2026-12-10T09:00',
          updatedAt: '2026-12-09T10:39:00Z',
          outputsCount: 0,
        },
      ],
      NOW,
    );

    expect(groups).toHaveLength(2);
    const momentsGroup = groups.find((g) => g.keep.id === 'day3-new');
    expect(momentsGroup?.duplicates.map((d) => d.id)).toEqual(['day3-old']);
    const liveGroup = groups.find((g) => g.keep.id === 'live1-new');
    expect(liveGroup?.duplicates.map((d) => d.id)).toEqual(['live1-old']);

    const parentGroups = detectDuplicateTaskGroups(
      [
        {
          id: 'p-newer-empty',
          title: '【阶段｜12/10】第1场加餐销转直播与正式发售',
          status: 'confirming',
          startAt: '2026-12-10T09:00',
          updatedAt: '2026-12-09T10:41:00Z',
          outputsCount: 0,
        },
        {
          id: 'p-has-children',
          title: '【阶段｜12/10】第1场加餐销转直播与正式发售（发权益海报',
          status: 'confirming',
          startAt: '2026-12-10T09:00',
          updatedAt: '2026-12-09T10:39:00Z',
          outputsCount: 0,
        },
        {
          id: 'child-1',
          title: '12-10｜发布正式发售海报与权益宣发',
          status: 'confirming',
          parentId: 'p-has-children',
          startAt: '2026-12-10T09:00',
          updatedAt: '2026-12-09T10:41:00Z',
        },
      ],
      NOW,
    );
    expect(parentGroups).toHaveLength(1);
    expect(parentGroups[0]?.keep.id).toBe('p-has-children');
    expect(parentGroups[0]?.duplicates.map((d) => d.id)).toEqual(['p-newer-empty']);
  });
});
