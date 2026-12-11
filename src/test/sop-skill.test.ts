import { describe, expect, it } from 'vitest';
import {
  buildFanOutDrafts,
  buildSkillMarkdownFromSop,
  detectSpecificSopNameWarning,
  extractCardScheduleDate,
  extractInheritedBrief,
  generalizeSopName,
  partitionFanOutChildren,
  resolveInheritedBrief,
  shouldShowFanOutDispatchCard,
  stepSkillsOf,
} from '@/lib/sop-skill';

describe('SOP 与 Skill 分层纯规则', () => {
  it('泛化 SOP 命名自动去掉一次性日期、人名与场次，并识别残留的具体场景词', () => {
    expect(generalizeSopName('12/9 与Alex第1场销转对稿并锁唯一报价')).toEqual({
      suggested: '销转对稿并锁唯一报价',
      changed: true,
    });
    expect(generalizeSopName('【阶段｜12/10】第2场加餐直播筹备')).toEqual({
      suggested: '加餐直播筹备',
      changed: true,
    });
    expect(generalizeSopName('【阶段｜12/10】加餐直播筹备')).toEqual({
      suggested: '加餐直播筹备',
      changed: true,
    });
    expect(generalizeSopName('公域获客短视频周更 SOP')).toEqual({
      suggested: '公域获客短视频周更 SOP',
      changed: false,
    });
    expect(detectSpecificSopNameWarning('12/9 与Alex第1场销转对稿')).toBeTruthy();
    expect(detectSpecificSopNameWarning('与Alex销转对稿')).toBeTruthy();
    expect(detectSpecificSopNameWarning('直播销转对稿与报价口径锁定')).toBeNull();
  });

  it('步骤多 Skill 合并去重并向下兼容旧单 Skill 字段', () => {
    const k1 = { id: '00000000-0000-4000-8000-000000000001', name: '口语化写作' };
    const k2 = { id: '00000000-0000-4000-8000-000000000002', name: '报价口径核对' };
    expect(stepSkillsOf({ skill: k1 })).toEqual([k1]);
    expect(stepSkillsOf({ skill: k1, skills: [k1, k2] })).toEqual([k1, k2]);
    expect(stepSkillsOf({ skill: null, skills: [] })).toEqual([]);
  });

  it('将存量单点 SOP 转换为标准 SKILL.md 文档，自动去除 SOP 后缀与日期', () => {
    const out = buildSkillMarkdownFromSop({
      title: '给新客户写自我介绍 SOP',
      purpose: '给刚加微信的新客户发 100 字以内自我介绍',
      steps: [{ title: '起草破冰介绍', detail: '用大白话说清做什么，不报价', ask: '客户行业是什么？', output: '内容' }],
    });
    expect(out.name).toBe('给新客户写自我介绍');
    expect(out.content).toContain('name: 给新客户写自我介绍');
    expect(out.content).toContain('用大白话说清做什么，不报价');
    expect(out.content).toContain('开始前确认：客户行业是什么？');
  });

  it('L1→L2 扇出严格提取发布日期（绝不误抓正文历史日期）并按来源卡幂等去重', () => {
    const today = '2026-12-09';
    // 正文提到 12/5 杭州沙龙，但显式发布日期是 12/10 -> 必须取 12-10
    expect(extractCardScheduleDate(
      '选题 1｜挂技术词只来2人换标题报满18人',
      '12/5 在杭州办线下沙龙踩过的坑。\n建议发布日期：12/10\n核心观点：先讲业务。',
      today,
    )).toBe('2026-12-10');

    // 标题开头日期前缀有效
    expect(extractCardScheduleDate(
      '12/11 短视频｜AI写文案改十几轮还不如自己写',
      '正文里聊到 11/20 的一次直播复盘。',
      today,
    )).toBe('2026-12-11');

    // 正文里只有历史案例日期、标题和显式字段都没有排期 -> 返回 null，绝不误抓 12/5
    expect(extractCardScheduleDate(
      '纯认知选题｜老板为什么不看工具词',
      '12/5 在杭州办线下沙龙，最初只有 2 个人报名。',
      today,
    )).toBeNull();

    // 方括号前缀日期、无效历法日期过滤、以及多行显式排期跳过首行“待定”
    expect(extractCardScheduleDate('【12/10】短视频口播', '正文', today)).toBe('2026-12-10');
    expect(extractCardScheduleDate('【阶段｜12/11】直播预告', '正文', today)).toBe('2026-12-11');
    expect(extractCardScheduleDate('排期测试', '建议发布日期：2/30', today)).toBeNull();
    expect(extractCardScheduleDate('排期测试', '排期：待定\n建议发布日期：12/12', today)).toBe('2026-12-12');

    // 幂等去重：已派发过的卡片自动标 alreadyDispatched=true（含超 40 字标题按数据库截断长度兜底去重）
    const longTitle = '12/12 这是一条非常长非常长超过了四十个字的短视频选题标题用于验证截断后依然能够幂等去重';
    const drafts = buildFanOutDrafts({
      sourceTaskId: 't-l1',
      sourceStepId: 's1',
      today,
      extractSchedule: true,
      items: [
        { id: 'i1', title: '12/10 短视频｜选题 A', body: '正文 A' },
        { id: 'i2', title: longTitle, body: '正文 B' },
        { id: 'i3', title: '12/13 短视频｜选题 C', body: '正文 C' },
      ],
      existingChildren: [
        { id: 'c1', title: '改过名的选题 A', fanOutOrigin: { sourceTaskId: 't-l1', sourceStepId: 's1', sourceItemId: 'i1' } },
        { id: 'c2', title: longTitle.slice(0, 40) },
      ],
    });
    expect(drafts.map((d) => [d.itemId, d.scheduleDate, d.alreadyDispatched])).toEqual([
      ['i1', '2026-12-10', true],
      ['i2', '2026-12-12', true],
      ['i3', '2026-12-13', false],
    ]);
  });

  it('母任务名下 L2 子任务按日聚焦分桶：逾期与今天置顶、未来未开工折叠、已启动未来任务不埋没、已完成独立收起', () => {
    const today = '2026-12-10';
    const children = [
      { id: 'c-mon', title: '12/14 选题5', stage: 'confirm' as const, startAt: '2026-12-14T09:00', dueDate: '2026-12-14T21:00', updatedAt: '2026-12-10T08:00:00Z' },
      { id: 'c-fri-active', title: '12/11 选题2（提前启动）', stage: 'running' as const, startAt: '2026-12-11T09:00', dueDate: '2026-12-11T21:00', updatedAt: '2026-12-10T08:30:00Z' },
      { id: 'c-sat', title: '12/12 选题3', stage: 'confirm' as const, startAt: '2026-12-12T09:00', dueDate: '2026-12-12T21:00', updatedAt: '2026-12-10T08:00:00Z' },
      { id: 'c-today', title: '12/10 选题1', stage: 'confirm' as const, startAt: '2026-12-10T09:00', dueDate: '2026-12-10T21:00', updatedAt: '2026-12-10T09:00:00Z' },
      { id: 'c-overdue', title: '12/09 逾期补录', stage: 'confirm' as const, startAt: '2026-12-09T09:00', dueDate: '2026-12-09T21:00', updatedAt: '2026-12-09T09:00:00Z' },
      { id: 'c-unscheduled', title: '未排期备选', stage: 'confirm' as const, updatedAt: '2026-12-10T07:00:00Z' },
      { id: 'c-sun-manual', title: '12/13 手动进行中', stage: 'confirm' as const, workflowStatus: 'in_progress' as const, startAt: '2026-12-13T09:00', dueDate: '2026-12-13T21:00', updatedAt: '2026-12-10T07:30:00Z' },
      { id: 'c-done', title: '12/10 已发完', stage: 'done' as const, startAt: '2026-12-10T09:00', dueDate: '2026-12-10T21:00', updatedAt: '2026-12-10T10:00:00Z' },
    ];

    const res = partitionFanOutChildren(children, today);
    expect(res.actionableNow.map((x) => x.id)).toEqual(['c-overdue', 'c-today', 'c-fri-active', 'c-sun-manual', 'c-unscheduled']);
    expect(res.todayOrOverdue.map((x) => x.id)).toEqual(['c-overdue', 'c-today']);
    expect(res.upcoming.map((x) => x.id)).toEqual(['c-sat', 'c-mon']);
    expect(res.done.map((x) => x.id)).toEqual(['c-done']);
    expect(res.primaryActionTask?.id).toBe('c-overdue');
    expect(res.primaryActionBucket).toBe('overdue');
    expect(res.upcomingDateSpan).toBe('12/12 – 12/14');
  });

  it('全部卡片派发后隐藏冗余扇出预览卡，并安全解析继承自母任务的交接正文（含书名号与防误标）', () => {
    expect(shouldShowFanOutDispatchCard([])).toBe(false);
    expect(shouldShowFanOutDispatchCard([
      { itemId: '1', title: 'A', body: '', scheduleDate: '2026-12-10', alreadyDispatched: true, existingChildId: 'c1' },
      { itemId: '2', title: 'B', body: '', scheduleDate: '2026-12-11', alreadyDispatched: true, existingChildId: 'c2' },
    ])).toBe(false);
    expect(shouldShowFanOutDispatchCard([
      { itemId: '1', title: 'A', body: '', scheduleDate: '2026-12-10', alreadyDispatched: true, existingChildId: 'c1' },
      { itemId: '2', title: 'B', body: '', scheduleDate: '2026-12-11', alreadyDispatched: false },
    ])).toBe(true);

    const brief = extractInheritedBrief(
      '【来自母任务「本周「公域」短视频选题（L1）」派发】\n主题：12/10｜你只要比同行显得更专业\n\n原视频：https://www.douyin.com/video/7716854640385559834\n完整降重口播稿正文。',
    );
    expect(brief).toEqual({
      parentTitle: '本周「公域」短视频选题（L1）',
      topicTitle: '12/10｜你只要比同行显得更专业',
      body: '原视频：https://www.douyin.com/video/7716854640385559834\n完整降重口播稿正文。',
    });
    expect(extractInheritedBrief('写今天的朋友圈')).toBeNull();
    // 空正文标准头不泄露原始标记，非扇出普通子任务不误标为扇出交接，显式 isFanOut 保留原正文
    expect(resolveInheritedBrief('【来自母任务「周更」派发】\n')).toBeNull();
    expect(resolveInheritedBrief('这是一段超过四十个字的普通手动子任务需求说明，但并不是从母任务扇出卡片派发过来的。', { parentTitle: '普通母任务', isFanOut: false })).toBeNull();
    expect(resolveInheritedBrief('已拍板定稿正文', { parentTitle: '周更母任务', isFanOut: true })).toEqual({
      parentTitle: '周更母任务',
      topicTitle: '',
      body: '已拍板定稿正文',
    });
  });
});
