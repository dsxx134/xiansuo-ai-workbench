import { describe, expect, it } from 'vitest';
import { ACTIVE_DAY_END_HOUR, ACTIVE_DAY_START_HOUR, GANTT_WIDTH_BOUNDS, MAX_ATOMIC_SCHEDULE_HOURS, MAX_DAILY_FOCUS_HOURS, MAX_TASK_DEPTH, TASK_SCHEDULE_RULES_PROMPT, UNGROUPED, WORKFLOW_STATUSES, addHoursIso, ancestorPath, assessTaskScheduleGranularity, buildHourlyPresets, buildTaskForest, canReparent, clampGanttWidths, countActiveFilters, dateBucketOf, dayPeriodOf, defaultWorkflowStatus, deferScheduleToTomorrow, detectCoarseSchedules, detectScheduleOverlaps, detectScheduleRationalityIssues, effectiveTaskWorkflowStatus, filterTasks, flattenForest, flattenGroups, formatScheduleLabel, ganttBarOf, ganttWindow, getTaskViewRule, groupOrdered, groupResultsByStep, isTerminalWorkflowStatus, parentRollupOf, parentScheduleEnvelopeOf, parseCol, parseMode, partitionTreesByDone, resolveWorkflowStatus, scheduleBucketOf, scheduleDurationHours, setTaskViewRule, settleTaskProposal, sopProgressSummary, sortRows, sortTasksBy, applyChanges, changedIds, groupByTurn, groupNested, groupTasks, layoutChangeSchema, parseDims, sortTasks, stageOf, tasksViewPrefSchema, todayDueTasks, turnOf, type Layout, type TreeTask } from '@/lib/task-tree';
import { PRESET_CATEGORIES, buildTree, relateFolder, withPresets } from '@/lib/knowledge';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const layout: Layout[] = [
  { id: id(1), project: '内容获客', priority: 'high', horizon: 'short' },
  { id: id(2), project: '', priority: 'medium', horizon: 'short' },
  { id: id(3), project: '客户交付', priority: 'low', horizon: 'long' },
];
const task = (n: number, stage: TreeTask['stage'], updatedAt: string, extra: Partial<Layout> = {}): TreeTask => ({ id: id(n), project: '', priority: 'medium', horizon: 'short', stage, updatedAt, ...extra });

describe('任务清单：整理只改归属，不丢任务', () => {
  it('整理方案漏掉的任务原样保留，方案里不存在的任务不会被加进来', () => {
    const next = applyChanges(layout, [{ id: id(2), project: '内容获客' }, { id: id(99), project: '凭空多出来的' }]);
    expect(next.map((t) => t.id)).toEqual(layout.map((t) => t.id));
    expect(next[1]).toEqual({ id: id(2), project: '内容获客', priority: 'medium', horizon: 'short' });
    expect(next[0]).toEqual(layout[0]);
    expect(changedIds(layout, next)).toEqual([id(2)]);
  });
  it('整理只能动项目、优先级、长短期，带上别的字段会被拒绝', () => {
    expect(() => layoutChangeSchema.parse({ id: id(1), project: 'A', title: '改标题', state: {} })).toThrow();
    expect(() => layoutChangeSchema.parse({ id: id(1), priority: 'urgent' })).toThrow();
    expect(layoutChangeSchema.parse({ id: id(1), horizon: 'long' }).horizon).toBe('long');
  });
  it('把备份套回去，结构回到整理之前；备份之后新建的任务不受影响', () => {
    const organized = [...applyChanges(layout, [{ id: id(1), project: '乱分的', priority: 'low' }, { id: id(3), project: '' }]), { id: id(4), project: '新项目', priority: 'high' as const, horizon: 'short' as const }];
    const restored = applyChanges(organized, layout);
    expect(restored.slice(0, 3)).toEqual(layout);
    expect(restored[3]).toEqual(organized[3]);
  });
  it('移回“未归类”等于清空项目', () => { expect(applyChanges(layout, [{ id: id(1), project: UNGROUPED }])[0]?.project).toBe(''); });
});

describe('任务清单：共同状态与排序', () => {
  it('五种共同状态', () => {
    expect(stageOf({ status: 'confirming' })).toBe('confirm');
    expect(stageOf({ status: 'waiting', paused: true })).toBe('decide');
    expect(stageOf({ status: 'running' })).toBe('running');
    expect(stageOf({ status: 'running', paused: true })).toBe('paused');
    expect(stageOf({ status: 'done' })).toBe('done');
  });
  it('等我处理的排最前，其次进行中，最后已完成；同状态按最近变动排', () => {
    const sorted = sortTasks([task(1, 'done', '2026-12-05'), task(2, 'running', '2026-12-01'), task(3, 'decide', '2026-12-02'), task(4, 'running', '2026-12-04'), task(5, 'confirm', '2026-12-03')]);
    expect(sorted.map((t) => t.id)).toEqual([id(5), id(3), id(4), id(2), id(1)]);
  });
  it('四种视图用的是同一份任务：换视图后总数不变，未归类排在最后', () => {
    const tasks = [task(1, 'running', '2026-12-01', { project: '内容获客', priority: 'high' }), task(2, 'done', '2026-12-02'), task(3, 'decide', '2026-12-03', { project: '客户交付', horizon: 'long' }), task(4, 'paused', '2026-12-04', { project: '内容获客', priority: 'low' })];
    for (const view of ['project', 'status', 'priority', 'horizon'] as const) expect(groupTasks(tasks, view).reduce((n, g) => n + g.tasks.length, 0)).toBe(4);
    const byProject = groupTasks(tasks, 'project');
    expect(byProject.map((g) => g.label)).toEqual(['客户交付', '内容获客', UNGROUPED]);
    expect(groupTasks(tasks, 'priority').map((g) => g.key)).toEqual(['high', 'medium', 'low']);
  });
});

describe('知识库：预置分类', () => {
  it('预置的一级分类没有内容也显示，并排在自己加的分类前面，未分类在最后', () => {
    const tree = withPresets(buildTree([{ c: '供应商/合同' }, { c: '客户资料/大健康' }, { c: '' }], (x) => x.c));
    const names = tree.children.map((c) => c.name);
    expect(names.slice(0, PRESET_CATEGORIES.length)).toEqual([...PRESET_CATEGORIES]);
    expect(names.slice(-2)).toEqual(['供应商', '未分类']);
    expect(tree.children.find((c) => c.name === '客户资料')?.count).toBe(1);
    expect(tree.children.find((c) => c.name === '案例')?.count).toBe(0);
  });
});

describe('任务清单：多个条件级联分组', () => {
  const tasks = [
    task(1, 'running', '2026-01-01', { project: '内容获客', priority: 'high' }),
    task(2, 'done', '2026-01-02', { project: '内容获客', priority: 'low' }),
    task(3, 'confirm', '2026-01-03', { project: '客户交付', priority: 'high' }),
    task(4, 'running', '2026-01-04', { project: '' }),
  ];
  it('先按项目、再按优先级：每个项目里再分出优先级；任务一件不多一件不少', () => {
    const tree = groupNested(tasks, ['project', 'priority'], []);
    // 有事等我的项目排在前面
    expect(tree.map((g) => g.label)).toEqual(['客户交付', '内容获客', UNGROUPED]);
    expect(tree[1]?.children.map((g) => [g.label, g.tasks.length])).toEqual([['优先级 高', 1], ['优先级 低', 1]]);
    expect(tree.flatMap((g) => g.children.flatMap((c) => c.tasks)).length).toBe(tasks.length);
  });
  it('每一层可以单独倒序；未归类始终在最后', () => {
    const tree = groupNested(tasks, ['project', 'priority'], ['project', 'priority']);
    expect(tree.map((g) => g.label)).toEqual(['内容获客', '客户交付', UNGROUPED]);
    expect(tree[0]?.children.map((g) => g.label)).toEqual(['优先级 低', '优先级 高']);
  });
  it('地址里的分组条件：去掉不认识的和重复的，空的时候按项目', () => {
    expect(parseDims('priority,xx,project,priority')).toEqual(['priority', 'project']);
    expect(parseDims(undefined)).toEqual(['project']);
  });
});

describe('知识库：连接多个本地文件夹不打架', () => {
  const roots = [{ root: '公司资料', paths: ['客户/王总.md', '客户/李总.md', '产品/介绍.md'] }];
  it('选的是已连接文件夹里面的子文件夹：算已包含，不重复收', () => {
    expect(relateFolder('客户', ['王总.md', '李总.md'], roots)).toEqual({ kind: 'inside', root: '公司资料' });
  });
  it('选的是已连接文件夹的上一级：合并，并给出原路径要接上的前缀', () => {
    expect(relateFolder('全部', ['公司资料/客户/王总.md', '公司资料/客户/李总.md', '公司资料/产品/介绍.md', '别的/x.md'], roots)).toEqual({ kind: 'parent', root: '公司资料', prefix: '公司资料/' });
  });
  it('只是名字或个别文件碰巧相同的另一个文件夹：当作新的', () => {
    expect(relateFolder('客户', ['王总.md', '张总.md'], roots)).toEqual({ kind: 'new' });
    expect(relateFolder('别的项目', ['产品/介绍.md'], roots)).toEqual({ kind: 'new' });
  });
  it('重新连接同一个文件夹：当作同步', () => {
    expect(relateFolder('公司资料', ['客户/王总.md', '新文件.md'], roots)).toEqual({ kind: 'same', root: '公司资料' });
  });
});

describe('任务清单默认视图：现在轮到谁', () => {
  it('等我确认、等我决定、停住的都归到「等我处理」；进行中归 AI；做完的归已完成', () => {
    const g = groupByTurn([task(1, 'confirm', '2026-01-01'), task(2, 'decide', '2026-01-02'), task(3, 'paused', '2026-01-03'), task(4, 'running', '2026-01-04'), task(5, 'done', '2026-01-05')]);
    expect(g.mine.map((t) => t.id)).toEqual([id(3), id(2), id(1)]);
    expect(g.ai.map((t) => t.id)).toEqual([id(4)]);
    expect(g.done.map((t) => t.id)).toEqual([id(5)]);
  });
  it('一件任务只出现在一段里，一件不少', () => {
    const all = [task(1, 'confirm', 'a'), task(2, 'running', 'b'), task(3, 'done', 'c'), task(4, 'decide', 'd')];
    const g = groupByTurn(all);
    expect([...g.mine, ...g.ai, ...g.done].map((t) => t.id).sort()).toEqual(all.map((t) => t.id).sort());
    expect(turnOf('paused')).toBe('mine');
  });
});

describe('任务清单：画册、表格和 AI 的新建/删除方案', () => {
  const rows = [
    { ...task(1, 'running', '2026-12-03', { project: '内容获客', priority: 'low' }), title: '乙' },
    { ...task(2, 'decide', '2026-12-01', { project: '', priority: 'high' }), title: '甲' },
    { ...task(3, 'done', '2026-12-02', { project: '客户交付', priority: 'medium', horizon: 'long' }), title: '丙' },
  ];
  it('多层分组摊平成最里面一层，带一路的组名，一件任务不丢不重', () => {
    const flat = flattenGroups(groupNested(rows, ['project', 'status'], []));
    expect(flat.flatMap((g) => g.tasks.map((t) => t.id)).sort()).toEqual(rows.map((t) => t.id).sort());
    expect(flat.every((g) => g.path.length === 2)).toBe(true);
    expect(flat.at(-1)?.path[0]).toBe(UNGROUPED);
  });
  it('点列头排序：优先级高在前，倒序反过来；按项目排时未归类永远最后', () => {
    expect(sortRows(rows, 'priority', false).map((t) => t.title)).toEqual(['甲', '丙', '乙']);
    expect(sortRows(rows, 'priority', true).map((t) => t.title)).toEqual(['乙', '丙', '甲']);
    expect(sortRows(rows, 'project', true).at(-1)?.title).toBe('甲');
    expect(sortRows(rows, 'updated', true).map((t) => t.title)).toEqual(['乙', '丙', '甲']);
  });
  it('看法和列名写错时当作没写', () => { expect(parseMode('gallery')).toBe('gallery'); expect(parseMode('x')).toBeUndefined(); expect(parseCol('stage')).toBe('stage'); expect(parseCol('drop')).toBeUndefined(); });
  it('AI 的方案只认清单里真有的任务；新建最多三件，太短的不算', () => {
    const got = settleTaskProposal({ task_new: ['下周直播预告，写三条朋友圈', '好', '下周直播预告，写三条朋友圈', 'b 事情一件', 'c 事情一件', 'd 事情一件'], task_delete: [2, 2, 99, 0, 1.5] }, [id(1), id(2)]);
    expect(got.create).toEqual(['下周直播预告，写三条朋友圈', 'b 事情一件', 'c 事情一件']);
    expect(got.remove).toEqual([id(2)]);
  });
});

describe('任务清单：6 层母子级联、日期分桶与多维排序筛选', () => {
  it('母子级联最多支持 6 层：允许挂到第 6 层，第 7 层、自挂和成环均被拒绝', () => {
    const chain: Layout[] = Array.from({ length: 7 }, (_, i) => ({
      id: id(i + 1),
      project: '行动营',
      priority: 'medium',
      horizon: 'short',
      ...(i > 0 && i < 5 ? { parentId: id(i) } : {}),
    }));
    // 当前 1->2->3->4->5 共 5 层，把 6 挂到 5 下面（第 6 层）允许
    expect(canReparent(chain, id(6), id(5)).ok).toBe(true);
    const six = applyChanges(chain, [{ id: id(6), parentId: id(5) }]);
    expect(six.find((t) => t.id === id(6))?.parentId).toBe(id(5));
    // 把 7 挂到 6 下面（第 7 层）拒绝
    expect(canReparent(six, id(7), id(6)).ok).toBe(false);
    // 把 带子树的 4（高度=3: 4->5->6）挂到 2（深度=2）会 2+3=5 <= 6（允许）；挂到 5 会成环（拒绝）
    expect(canReparent(six, id(4), id(5)).ok).toBe(false);
    expect(canReparent(six, id(4), id(4)).ok).toBe(false);
    // 尝试非法第 7 层改动时原状保留，不丢任务
    const rejected = applyChanges(six, [{ id: id(7), parentId: id(6) }]);
    expect(rejected.find((t) => t.id === id(7))?.parentId).toBeUndefined();
    expect(MAX_TASK_DEPTH).toBe(6);
  });

  it('构建母子森林与祖先路径，筛选隐藏父任务时子任务自动提升为可见根节点', () => {
    const rows: (TreeTask & { title: string })[] = [
      { ...task(1, 'running', '2026-12-08', { project: '直播', priority: 'high' }), title: 'Day 2 直播' },
      { ...task(2, 'done', '2026-12-08', { project: '直播', parentId: id(1) }), title: 'PPT 制作' },
      { ...task(3, 'decide', '2026-12-08', { project: '直播', parentId: id(2) }), title: '氛围组话术' },
    ];
    const forest = buildTaskForest(rows);
    expect(forest).toHaveLength(1);
    expect(forest[0]?.stats).toEqual({ total: 2, done: 1, mine: 1 });
    expect(forest[0]?.children[0]?.children[0]?.depth).toBe(3);

    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(ancestorPath(byId, id(3))).toEqual(['Day 2 直播', 'PPT 制作']);

    // 只传子节点也绝不丢失
    const partialForest = buildTaskForest([rows[2]!]);
    expect(partialForest).toHaveLength(1);
    expect(partialForest[0]?.depth).toBe(1);
  });

  it('日期分桶区分已逾期/今天/明天/本周/更晚/往期已完成/未排期，倒序时未排期始终垫底', () => {
    const today = '2026-12-08'; // 周二
    expect(dateBucketOf('2026-12-07', 'running', today)).toBe('overdue');
    expect(dateBucketOf('2026-12-07', 'done', today)).toBe('past');
    expect(dateBucketOf('2026-12-08', 'confirm', today)).toBe('today');
    expect(dateBucketOf('2026-12-09', 'running', today)).toBe('tomorrow');
    expect(dateBucketOf('2026-12-13', 'running', today)).toBe('week');
    expect(dateBucketOf('2026-12-20', 'running', today)).toBe('later');
    expect(dateBucketOf(null, 'running', today)).toBe('none');

    const rows: TreeTask[] = [
      task(1, 'running', '2026-12-08', { dueDate: '2026-12-08' }),
      task(2, 'running', '2026-12-08', { dueDate: '2026-12-07' }),
      task(3, 'running', '2026-12-08'),
    ];
    expect(groupTasks(rows, 'date', today).map((g) => g.key)).toEqual(['overdue', 'today', 'none']);
    expect(groupOrdered(rows, 'date', true, today).map((g) => g.key)).toEqual(['today', 'overdue', 'none']);
  });

  it('统一排序与多维筛选：按计划日期排序未排期永远垫底；支持日期/SOP/隐藏已完成/层级组合过滤', () => {
    const today = '2026-12-08';
    const rows: TreeTask[] = [
      { ...task(1, 'running', '2026-12-08T10:00:00Z', { project: '直播', priority: 'low', dueDate: '2026-12-10' }), title: '后发', sop: 'SOP-A', done: 1, total: 4 },
      { ...task(2, 'decide', '2026-12-08T08:00:00Z', { project: '直播', priority: 'high', dueDate: '2026-12-08', parentId: id(1) }), title: '先发', sop: 'SOP-A', done: 3, total: 4 },
      { ...task(3, 'done', '2026-12-08T12:00:00Z', { project: '私域', priority: 'high' }), title: '未排期已完成', sop: 'SOP-B', done: 2, total: 2 },
    ];
    expect(sortTasksBy(rows, 'dueDate', false, today).map((t) => t.id)).toEqual([id(2), id(1), id(3)]);
    expect(sortTasksBy(rows, 'dueDate', true, today).map((t) => t.id)).toEqual([id(1), id(2), id(3)]);
    expect(sortTasksBy(rows, 'progress', false, today).map((t) => t.id)).toEqual([id(3), id(2), id(1)]);
    expect(sortTasksBy(rows, 'smart', false, today).map((t) => t.id)).toEqual([id(2), id(1), id(3)]);

    const f1 = filterTasks(rows, { hideDone: true, date: 'today', sop: 'SOP-A' }, today);
    expect(f1.map((t) => t.id)).toEqual([id(2)]);
    const fRoot = filterTasks(rows, { level: 'root' }, today);
    expect(fRoot.map((t) => t.id)).toEqual([id(1), id(3)]);
    expect(countActiveFilters({ hideDone: true, date: 'today', q: '先发' })).toBe(3);
  });

  it('开始和截止时间支持精确到小时：过点标逾期、同日按小时排序、时段文案可读', () => {
    const today = '2026-12-08';
    const nowIso = '2026-12-08T18:50';
    // 同日过点即逾期，晚于当前小时为今天
    expect(dateBucketOf('2026-12-08T18:00', 'running', today, nowIso)).toBe('overdue');
    expect(dateBucketOf('2026-12-08T20:00', 'running', today, nowIso)).toBe('today');
    expect(dateBucketOf('2026-12-08T18:00', 'done', today, nowIso)).toBe('past');

    // startAt / dueDate 保存、校验与小时递增
    expect(addHoursIso('2026-12-08T23:00', 2)).toBe('2026-12-09T01:00');
    const next = applyChanges(layout, [{ id: id(1), startAt: '2026-12-08T19:00', dueDate: '2026-12-08T21:00' }]);
    expect(changedIds(layout, next)).toEqual([id(1)]);
    expect(next[0]?.startAt).toBe('2026-12-08T19:00');
    expect(next[0]?.dueDate).toBe('2026-12-08T21:00');

    // 同日按小时早到晚排序
    const timed: TreeTask[] = [
      task(1, 'running', '2026-12-08', { dueDate: '2026-12-08T21:00' }),
      task(2, 'running', '2026-12-08', { startAt: '2026-12-08T19:00', dueDate: '2026-12-08T20:00' }),
      task(3, 'running', '2026-12-08'),
    ];
    expect(sortTasksBy(timed, 'dueDate', false, today, nowIso).map((t) => t.id)).toEqual([id(2), id(1), id(3)]);

    // 时段文案
    expect(formatScheduleLabel('2026-12-08T19:00', '2026-12-08T21:00', today, nowIso)).toBe('今天 19:00–21:00');
    expect(formatScheduleLabel(null, '2026-12-08T20:00', today, nowIso)).toBe('截止 今天 20:00');
    expect(formatScheduleLabel(null, '2026-12-08T14:00', today, nowIso)).toBe('逾期 今天 14:00');
    expect(formatScheduleLabel('2026-12-09T09:00', null, today, nowIso)).toBe('明天 09:00 开始');
  });

  it('甘特视图纯规则：按天 14 列 / 按小时 24 列、起止小时条定位与视野外判定、森林摊平', () => {
    expect(parseMode('gantt')).toBe('gantt');
    const today = '2026-12-08';
    const dayWin = ganttWindow([], 'day', today, today);
    expect(dayWin.cols).toHaveLength(14);
    expect(dayWin.startDate).toBe('2026-12-06');
    expect(dayWin.endDate).toBe('2026-12-19');

    const hourWin = ganttWindow([], 'hour', today, today);
    expect(hourWin.cols).toHaveLength(24);
    expect(hourWin.cols[0]?.label).toBe('00:00');
    expect(hourWin.cols[23]?.label).toBe('23:00');

    // 未排期返回 null
    expect(ganttBarOf({ startAt: null, dueDate: null }, hourWin.startMs, hourWin.endMs)).toBeNull();
    // 12:00 - 18:00 恰好在 24h 窗口的 50%..75%
    const bar = ganttBarOf({ startAt: '2026-12-08T12:00', dueDate: '2026-12-08T18:00' }, hourWin.startMs, hourWin.endMs);
    expect(bar?.visible).toBe(true);
    if (bar?.visible) {
      expect(Math.round(bar.leftPct)).toBe(50);
      expect(Math.round(bar.widthPct)).toBe(25);
    }
    // 视野外左右判定
    expect(ganttBarOf({ startAt: '2026-12-01T09:00', dueDate: '2026-12-01T11:00' }, hourWin.startMs, hourWin.endMs)).toMatchObject({ visible: false, side: 'left' });
    expect(ganttBarOf({ startAt: '2026-12-20T09:00', dueDate: '2026-12-20T11:00' }, hourWin.startMs, hourWin.endMs)).toMatchObject({ visible: false, side: 'right' });

    // 森林前序摊平保留 depth 与 subtreeIds
    const flat = flattenForest(buildTaskForest([
      task(1, 'running', '2026-12-08'),
      task(2, 'done', '2026-12-08', { parentId: id(1) }),
    ]));
    expect(flat.map((r) => [r.task.id, r.depth, r.subtreeIds])).toEqual([
      [id(1), 1, [id(2)]],
      [id(2), 2, []],
    ]);
  });
});

describe('任务清单：HiFox 风格工作流状态与视图偏好保存', () => {
  it('未手动指定时由引擎阶段自动推导出默认工作流状态，显式设定后优先生效并可清空恢复', () => {
    expect(defaultWorkflowStatus('confirm')).toBe('todo');
    expect(defaultWorkflowStatus('running')).toBe('in_progress');
    expect(defaultWorkflowStatus('decide')).toBe('review');
    expect(defaultWorkflowStatus('paused')).toBe('backlog');
    expect(defaultWorkflowStatus('done')).toBe('done');
    expect(resolveWorkflowStatus('testing', 'running')).toBe('testing');
    expect(resolveWorkflowStatus(null, 'decide')).toBe('review');
    expect(isTerminalWorkflowStatus('canceled')).toBe(true);
    expect(isTerminalWorkflowStatus('testing')).toBe(false);

    const assigned = applyChanges(layout, [{ id: id(1), workflowStatus: 'testing' }]);
    expect(changedIds(layout, assigned)).toEqual([id(1)]);
    expect(assigned[0]?.workflowStatus).toBe('testing');

    const cleared = applyChanges(assigned, [{ id: id(1), workflowStatus: null }]);
    expect(changedIds(assigned, cleared)).toEqual([id(1)]);
    expect(cleared[0]?.workflowStatus).toBeUndefined();
  });

  it('按工作流状态分组、排序、筛选（含待测试/待验收/已取消）均完整一致', () => {
    const today = '2026-12-08';
    const rows: (TreeTask & { title: string })[] = [
      { ...task(1, 'running', '2026-12-08', { workflowStatus: 'testing' }), title: 'A' },
      { ...task(2, 'decide', '2026-12-08'), title: 'B' }, // review
      { ...task(3, 'confirm', '2026-12-08', { workflowStatus: 'canceled' }), title: 'C' },
      { ...task(4, 'paused', '2026-12-08'), title: 'D' }, // backlog
    ];
    expect(WORKFLOW_STATUSES).toHaveLength(7);
    expect(groupTasks(rows, 'status', today).map((g) => g.key)).toEqual(['backlog', 'testing', 'review', 'canceled']);
    expect(sortRows(rows, 'stage', false).map((t) => t.id)).toEqual([id(4), id(1), id(2), id(3)]);
    expect(filterTasks(rows, { workflowStatus: 'testing' }, today).map((t) => t.id)).toEqual([id(1)]);
    expect(filterTasks(rows, { hideDone: true }, today).map((t) => t.id)).toEqual([id(1), id(2), id(4)]);
    expect(countActiveFilters({ workflowStatus: 'review', hideDone: true })).toBe(2);

    // 兼容旧版单条平铺格式迁移到对应 viewKind，且仅影响该视图
    const legacy = tasksViewPrefSchema.parse({
      viewKind: 'gantt',
      by: ['project', 'date'],
      desc: ['project'],
      sortKey: 'dueDate',
      sortDesc: true,
      filter: { workflowStatus: 'testing', hideDone: true },
    });
    expect(getTaskViewRule(legacy, 'gantt')?.sortKey).toBe('dueDate');
    expect(getTaskViewRule(legacy, 'gantt')?.filter.workflowStatus).toBe('testing');
    expect(getTaskViewRule(legacy, 'table')).toBeNull();
    expect(getTaskViewRule(legacy, 'list')).toBeNull();

    // 每个视图独立保存与清除，互不复用
    const withTable = setTaskViewRule(legacy, 'table', {
      by: ['status'],
      desc: [],
      sortKey: 'priority',
      sortDesc: false,
      filter: { priority: 'high' },
      tableSort: 'priority',
      tableDir: 'desc',
    });
    expect(getTaskViewRule(withTable, 'gantt')?.sortKey).toBe('dueDate');
    expect(getTaskViewRule(withTable, 'table')?.tableSort).toBe('priority');

    const afterResetGantt = setTaskViewRule(withTable, 'gantt', null);
    expect(getTaskViewRule(afterResetGantt, 'gantt')).toBeNull();
    expect(getTaskViewRule(afterResetGantt, 'table')?.sortKey).toBe('priority');

    expect(setTaskViewRule(afterResetGantt, 'table', null)).toBeNull();
  });

  it('甘特列宽裁剪（clampGanttWidths）：默认值、上下界与非法值兜底正确', () => {
    expect(clampGanttWidths()).toEqual({
      leftWidth: GANTT_WIDTH_BOUNDS.leftDefault,
      dayColWidth: GANTT_WIDTH_BOUNDS.dayDefault,
      hourColWidth: GANTT_WIDTH_BOUNDS.hourDefault,
    });
    expect(clampGanttWidths({ leftWidth: 50, dayColWidth: 999, hourColWidth: Number.NaN })).toEqual({
      leftWidth: GANTT_WIDTH_BOUNDS.leftMin,
      dayColWidth: GANTT_WIDTH_BOUNDS.dayMax,
      hourColWidth: GANTT_WIDTH_BOUNDS.hourDefault,
    });
  });

  it('跨多天任务按开始日期自动排桶与切换工作流状态，不把今天要开始的任务漏进本周内', () => {
    const shortVideo = task(10, 'confirm', '2026-12-08', {
      startAt: '2026-12-09T09:00',
      dueDate: '2026-12-13T22:00',
    });
    // 12/08 看来：明天开始，状态为待开始
    expect(scheduleBucketOf(shortVideo, '2026-12-08', '2026-12-08T18:00')).toBe('tomorrow');
    expect(resolveWorkflowStatus(shortVideo.workflowStatus, shortVideo.stage, shortVideo, '2026-12-08')).toBe('todo');
    // 12/09 到了开始日：自动归入「今天」，状态自动变为「进行中」
    expect(scheduleBucketOf(shortVideo, '2026-12-09', '2026-12-09T18:56')).toBe('today');
    expect(resolveWorkflowStatus(shortVideo.workflowStatus, shortVideo.stage, shortVideo, '2026-12-09')).toBe('in_progress');
    // 12/11 仍在区间内：持续在「今天」和「进行中」
    expect(scheduleBucketOf(shortVideo, '2026-12-11', '2026-12-11T10:00')).toBe('today');
    expect(resolveWorkflowStatus(shortVideo.workflowStatus, shortVideo.stage, shortVideo, '2026-12-11')).toBe('in_progress');
    // 12/14 过截止日未完成：自动变「已逾期」
    expect(scheduleBucketOf(shortVideo, '2026-12-14', '2026-12-14T09:00')).toBe('overdue');

    // 仅设今天开始时间、无截止日：全天都在「今天」，不会在下午被误判逾期
    const startOnly = task(11, 'confirm', '2026-12-09', { startAt: '2026-12-09T09:00' });
    expect(scheduleBucketOf(startOnly, '2026-12-09', '2026-12-09T18:56')).toBe('today');
    expect(formatScheduleLabel(startOnly.startAt, null, '2026-12-09', '2026-12-09T18:56', 'confirm')).toBe('今天 09:00 开始');

    // 显式手动设定的状态不被自动日期状态覆盖
    expect(resolveWorkflowStatus('backlog', 'confirm', shortVideo, '2026-12-09')).toBe('backlog');
  });

  it('全视图统一母子挂载：按日期分组、按轮次分段与已完成切分均不拆散母子树；甘特支持按母节点折叠子树', () => {
    const today = '2026-12-09';
    const parent = task(1, 'confirm', '2026-12-09', { project: '发售', startAt: '2026-12-11T09:00', dueDate: '2026-12-11T22:00' });
    const childWeek = task(2, 'confirm', '2026-12-09', { project: '发售', parentId: id(1), dueDate: '2026-12-11' });
    const childUnscheduled = task(3, 'done', '2026-12-09', { project: '发售', parentId: id(1) });
    // 母任务在 12/11（本周内），子任务含未排期与已完成：整棵树完整留在「本周内」，不拆散、不丢不重
    const byDate1 = groupTasks([parent, childWeek, childUnscheduled], 'date', today);
    expect(byDate1.map((g) => g.key)).toEqual(['week']);
    expect(byDate1[0]?.tasks.map((t) => t.id).sort()).toEqual([id(1), id(2), id(3)]);

    // 一旦名下有今天要开始的子任务，整棵树自动浮到「今天」，同时保持母子完整挂靠
    const childToday = task(4, 'confirm', '2026-12-09', { project: '发售', parentId: id(1), startAt: '2026-12-09T14:00', dueDate: '2026-12-10T18:00' });
    const byDate2 = groupTasks([parent, childWeek, childUnscheduled, childToday], 'date', today);
    expect(byDate2.map((g) => g.key)).toEqual(['today']);
    expect(byDate2[0]?.tasks).toHaveLength(4);

    // 清单（groupByTurn）与任务树（partitionTreesByDone）都保留已完成子任务在活跃母任务名下
    const byTurn = groupByTurn([parent, childWeek, childUnscheduled], 'updated', false, today);
    expect(byTurn.mine.map((t) => t.id).sort()).toEqual([id(1), id(2), id(3)]);
    expect(byTurn.done).toEqual([]);
    const split = partitionTreesByDone([parent, childWeek, childUnscheduled]);
    expect(split.active).toHaveLength(3);
    expect(split.done).toHaveLength(0);

    // 甘特折叠：折叠母任务后隐藏所有子行，但保留 hasChildren 与完整 subtreeIds 供汇总条使用
    const forest = buildTaskForest([parent, childWeek, childUnscheduled, childToday]);
    const collapsed = flattenForest(forest, new Set([id(1)]));
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.hasChildren).toBe(true);
    expect(collapsed[0]?.subtreeIds.sort()).toEqual([id(2), id(3), id(4)]);
  });

  it('产出物按 stepId 严格挂在对应 SOP 步骤下并恢复原有序号正序，历史空 stepId 按标题兜底归属', () => {
    const steps = [
      { id: 's1', title: '定选题方向', status: 'done' },
      { id: 's2', title: '写成稿', status: 'doing' },
      { id: 's3', title: '手机发布', status: 'todo' },
    ];
    const order = {
      s1: ['方向 1（11:00 用户圈）', '方向 2（14:00 干货圈）', '方向 3（17:00 认知圈）'],
      s2: ['建议 11:00 发｜用户圈', '建议 14:00 发｜干货圈'],
    };
    const results = [
      { id: 'r3', stepId: 's1', title: '方向 3（17:00 认知圈）', createdAt: '2026-12-09' },
      { id: 'r1', stepId: '', title: '方向 1（11:00 用户圈）', createdAt: '2026-12-09' }, // 历史空 stepId
      { id: 'r2', stepId: 's1', title: '方向 2（14:00 干货圈）', createdAt: '2026-12-09' },
      { id: 'r5', stepId: 's2', title: '建议 14:00 发｜干货圈', createdAt: '2026-12-09' },
      { id: 'r4', stepId: 's2', title: '建议 11:00 发｜用户圈', createdAt: '2026-12-09' },
      { id: 'rx', stepId: '', title: '无法归属的旧文档', createdAt: '2026-12-09' },
    ];
    const grouped = groupResultsByStep(steps, results, order);
    expect(grouped.byStep['s1']?.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(grouped.byStep['s2']?.map((r) => r.id)).toEqual(['r4', 'r5']);
    expect(grouped.byStep['s3']).toEqual([]);
    expect(grouped.unmapped.map((r) => r.id)).toEqual(['rx']);

    expect(sopProgressSummary({ sop: '不销而销朋友圈日更', steps, stage: 'decide' })).toBe('SOP：不销而销朋友圈日更 · 当前第 2/3 步（写成稿 · 待确认）');
    expect(sopProgressSummary({ sop: '不销而销朋友圈日更', steps, stage: 'confirm' })).toBe('SOP：不销而销朋友圈日更 · 尚未确认开始（共 3 步）');
    expect(sopProgressSummary({ sop: '不销而销朋友圈日更', steps, stage: 'done' })).toBe('SOP：不销而销朋友圈日更 · 全部 3 步已完成');
  });

  it('今日待开工提醒与母子状态联动：不漏掉今日未开工任务、L2 推进拉升 L1、全终态提示收口且尊重人工终态', () => {
    const today = '2026-12-09';
    const nowIso = '2026-12-09T19:00';
    const overdueUnstarted = task(1, 'confirm', '2026-12-08', { priority: 'medium', dueDate: '2026-12-08T18:00' });
    const todayRangeUnstarted = task(2, 'confirm', '2026-12-09', { priority: 'high', startAt: '2026-12-09T10:00', dueDate: '2026-12-13T21:00' });
    const alreadyRunning = task(3, 'running', '2026-12-09', { startAt: '2026-12-09T10:00', dueDate: '2026-12-09T22:00' });
    const tomorrowTask = task(4, 'confirm', '2026-12-09', { startAt: '2026-12-10T10:00', dueDate: '2026-12-10T18:00' });
    const manualCanceled = task(5, 'confirm', '2026-12-09', { startAt: '2026-12-09T10:00', workflowStatus: 'canceled' });

    // 即使 todayRangeUnstarted 到达开始日展示态变为 in_progress，因尚未真正开工（stage=confirm），仍被今日待开工捕获，且逾期排最前
    const due = todayDueTasks([overdueUnstarted, todayRangeUnstarted, alreadyRunning, tomorrowTask, manualCanceled], today, nowIso);
    expect(due.map((t) => t.id)).toEqual([id(1), id(2)]);

    // 一键顺延明天保留起止跨度（4 天跨度顺延为 12-10 → 12-14）
    expect(deferScheduleToTomorrow(todayRangeUnstarted, today)).toEqual({
      startAt: '2026-12-10T10:00',
      dueDate: '2026-12-14T21:00',
    });

    // 母子状态联动：任一 L2 推进中 -> L1 自动呈现 active/in_progress，且不再误报为「未开工」
    const l1 = task(10, 'confirm', '2026-12-09', { startAt: '2026-12-09T09:00', dueDate: '2026-12-15T21:00' });
    const l2a = task(11, 'running', '2026-12-09', { parentId: id(10), startAt: '2026-12-09T10:00' });
    const l2b = task(12, 'confirm', '2026-12-09', { parentId: id(10), startAt: '2026-12-10T10:00' });
    const rollupActive = parentRollupOf([l1, l2a, l2b], id(10), today);
    expect(rollupActive.state).toBe('active');
    expect(effectiveTaskWorkflowStatus(l1, [l1, l2a, l2b], today)).toBe('in_progress');
    expect(todayDueTasks([l1, l2a, l2b], today, nowIso).map((t) => t.id)).toEqual([]);

    // 全部 L2 到达终态（混合 done + canceled）-> L1 返回 ready_to_close 提示收口，绝不自动改成 done
    const l2aDone = task(11, 'done', '2026-12-09', { parentId: id(10) });
    const l2bCanceled = task(12, 'confirm', '2026-12-09', { parentId: id(10), workflowStatus: 'canceled' });
    const rollupClose = parentRollupOf([l1, l2aDone, l2bCanceled], id(10), today);
    expect(rollupClose.state).toBe('ready_to_close');
    expect(rollupClose.doneCount).toBe(1);
    expect(rollupClose.canceledCount).toBe(1);
    expect(effectiveTaskWorkflowStatus(l1, [l1, l2aDone, l2bCanceled], today)).toBe('review');

    // 机主手动将 L1 设为已取消或已完成 -> 尊重人工覆盖，不被联动冲掉
    const l1Canceled = task(10, 'confirm', '2026-12-09', { workflowStatus: 'canceled' });
    expect(parentRollupOf([l1Canceled, l2a], id(10), today).state).toBe('none');
    expect(effectiveTaskWorkflowStatus(l1Canceled, [l1Canceled, l2a], today)).toBe('canceled');
  });

  it('小时排期细化纯规则：单卡 <=3h 校验、09-23 活跃甘特窗、L1 母任务豁免与包络汇总、同日小时撞车检测', () => {
    const today = '2026-12-10';
    // 1. 预设全是 1–2 小时精确时段，无 09:00–23:00 或 >3h 大块
    const presets = buildHourlyPresets(today, new Date(2026, 11, 10, 10, 15));
    expect(presets.length).toBeGreaterThanOrEqual(6);
    for (const p of presets) {
      const dur = scheduleDurationHours(p.startAt, p.dueDate);
      expect(dur).toBeGreaterThanOrEqual(1);
      expect(dur).toBeLessThanOrEqual(MAX_ATOMIC_SCHEDULE_HOURS);
    }

    // 2. 活跃小时甘特窗 09:00–23:00（15 列，带上午/下午/晚间标记），默认调用仍保持 24h 兼容
    const activeWin = ganttWindow([], 'hour', today, today, { startHour: ACTIVE_DAY_START_HOUR, endHour: ACTIVE_DAY_END_HOUR });
    expect(activeWin.cols).toHaveLength(15);
    expect(activeWin.cols[0]).toMatchObject({ label: '09:00', sub: '上午' });
    expect(activeWin.cols.find((c) => c.label === '14:00')?.sub).toBe('下午');
    expect(activeWin.cols.find((c) => c.label === '19:00')?.sub).toBe('晚间');
    expect(dayPeriodOf('2026-12-10T10:00')).toBe('morning');
    expect(dayPeriodOf('2026-12-10T15:00')).toBe('afternoon');
    expect(dayPeriodOf('2026-12-10T20:00')).toBe('evening');

    // 3. 原子任务 09:00–23:00（14h）与缺小时纯日期均被判太泛；<=3h 放行；L1 母任务有子任务时放行
    expect(
      assessTaskScheduleGranularity({ startAt: '2026-12-10T09:00', dueDate: '2026-12-10T23:00', status: 'running' }),
    ).toMatchObject({ ok: false, issue: 'too_broad', durationHours: 14 });
    expect(
      assessTaskScheduleGranularity({ startAt: '2026-12-10', dueDate: '2026-12-10', status: 'running' }),
    ).toMatchObject({ ok: false, issue: 'missing_hour' });
    expect(
      assessTaskScheduleGranularity({ startAt: '2026-12-10T14:00', dueDate: '2026-12-10T16:00', status: 'running' }),
    ).toMatchObject({ ok: true, issue: null, durationHours: 2 });
    expect(
      assessTaskScheduleGranularity(
        { startAt: '2026-12-10T09:00', dueDate: '2026-12-10T23:00', status: 'running' },
        { hasChildren: true },
      ),
    ).toMatchObject({ ok: true, issue: null });

    // 4. 批量检测泛排期与同日小时撞车（已完成/取消/L1母任务不误报）
    const candidates = [
      { id: id(1), title: 'L1发售母任务', status: 'confirming', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T23:00' },
      { id: id(2), title: 'L2发海报', parentId: id(1), status: 'confirming', startAt: '2026-12-10T10:00', dueDate: '2026-12-10T12:00' },
      { id: id(3), title: 'L2写朋友圈', parentId: id(1), status: 'confirming', startAt: '2026-12-10T11:00', dueDate: '2026-12-10T13:00' },
      { id: id(4), title: '泛排期原子卡', status: 'confirming', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T23:00' },
      { id: id(5), title: '已完成泛卡', status: 'done', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T23:00' },
    ];
    expect(detectCoarseSchedules(candidates).map((x) => x.id)).toEqual([id(4)]);
    const overlaps = detectScheduleOverlaps(candidates);
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]).toMatchObject({ dateKey: '2026-12-10', overlapWindow: '11:00–12:00' });

    // 5. L1 母任务时间包络自动汇总下级子任务最早开始到最晚截止
    const env = parentScheduleEnvelopeOf(
      [
        { id: id(1), parentId: null, startAt: null, dueDate: null, workflowStatus: null },
        { id: id(2), parentId: id(1), startAt: '2026-12-10T10:00', dueDate: '2026-12-10T12:00', workflowStatus: null },
        { id: id(3), parentId: id(1), startAt: '2026-12-10T20:00', dueDate: '2026-12-10T22:00', workflowStatus: null },
      ],
      id(1),
    );
    expect(env).toEqual({ startAt: '2026-12-10T10:00', dueDate: '2026-12-10T22:00', childCount: 2 });
  });

  it('排期合理性 5 条规则：单日超载、硬锚点缺缓冲、前后置倒挂、逾期扎堆、晚间高脑力及健康排期零误报', () => {
    const nowMs = new Date(2026, 11, 10, 8, 30).getTime(); // 2026-12-10 08:30 本地时间

    // 1. daily_overload：单日原子工时 > 7h 报警（L1 母任务不重复计数）
    const overloadIssues = detectScheduleRationalityIssues(
      [
        { id: id(1), title: '12-10｜母任务', status: 'confirming', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T21:00' },
        { id: id(2), title: '12-10｜客户访谈A', parentId: id(1), status: 'confirming', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T11:00' },
        { id: id(3), title: '12-10｜客户访谈B', parentId: id(1), status: 'confirming', startAt: '2026-12-10T11:00', dueDate: '2026-12-10T13:00' },
        { id: id(4), title: '12-10｜社群答疑', status: 'confirming', startAt: '2026-12-10T14:00', dueDate: '2026-12-10T16:00' },
        { id: id(5), title: '12-10｜私域回访', status: 'confirming', startAt: '2026-12-10T16:00', dueDate: '2026-12-10T18:00' },
      ],
      nowMs,
    );
    expect(MAX_DAILY_FOCUS_HOURS).toBe(7);
    expect(overloadIssues.some((x) => x.kind === 'daily_overload' && x.severity === 'warn' && x.dateKey === '2026-12-10')).toBe(true);
    expect(overloadIssues.find((x) => x.kind === 'daily_overload')?.taskIds).toHaveLength(4);

    // 2. anchor_no_buffer：20:00 直播硬锚点前 1h 内结束的筹备/PPT/海报任务触发预警；17:00-19:00 与 22:00-23:00 复盘不误报
    const anchorIssues = detectScheduleRationalityIssues(
      [
        { id: id(10), title: '12-10｜行动营发售', status: 'confirming', startAt: '2026-12-10T17:00', dueDate: '2026-12-10T23:00' },
        { id: id(11), title: '12-10｜直播备课与PPT终稿', parentId: id(10), status: 'confirming', startAt: '2026-12-10T18:00', dueDate: '2026-12-10T19:30' },
        { id: id(12), title: '12-10｜行动营正式直播', parentId: id(10), status: 'confirming', startAt: '2026-12-10T20:00', dueDate: '2026-12-10T22:00' },
      ],
      nowMs,
    );
    expect(anchorIssues.some((x) => x.kind === 'anchor_no_buffer' && x.severity === 'warn')).toBe(true);
    expect(anchorIssues.find((x) => x.kind === 'anchor_no_buffer')?.taskIds).toEqual([id(12), id(11)]);

    // 3. dependency_inverted：同父任务下 1./2. 序号或 采集->发布 倒挂触发预警
    const depIssues = detectScheduleRationalityIssues(
      [
        { id: id(20), title: '12-10｜短视频批次', status: 'confirming', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T18:00' },
        { id: id(21), title: '12-10｜1. 采集竞品案例', parentId: id(20), status: 'confirming', startAt: '2026-12-10T14:00', dueDate: '2026-12-10T16:00' },
        { id: id(22), title: '12-10｜2. 发布短视频成片', parentId: id(20), status: 'confirming', startAt: '2026-12-10T10:00', dueDate: '2026-12-10T12:00' },
      ],
      nowMs,
    );
    expect(depIssues.some((x) => x.kind === 'dependency_inverted' && x.severity === 'warn')).toBe(true);
    expect(depIssues.find((x) => x.kind === 'dependency_inverted')?.taskIds).toEqual([id(21), id(22)]);

    // 4. stale_pileup：>=3 个顺延/逾期任务挤在今日上午 09-12 或 >=2 个历史开始任务重叠，给出今/明/后余量建议
    const pileupMorning = detectScheduleRationalityIssues(
      [
        { id: id(31), title: '12-08｜补写朋友圈A', status: 'confirming', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T10:00' },
        { id: id(32), title: '12-09｜补写朋友圈B', status: 'confirming', startAt: '2026-12-10T10:00', dueDate: '2026-12-10T11:00' },
        { id: id(33), title: '12-09｜客户回访补漏', status: 'confirming', startAt: '2026-12-10T11:00', dueDate: '2026-12-10T12:00' },
      ],
      nowMs,
    );
    expect(pileupMorning.some((x) => x.kind === 'stale_pileup' && x.severity === 'warn')).toBe(true);
    expect(pileupMorning.find((x) => x.kind === 'stale_pileup')?.suggestion).toContain('2026-12-11');
    expect(pileupMorning.find((x) => x.kind === 'stale_pileup')?.suggestion).toContain('2026-12-12');

    const pileupPastOverlap = detectScheduleRationalityIssues(
      [
        { id: id(34), title: '历史遗留任务A', status: 'confirming', startAt: '2026-12-08T09:00', dueDate: '2026-12-08T11:00' },
        { id: id(35), title: '历史遗留任务B', status: 'confirming', startAt: '2026-12-08T10:00', dueDate: '2026-12-08T12:00' },
      ],
      nowMs,
    );
    expect(pileupPastOverlap.some((x) => x.kind === 'stale_pileup')).toBe(true);

    // 5. late_heavy_work：21:00 后高脑力任务给 info 建议；硬锚点直播不误报
    const lateIssues = detectScheduleRationalityIssues(
      [
        { id: id(41), title: '12-10｜产品架构方案设计', status: 'confirming', startAt: '2026-12-10T21:00', dueDate: '2026-12-10T23:00' },
        { id: id(42), title: '12-11｜晚间加餐公开课', status: 'confirming', startAt: '2026-12-11T21:00', dueDate: '2026-12-11T22:30' },
      ],
      nowMs,
    );
    expect(lateIssues).toHaveLength(1);
    expect(lateIssues[0]).toMatchObject({ kind: 'late_heavy_work', severity: 'info', taskIds: [id(41)] });

    // 6. 健康合理的真实排期零预警零误报
    const cleanIssues = detectScheduleRationalityIssues(
      [
        { id: id(50), title: '12-10｜行动营日推进', status: 'confirming', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T22:00' },
        { id: id(51), title: '12-10｜1. 准备直播PPT与逐字稿', parentId: id(50), status: 'confirming', startAt: '2026-12-10T09:00', dueDate: '2026-12-10T11:00' },
        { id: id(52), title: '12-10｜2. 定稿社群宣发文案', parentId: id(50), status: 'confirming', startAt: '2026-12-10T14:00', dueDate: '2026-12-10T16:00' },
        { id: id(53), title: '12-10｜3. 行动营正式直播', parentId: id(50), status: 'confirming', startAt: '2026-12-10T20:00', dueDate: '2026-12-10T22:00' },
      ],
      nowMs,
    );
    expect(cleanIssues).toEqual([]);
    expect(TASK_SCHEDULE_RULES_PROMPT).toContain('7 小时');
    expect(TASK_SCHEDULE_RULES_PROMPT).toContain('1 小时缓冲');
  });
});
