import { describe, it, expect } from 'vitest';
import { applyAction, cleanRuns, similarSops, initialTask, normalizeSteps, pendingWork, restoreTask, resultsFor, stepSchema, upgradeState, userActionSchema, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';
import { BUILTIN_PLAYBOOKS } from '@/lib/builtin-playbooks';
import { parseCsv, rowsToMaterials } from '@/lib/csv';
import { buildTree, cleanCategory, makeIndex, readIndex } from '@/lib/knowledge';

const work = (id: string, confirm = false): WorkflowStep => ({ id, title: `步骤${id}`, detail: '', kind: 'work', requiresConfirmation: confirm, needs: [], output: '文档', ask: '', outputName: '', outputPath: '' });
const understood = (steps?: WorkflowStep[], question: string | null = null) => ({ type: 'understood' as const, payload: { goal: '目标', materials: [], deliverables: ['成果'], question, questionWhy: '', options: [], basis: '临时拟定', materialIds: [], ...(steps ? { steps, playbookId: SOP_ID, playbookTitle: '测试 SOP' } : {}) } });
const SOP_ID = '11111111-1111-4111-8111-111111111111';
const out = (stepId: string, questions: string[] = []) => ({ type: 'output' as const, payload: { stepId, title: `成果${stepId}`, summary: '摘要', content: '正文', items: [], questions } });
function started(steps: WorkflowStep[]): TaskState {
  let s = applyAction(initialTask('一件事'), understood(steps));
  s = applyAction(s, { type: 'start' });
  return applyAction(s, { type: 'tick' });
}
const generate = (s: TaskState, stepId: string, questions: string[] = []) => applyAction(applyAction(s, { type: 'claim', target: stepId }), out(stepId, questions));

describe('底座流转规则', () => {
  it('AI 没讲清理解之前不能开始；有必答问题时必须先回答', () => {
    const fresh = initialTask('一件事');
    expect(() => applyAction(fresh, { type: 'start' })).toThrow('请先回答问题并确认理解');
    const asked = applyAction(fresh, understood([work('a')], '重点推哪一款？'));
    expect(() => applyAction(asked, { type: 'start' })).toThrow('请先回答问题并确认理解');
    expect(applyAction(applyAction(asked, { type: 'answer', value: '第一款' }), { type: 'start' }).status).toBe('running');
  });

  it('需要确认的步骤：成果出来后停下，未确认不能前进，确认后才进入成果中心', () => {
    let s = started([work('a', true), work('b')]);
    expect(pendingWork(s)?.id).toBe('a');
    const before = s;
    s = generate(s, 'a');
    expect(s.status).toBe('waiting');
    expect(s.steps[0]?.status).toBe('doing');
    expect(resultsFor(before, s)).toEqual([]);
    expect(applyAction(s, { type: 'tick' })).toBe(s);
    expect(() => applyAction(s, { type: 'resolve', id: 'confirm-a', option: 'nope' })).toThrow();
    const confirmed = applyAction(s, { type: 'resolve', id: 'confirm-a', option: 'confirm' });
    expect(confirmed.steps[0]?.status).toBe('done');
    expect(resultsFor(s, confirmed)).toEqual([{ title: '成果a', business: '测试 SOP', kind: '文档', summary: '摘要', content: '正文', sample: false, name: '', path: '' }]);
  });

  it('资料不足时即使步骤不要求确认也会停下来问你', () => {
    const s = generate(started([work('a')]), 'a', ['客户的客单价是多少？']);
    expect(s.status).toBe('waiting');
    expect(s.decisions[0]?.context).toContain('客户的客单价是多少？');
  });

  it('补充要求后重做：旧成果作废，要求会带到之后的生成里', () => {
    const waiting = generate(started([work('a', true)]), 'a');
    const redo = applyAction(waiting, { type: 'redo', stepId: 'a', note: '语气更口语' });
    expect(redo.outputs).toEqual([]);
    expect(redo.decisions.filter((d) => !d.resolved)).toEqual([]);
    expect(redo.supplements[0]).toContain('语气更口语');
    expect(pendingWork(redo)?.id).toBe('a');
  });

  it('修改过的成果以你改的为准存入成果中心', () => {
    const waiting = generate(started([work('a', true)]), 'a');
    const edited = applyAction(waiting, { type: 'edit', stepId: 'a', content: '我改过的正文' });
    const confirmed = applyAction(edited, { type: 'resolve', id: 'confirm-a', option: 'confirm' });
    expect(resultsFor(edited, confirmed)[0]?.content).toBe('我改过的正文');
    expect(() => applyAction(confirmed, { type: 'edit', stepId: 'a', content: 'x' })).toThrow();
  });

  it.each(['publish', 'contact', 'spend'] as const)('%s 在任何做法里都必须由你确认，且不会交给 AI 生成', (kind) => {
    const steps: WorkflowStep[] = [{ ...work('risk'), kind, requiresConfirmation: false }];
    expect(normalizeSteps(steps)[0]?.requiresConfirmation).toBe(true);
    let s = started(steps);
    expect(pendingWork(s)).toBeNull();
    s = applyAction(s, { type: 'tick' });
    expect(s.status).toBe('waiting');
    expect(s.steps[0]?.status).not.toBe('done');
    expect(applyAction(s, { type: 'resolve', id: 'confirm-risk', option: 'confirm' }).steps[0]?.status).toBe('done');
  });

  it('同一步不会被重复生成；失败后暂停，点继续才会再试', () => {
    const s = started([work('a')]);
    const claimed = applyAction(s, { type: 'claim', target: 'a' });
    expect(pendingWork(claimed)).toBeNull();
    expect(() => applyAction(claimed, { type: 'claim', target: 'a' })).toThrow('AI 已经在处理');
    const failed = applyAction(claimed, { type: 'fail', message: '额度不足' });
    expect(failed.paused).toBe(true);
    expect(pendingWork(failed)).toBeNull();
    expect(pendingWork(applyAction(failed, { type: 'resume' }))?.id).toBe('a');
  });

  it('刷新时正在执行的任务恢复为暂停，不会自动继续', () => {
    const restored = restoreTask(started([work('a')]));
    expect(restored.paused).toBe(true);
    expect(pendingWork(restored)).toBeNull();
    expect(applyAction(restored, { type: 'tick' })).toBe(restored);
  });

  it('浏览器不能提交“AI 已完成”这类动作，真实任务也不能套用示例内容', () => {
    expect(userActionSchema.safeParse(out('a')).success).toBe(false);
    expect(userActionSchema.safeParse(understood([work('a')])).success).toBe(false);
    expect(() => applyAction(started([work('a')]), { type: 'sample' })).toThrow('只有示例任务');
  });

  it('示例任务全程标为示例，不调用 AI 也能走完', () => {
    let s = applyAction(initialTask('示例', { sample: true }), { type: 'sample' });
    s = applyAction(applyAction(s, { type: 'answer', value: '白桃乌龙' }), { type: 'start' });
    const results: ReturnType<typeof resultsFor> = [];
    for (let i = 0; i < 40 && s.status !== 'done'; i++) {
      const prev = s;
      const d = s.decisions.find((x) => !x.resolved);
      s = d ? applyAction(s, { type: 'resolve', id: d.id, option: 'confirm' }) : pendingWork(s) ? applyAction(s, { type: 'sample' }) : applyAction(s, { type: 'tick' });
      results.push(...resultsFor(prev, s));
    }
    expect(s.status).toBe('done');
    expect(results.length).toBe(s.outputs.reduce((n, o) => n + Math.max(1, o.items.length), 0)); // 一个对象存一份
    expect(results.every((r) => r.sample)).toBe(true);
  });

  it('任务绑定开始时的步骤快照；旧版本做法和早期任务都能读取', () => {
    const legacy = stepSchema.parse({ id: 's1', title: '旧步骤', detail: '', kind: 'notes', requiresConfirmation: false });
    expect(legacy).toMatchObject({ kind: 'work', needs: [], output: '文档' });
    const old = upgradeState({ status: 'running', input: '旧任务', understanding: { goal: '旧目标' }, steps: [{ id: 's1', title: '旧', detail: '', kind: 'selling', requiresConfirmation: false, status: 'doing' }], notes: [], decisions: [], activity: [] });
    expect(old.sample).toBe(true);
    expect(old.understanding.ready).toBe(true);
    expect(old.steps[0]?.kind).toBe('work');
  });

  it('拒绝重复步骤或空做法；内置做法本身合法', () => {
    expect(() => normalizeSteps([])).toThrow();
    expect(() => normalizeSteps([work('a'), work('a')])).toThrow();
    for (const p of BUILTIN_PLAYBOOKS) expect(normalizeSteps(stepSchema.array().parse(p.steps)).length).toBe(p.steps.length);
  });
});

describe('导入表格', () => {
  it('每行变成一份客户资料，保留原始回答，空回答不写，引号里的逗号和换行不拆开', () => {
    const rows = parseCsv('\uFEFF称呼,业务,痛点\n"黄欢，中药饮片批发",中药饮片,"1. 缺货\n2. 质量参差, 不齐"\n李泽楠,,获客\n,,\n');
    expect(rows.length).toBe(3);
    const m = rowsToMaterials(rows);
    expect(m.length).toBe(2);
    expect(m[0]).toMatchObject({ real_name: '黄欢', alias: '客户 A', title: '黄欢，中药饮片批发' });
    expect(m[0]?.content).toBe('称呼：黄欢，中药饮片批发\n业务：中药饮片\n痛点：1. 缺货\n2. 质量参差, 不齐');
    expect(m[1]?.raw).toEqual({ 称呼: '李泽楠', 痛点: '获客' });
    expect(m[1]?.alias).toBe('客户 B');
  });
});

describe('SOP 审定与试跑规则', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  it('写明“开始前要你补充”的步骤：先停下等人补充，补充后 AI 才开始，且不会重复问', () => {
    let s = applyAction(initialTask('一件事'), understood([{ ...work('a'), ask: '这位客户的聊天记录' }]));
    s = applyAction(applyAction(s, { type: 'start' }), { type: 'tick' });
    expect(s.status).toBe('waiting');
    expect(pendingWork(s)).toBeNull();
    expect(s.decisions[0]).toMatchObject({ id: 'input-a', kind: 'input', context: '这位客户的聊天记录' });
    s = applyAction(s, { type: 'attach', ids: [A], note: '他上周问过价格' });
    expect(s.materialIds).toEqual([A]);
    expect(s.supplements).toEqual(['他上周问过价格']);
    s = applyAction(s, { type: 'resolve', id: 'input-a', option: 'provided', note: '主攻中医诊所' });
    expect(s.supplements).toEqual(['他上周问过价格', '主攻中医诊所']);
    expect(pendingWork(s)?.id).toBe('a');
    expect(applyAction(s, { type: 'tick' })).toBe(s);
  });
  it('做的过程中可以补充资料，不重复添加；还没开始或已做完时不行', () => {
    let s = started([work('a', true)]);
    s = applyAction(s, { type: 'attach', ids: [A], note: '' });
    expect(applyAction(s, { type: 'attach', ids: [A], note: '' })).toBe(s);
    expect(() => applyAction(initialTask('一件事'), { type: 'attach', ids: [A], note: '' })).toThrow('现在不能补充资料');
    s = applyAction(generate(s, 'a'), { type: 'resolve', id: 'confirm-a', option: 'confirm' });
    s = applyAction(s, { type: 'tick' });
    expect(s.status).toBe('done');
    expect(() => applyAction(s, { type: 'attach', ids: [A], note: '' })).toThrow('现在不能补充资料');
  });
  it('只有同一版完整跑完过真实的事，才算跑顺、可以固化', () => {
    const run = (playbookId: string | null, playbookVersion: number, status: TaskState['status'], sample = false) => ({ playbookId, playbookVersion, status, sample });
    expect(cleanRuns([run('p', 1, 'done'), run('p', 2, 'running'), run('p', 2, 'done', true), run('q', 2, 'done')], 'p', 2)).toBe(0);
    expect(cleanRuns([run('p', 2, 'done'), run('p', 2, 'done')], 'p', 2)).toBe(2);
  });
});

describe('知识库分类与本地索引', () => {
  it('分类最多四层，多余的空格和空层会去掉', () => {
    expect(cleanCategory(' 客户资料 / 大健康 //中药 / a / b ')).toBe('客户资料/大健康/中药/a');
  });
  it('按多层分类排成树，没有分类的归到“未分类”并排在最后', () => {
    const tree = buildTree([{ c: '客户资料/大健康' }, { c: '客户资料/电商' }, { c: '' }, { c: '产品' }], (x) => x.c);
    expect(tree.count).toBe(4);
    expect(tree.children.map((n) => [n.name, n.count])).toEqual([['产品', 1], ['客户资料', 2], ['未分类', 1]]);
    expect(tree.children[1]?.children.map((n) => n.path)).toEqual(['客户资料/大健康', '客户资料/电商']);
  });
  it('索引文件写出后能原样读回“路径 → 分类”；任务里上传、没有本地路径的文件不进索引；损坏的索引当作没有', () => {
    const index = makeIndex([{ path: '客户/a.md', category: '客户资料/大健康', title: 'a' }, { path: '', category: '其他', title: '上传的' }], '2026-12-06T00:00:00Z');
    expect(index.structure).toEqual(['客户资料/大健康']);
    expect(readIndex(JSON.stringify(index))).toEqual({ '客户/a.md': '客户资料/大健康' });
    expect(readIndex('不是 JSON')).toEqual({});
    expect(readIndex('{"files":null}')).toEqual({});
  });
});

describe('先定 SOP，再产出', () => {
  const draft = () => applyAction(initialTask('一件事'), { type: 'understood', payload: { goal: '目标', materials: [], deliverables: [], question: null, questionWhy: '', options: [], basis: '', materialIds: [], steps: [work('a'), work('b')] } });

  it('没有引用自己的 SOP 时不能开始；定成 SOP 之后才能开始', () => {
    const s = draft();
    expect(s.sopSource).toBe('new');
    expect(() => applyAction(s, { type: 'start' })).toThrow('先把这几步定成你的 SOP');
    const adopted = applyAction(s, { type: 'sop', playbookId: SOP_ID, version: 1, title: '新的一套' });
    expect(adopted.playbookTitle).toBe('新的一套');
    expect(applyAction(adopted, { type: 'start' }).status).toBe('running');
  });

  it('在确认页改了步骤：标记为人改的，存回 SOP 之前不能开始', () => {
    let s = applyAction(draft(), { type: 'sop', playbookId: SOP_ID, version: 1, title: '一套' });
    s = applyAction(s, { type: 'step', stepId: 'a', patch: { title: '改过的名字', outputPath: '客户资料/方案' } });
    expect(s.sopDirty).toBe(true);
    expect(s.edited).toContain('step:a');
    expect(s.steps[0]?.outputPath).toBe('客户资料/方案');
    expect(() => applyAction(s, { type: 'start' })).toThrow('先把这几步定成你的 SOP');
    s = applyAction(s, { type: 'sop', playbookId: SOP_ID, version: 2, title: '一套' });
    expect(s.playbookVersion).toBe(2);
    expect(applyAction(s, { type: 'start' }).status).toBe('running');
  });

  it('给某一步选资料只影响这件事，不算改了 SOP；从汇总里移除会同时从那一步移除', () => {
    const M = '22222222-2222-4222-8222-222222222222';
    let s = applyAction(draft(), { type: 'sop', playbookId: SOP_ID, version: 1, title: '一套' });
    s = applyAction(s, { type: 'stepMaterials', stepId: 'b', ids: [M] });
    expect(s.sopDirty).toBe(false);
    expect(s.materialIds).toEqual([M]);
    s = applyAction(s, { type: 'materials', ids: [] });
    expect(s.stepMaterials['b']).toEqual([]);
  });

  it('浏览器不能自己提交“已定为 SOP”', () => {
    expect(userActionSchema.safeParse({ type: 'sop', playbookId: SOP_ID, version: 1, title: 'x' }).success).toBe(false);
  });

  it('新建前查重：名称相同或步骤大半重合的算已有；完全不同的不算', () => {
    const existing = [
      { id: '1', title: '客户访谈', steps: [{ title: '准备提纲' }, { title: '访谈记录' }, { title: '整理结论' }] },
      { id: '2', title: '朋友圈撰写', steps: [{ title: '定主题' }, { title: '写文案' }] },
    ];
    expect(similarSops('客户 访谈', [{ title: '别的' }], existing).map((x) => x.id)).toEqual(['1']);
    expect(similarSops('访谈新流程', [{ title: '准备提纲' }, { title: '访谈记录' }, { title: '整理结论' }, { title: '发给客户' }], existing).map((x) => x.id)).toEqual(['1']);
    expect(similarSops('直播复盘', [{ title: '看数据' }, { title: '写复盘' }], existing)).toEqual([]);
  });
});

describe('一个对象一张卡', () => {
  const items = [{ title: '周一｜标题一', body: '正文一' }, { title: '周二｜标题二', body: '正文二' }];
  const made = () => {
    const s = started([work('a', true)]);
    return applyAction(applyAction(s, { type: 'claim', target: 'a' }), { type: 'output', payload: { stepId: 'a', title: '两篇笔记', summary: '摘要', content: '', items, questions: [] } });
  };

  it('AI 交出几个对象就是几张卡；只改其中一个，别的不动，并标出是你改的', () => {
    let s = made();
    expect(s.outputs[0]?.items.map((it) => it.title)).toEqual(['周一｜标题一', '周二｜标题二']);
    s = applyAction(s, { type: 'editItem', stepId: 'a', itemId: 'a-2', body: '改过的正文二' });
    expect(s.outputs[0]?.items.map((it) => [it.body, it.edited])).toEqual([['正文一', false], ['改过的正文二', true]]);
    expect(s.outputs[0]?.content).toContain('改过的正文二');
  });

  it('确认这一步时可以带一句补充意见；确认后每个对象各存一份成果', () => {
    const s = made();
    const confirmed = applyAction(s, { type: 'resolve', id: 'confirm-a', option: 'confirm', note: '语气再口语一点' });
    expect(resultsFor(s, confirmed).map((r) => [r.title, r.content])).toEqual([['周一｜标题一', '正文一'], ['周二｜标题二', '正文二']]);
    expect(confirmed.supplements).toContain('语气再口语一点');
  });

  it('以前存下的整段成果照常读取', () => {
    const old = upgradeState({ ...made(), outputs: [{ stepId: 'a', title: '旧成果', summary: '', content: '整段正文', questions: [], edited: false }] });
    expect(old.outputs[0]?.items).toEqual([]);
    expect(old.outputs[0]?.content).toBe('整段正文');
  });
});
