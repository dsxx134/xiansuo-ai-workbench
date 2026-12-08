import { describe, expect, it } from 'vitest';
import { UNGROUPED, flattenGroups, parseCol, parseMode, settleTaskProposal, sortRows, applyChanges, changedIds, groupByTurn, groupNested, groupTasks, layoutChangeSchema, parseDims, sortTasks, stageOf, turnOf, type Layout, type TreeTask } from '@/lib/task-tree';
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
