// 任务的“每种状态 × 每种操作”全量枚举：每一格写明允许（ok）、原样不动（same）还是拒绝（no），
// 并对所有格子检查不变量。新增状态或操作时，这张表必须跟着补，否则测试会失败。
import { describe, expect, it } from 'vitest';
import { applyAction, initialTask, isTaskLeaseStale, resolveAskChecks, systemActionSchema, TASK_LEASE_TTL_MS, upgradeState, userActionSchema, type TaskAction, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';

const SOP = '11111111-1111-4111-8111-111111111111';
const M = '22222222-2222-4222-8222-222222222222';
const step = (id: string, o: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, title: `步骤${id}`, detail: '', kind: 'work', requiresConfirmation: false, pauseOnQuestion: false, needs: [], output: '文档', ask: '', outputName: '', outputPath: '', skill: null, ...o });
// a：要人确认的一步（多张卡）；b：开始前要人补充；p：发布类；c：普通一步。
const STEPS = [step('a', { requiresConfirmation: true }), step('b', { ask: '补充今天的素材' }), step('p', { kind: 'publish' }), step('c')];
const understood = (o: Record<string, unknown> = {}): TaskAction => ({ type: 'understood', payload: { goal: '目标', materials: [], deliverables: ['成果'], question: null, questionWhy: '', options: [], basis: '', materialIds: [], steps: STEPS, playbookId: SOP, playbookVersion: 1, playbookTitle: '我的 SOP', sopSource: 'own', ...o } });
const output = (id: string): TaskAction => ({ type: 'output', payload: { stepId: id, title: `成果${id}`, summary: '摘要', content: '', items: [{ title: '第一条', body: '正文一' }, { title: '第二条', body: '正文二' }], questions: [] } });
const run = (s: TaskState, ...actions: TaskAction[]) => actions.reduce((acc, a) => applyAction(acc, a), s);

const fresh = initialTask('一件事');
const understanding = run(fresh, { type: 'claim', target: 'understand' });
const ready = run(fresh, understood());
const asked = run(fresh, understood({ question: '重点推哪一款？' }));
const noSop = run(fresh, understood({ playbookId: null, playbookTitle: '', sopSource: 'new' }));
const skillReady = run(noSop, { type: 'skillRun', steps: [step('sk1', { skill: { id: SOP, name: '自我介绍写作' }, skills: [{ id: SOP, name: '自我介绍写作' }] })] });
const dirty = run(ready, { type: 'step', stepId: 'a', patch: { detail: '改过' } });
const doingA = run(ready, { type: 'start' }, { type: 'tick' });
const workingA = run(doingA, { type: 'claim', target: 'a' });
const pausedA = run(doingA, { type: 'pause' });
const failedA = run(workingA, { type: 'fail', message: '超时' });
const waitA = run(workingA, output('a'));
const askB = run(waitA, { type: 'resolve', id: 'confirm-a', option: 'confirm' }, { type: 'tick' });
const doingB = run(askB, { type: 'resolve', id: 'input-b', option: 'provided' });
const doneB = run(doingB, { type: 'claim', target: 'b' }, output('b'));
const beforeP = run(doneB, { type: 'tick' });
const riskP = run(beforeP, { type: 'tick' });
const afterP = run(riskP, { type: 'resolve', id: 'confirm-p', option: 'confirm' });
const done = run(afterP, { type: 'tick' }, { type: 'claim', target: 'c' }, output('c'), { type: 'tick' });
// 占位：h 不用确认但资料不足，先占位往下走；k 要确认时一起问；只有 h 时结束前停一次。
const gap = (id: string): TaskAction => ({ type: 'output', payload: { stepId: id, title: `成果${id}`, summary: '摘要', content: '', items: [{ title: '第一条', body: '正文【待补充：客单价】' }, { title: '第二条', body: '正文二' }], questions: ['客单价是多少？'] } });
const heldH = run(fresh, understood({ steps: [step('h'), step('k', { requiresConfirmation: true })] }), { type: 'start' }, { type: 'tick' }, { type: 'claim', target: 'h' }, gap('h'));
const waitK = run(heldH, { type: 'tick' }, { type: 'claim', target: 'k' }, output('k'));
const wrapH = run(fresh, understood({ steps: [step('h')] }), { type: 'start' }, { type: 'tick' }, { type: 'claim', target: 'h' }, gap('h'), { type: 'tick' });
// 开了“有疑问必须当场停”的非确认步骤：遇到疑问当场停下，不先占位跳过。
const stopQ = run(fresh, understood({ steps: [step('q', { pauseOnQuestion: true }), step('k')] }), { type: 'start' }, { type: 'tick' }, { type: 'claim', target: 'q' }, gap('q'));
const sampleFresh = initialTask('示例', { sample: true });
const sampleReady = run(sampleFresh, { type: 'sample' }, { type: 'answer', value: '第一款' });
const sampleRun = run(sampleReady, { type: 'start' }, { type: 'tick' });

const PIC = { name: '配图.png', dataUrl: 'data:image/png;base64,AAAA' };
const STATES: Record<string, TaskState> = { fresh, understanding, ready, asked, noSop, skillReady, dirty, doingA, workingA, pausedA, failedA, waitA, askB, doingB, beforeP, riskP, afterP, done, heldH, waitK, wrapH, stopQ, sampleFresh, sampleReady, sampleRun };

// 每种操作都对着“当前这一步”提交一份合法的内容。
const current = (s: TaskState) => s.steps.find((x) => x.status !== 'done')?.id ?? s.steps[s.steps.length - 1]?.id ?? 'a';
const openDecision = (s: TaskState) => s.decisions.find((d) => !d.resolved);
const ACTIONS: Record<string, (s: TaskState) => TaskAction> = {
  answer: () => ({ type: 'answer', value: '第一款' }),
  understanding: () => ({ type: 'understanding', patch: { goal: '新目标' } }),
  materials: () => ({ type: 'materials', ids: [M] }),
  step: (s) => ({ type: 'step', stepId: current(s), patch: { detail: '再改' } }),
  stepMaterials: (s) => ({ type: 'stepMaterials', stepId: current(s), ids: [M] }),
  askMode: (s) => ({ type: 'askMode', stepId: s.steps.find((x) => x.kind === 'work' && !!x.ask.trim())?.id ?? current(s), skip: true }),
  reunderstand: () => ({ type: 'reunderstand' }),
  attach: () => ({ type: 'attach', ids: [M], note: '补充说明' }),
  supplement: () => ({ type: 'supplement', value: '补充一句' }),
  start: () => ({ type: 'start' }), tick: () => ({ type: 'tick' }), pause: () => ({ type: 'pause' }), resume: () => ({ type: 'resume' }),
  resolve: (s) => { const d = openDecision(s); return { type: 'resolve', id: d?.id ?? 'none', option: d?.options[0]?.id ?? 'confirm' }; },
  edit: (s) => ({ type: 'edit', stepId: current(s), content: '人改的' }),
  editItem: (s) => ({ type: 'editItem', stepId: current(s), itemId: `${current(s)}-1`, body: '人改的一条' }),
  restoreItemPrev: (s) => ({ type: 'restoreItemPrev', stepId: current(s), itemId: `${current(s)}-1` }),
  checkItem: (s) => ({ type: 'checkItem', stepId: current(s), itemId: `${current(s)}-1`, ok: true }),
  itemImages: (s) => ({ type: 'itemImages', stepId: current(s), itemId: `${current(s)}-1`, images: [PIC] }),
  redo: (s) => ({ type: 'redo', stepId: current(s), note: '再口语一点' }),
  back: () => ({ type: 'back' }),
  sample: () => ({ type: 'sample' }),
  claim: (s) => ({ type: 'claim', target: s.status === 'confirming' ? 'understand' : current(s) }),
  understood: () => understood(),
  output: (s) => output(current(s)),
  fail: () => ({ type: 'fail', message: '超时' }),
  sop: () => ({ type: 'sop', playbookId: SOP, version: 2, title: '我的 SOP' }),
  skillRun: () => ({ type: 'skillRun', steps: [step('sk1')] }),
};
const SYSTEM = ['claim', 'understood', 'output', 'fail', 'sop', 'skillRun'];

type Cell = 'ok' | 'same' | 'no';
function cell(s: TaskState, name: string): { kind: Cell; next: TaskState } {
  const before = JSON.stringify(s);
  try {
    const next = applyAction(s, ACTIONS[name]!(s));
    expect(JSON.stringify(s), `${name} 改动了传入的状态`).toBe(before);
    return { kind: next === s ? 'same' : 'ok', next };
  } catch { expect(JSON.stringify(s), `${name} 被拒绝却改动了状态`).toBe(before); return { kind: 'no', next: s }; }
}

// 每个状态下“允许”的操作；没列出的一律拒绝。带 = 的表示接受但原样不动。
const ALLOWED: Record<string, string> = {
  fresh: 'answer materials reunderstand supplement tick= claim understood',
  understanding: 'answer materials reunderstand supplement tick= understood fail',
  ready: 'answer understanding materials step stepMaterials askMode reunderstand supplement start tick= sop skillRun',
  asked: 'answer understanding materials step stepMaterials askMode reunderstand supplement tick= sop skillRun',
  noSop: 'answer understanding materials step stepMaterials askMode reunderstand supplement tick= sop skillRun',
  skillReady: 'answer understanding materials step stepMaterials reunderstand supplement start tick= sop skillRun',
  dirty: 'answer understanding materials step stepMaterials askMode reunderstand supplement tick= sop skillRun',
  doingA: 'attach tick= pause resume claim',
  workingA: 'attach tick= pause resume output fail',
  pausedA: 'attach tick= pause resume',
  failedA: 'attach tick= pause resume',
  waitA: 'attach tick= resolve edit editItem checkItem itemImages redo',
  askB: 'attach tick= resolve back',
  doingB: 'attach tick= pause resume back claim',
  beforeP: 'attach tick pause resume back',
  riskP: 'attach tick= resolve back',
  afterP: 'attach tick pause resume',
  done: 'tick=',
  heldH: 'attach tick pause resume back',
  waitK: 'attach tick= resolve edit editItem checkItem itemImages redo back',
  wrapH: 'attach tick= resolve edit editItem checkItem itemImages back',
  stopQ: 'attach tick= resolve edit editItem checkItem itemImages redo',
  sampleFresh: 'answer materials reunderstand supplement tick= sample claim understood',
  sampleReady: 'answer understanding materials reunderstand supplement start tick= sample=',
  sampleRun: 'attach tick= pause resume sample claim',
};

describe('任务状态 × 操作 全量枚举', () => {
  it('表里的状态和操作没有遗漏', () => {
    expect(Object.keys(ALLOWED).sort()).toEqual(Object.keys(STATES).sort());
    const declared = [...userActionSchema.options, ...systemActionSchema.options].map((o) => o.shape.type.value).sort();
    expect(Object.keys(ACTIONS).sort()).toEqual(declared);
  });

  for (const [stateName, s] of Object.entries(STATES)) {
    it(`「${stateName}」下每种操作的结果与表一致`, () => {
      const got = Object.keys(ACTIONS).map((name) => { const k = cell(s, name).kind; return k === 'ok' ? name : k === 'same' ? `${name}=` : ''; }).filter(Boolean).join(' ');
      expect(got).toBe(ALLOWED[stateName]);
    });
  }

  it('不变量：对每一格的结果都成立', () => {
    for (const [stateName, s] of Object.entries(STATES)) for (const name of Object.keys(ACTIONS)) {
      const { kind, next } = cell(s, name); const at = `${stateName} × ${name}`;
      if (kind !== 'ok') continue;
      // 发布、联系客户、花钱这类步骤，没有人点确认就不会完成。
      for (const x of next.steps.filter((x) => x.kind !== 'work' && x.status === 'done')) expect(next.decisions.some((d) => d.id === `confirm-${x.id}` && d.resolved === 'confirm'), `${at}：${x.id} 未经确认就完成`).toBe(true);
      // 要人确认的步骤也一样。
      for (const x of next.steps.filter((x) => x.requiresConfirmation && x.status === 'done')) expect(next.decisions.some((d) => d.id === `confirm-${x.id}` && d.resolved), `${at}：${x.id} 未经确认就完成`).toBe(true);
      // 开了“有疑问必须当场停”的步骤，有疑问时不能先占位跳过，且未经确认不能完成。
      for (const x of next.steps.filter((x) => x.pauseOnQuestion)) { const o = next.outputs.find((y) => y.stepId === x.id); if (o?.questions.length) { expect(o.held, `${at}：${x.id} 开了当场停却被标为占位`).toBeFalsy(); if (x.status === 'done') expect(next.decisions.some((d) => d.id === `confirm-${x.id}` && d.resolved), `${at}：${x.id} 有疑问却未经确认就完成`).toBe(true); } }
      // 已完成的普通步骤一定有成果。
      for (const x of next.steps.filter((x) => x.kind === 'work' && x.status === 'done')) expect(next.outputs.some((o) => o.stepId === x.id), `${at}：${x.id} 完成了却没有成果`).toBe(true);
      // 已确认的成果不会被之后的操作改写。
      for (const x of s.steps.filter((x) => x.status === 'done' && !s.outputs.find((o) => o.stepId === x.id)?.held)) expect(next.outputs.find((o) => o.stepId === x.id), `${at}：已确认的 ${x.id} 被改写`).toEqual(s.outputs.find((o) => o.stepId === x.id));
      // 先占位的成果在人确认之前不算数：只有“确认”类的决定能放行。
      for (const o of s.outputs.filter((o) => o.held)) if (name === 'back') { const y = next.outputs.find((z) => z.stepId === o.stepId); if (y && !y.held) expect(next.steps.find((z) => z.id === o.stepId)?.status, `${at}：占位成果未经确认就放行`).toBe('doing'); } else if (name !== 'resolve') expect(next.outputs.find((y) => y.stepId === o.stepId)?.held, `${at}：占位成果未经确认就放行`).toBe(true);
      // 还有占位成果没看过的任务不会结束。
      if (next.status === 'done') expect(next.outputs.some((o) => o.held), `${at}：带着没看过的占位成果结束`).toBe(false);
      // 步骤只会往前走；只有你自己点“回到上一步”时，紧挨着的上一步重新打开等你确认，再往前的不动。
      const wasDone = s.steps.filter((x) => x.status === 'done');
      for (const [i, x] of wasDone.entries()) expect(next.steps.find((y) => y.id === x.id)?.status, `${at}：${x.id} 从完成退回`).toBe(name === 'back' && i === wasDone.length - 1 ? 'doing' : 'done');
      // 有待你决定的事时，任务一定停在“等你”。
      if (next.decisions.some((d) => !d.resolved)) expect(next.status, `${at}：有待决定却没有停下`).toBe('waiting');
      // 全部完成的任务不会再变。
      if (s.status === 'done') expect(next.status, `${at}：完成的任务被改了状态`).toBe('done');
    }
  });

  it('回到上一步：现在这一步作废重来，上一步的成果留着等你再确认；AI 在做或没有上一步时不行', () => {
    const backed = run(doneB, { type: 'tick' }, { type: 'back' });
    expect(backed.status).toBe('waiting');
    expect(backed.steps.map((x) => x.status)).toEqual(['done', 'doing', 'todo', 'todo']);
    expect(backed.outputs.map((o) => o.stepId)).toEqual(['a', 'b']);
    expect(backed.decisions.filter((d) => !d.resolved).map((d) => d.id)).toEqual(['confirm-b']);
    const again = run(backed, { type: 'resolve', id: 'confirm-b', option: 'confirm' });
    expect(again.steps[1]?.status).toBe('done');
    expect(() => run(waitA, { type: 'back' })).toThrow('前面没有可以回去的一步');
    expect(() => run(run(doingB, { type: 'claim', target: 'b' }), { type: 'back' })).toThrow('AI 正在做');
  });

  it('AI 才能做的操作，浏览器提交不了', () => {
    for (const name of SYSTEM) expect(userActionSchema.safeParse(ACTIONS[name]!(doingA)).success, name).toBe(false);
    for (const name of Object.keys(ACTIONS).filter((n) => !SYSTEM.includes(n))) expect(userActionSchema.safeParse(ACTIONS[name]!(waitA)).success, name).toBe(true);
  });

  it('真实任务没有定成自己的 SOP、或步骤改了没存回去，都不能开始；单点 Skill 直跑可直接开工且微调不强迫建 SOP', () => {
    expect(cell(noSop, 'start').kind).toBe('no');
    expect(cell(dirty, 'start').kind).toBe('no');
    expect(cell(run(dirty, { type: 'sop', playbookId: SOP, version: 2, title: '我的 SOP' }), 'start').kind).toBe('ok');
    // 单点任务走 skillRun 后无需 playbookId 即可直接 start
    expect(skillReady.sopSource).toBe('skill');
    expect(skillReady.playbookId).toBeNull();
    expect(cell(skillReady, 'start').kind).toBe('ok');
    // Skill 直跑下微调步骤或多 Skill 绑定不会置 sopDirty，仍可直接 start
    const sk2 = { id: M, name: '报价结构核对' };
    const tweaked = run(skillReady, { type: 'step', stepId: 'sk1', patch: { detail: '按老板口径微调', skills: [{ id: SOP, name: '自我介绍写作' }, sk2] } });
    expect(tweaked.sopDirty).toBe(false);
    expect(tweaked.steps[0]?.skills).toHaveLength(2);
    expect(tweaked.steps[0]?.skill).toEqual({ id: SOP, name: '自我介绍写作' });
    expect(cell(tweaked, 'start').kind).toBe('ok');
  });

  it('黄色补充框支持只附知识库资料或图片就重做，且确认后清理旧图、输入步骤保留图片', () => {
    const IMG = { name: '报价截图.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' };
    const MID = '22222222-2222-4222-8222-222222222222';
    // 1) 重做时不填文字，只引用资料 + 附图片
    const redone = run(waitA, { type: 'redo', stepId: 'a', note: '', materialIds: [MID], images: [IMG] });
    expect(redone.status).toBe('running');
    expect(redone.materialIds).toContain(MID);
    expect(redone.stepMaterials['a']).toContain(MID);
    expect(redone.images).toEqual([IMG]);
    expect(redone.supplements.at(-1)).toContain('报价截图.png');
    // 2) 确认通过当前步后，旧图片被清空（避免泄漏到后续无关步骤）
    const out = run(run(redone, { type: 'claim', target: 'a' }), { type: 'output', payload: { stepId: 'a', title: 'A', summary: '', content: 'ok', items: [], questions: [] } });
    const confirmed = run(out, { type: 'resolve', id: 'confirm-a', option: 'confirm' });
    expect(confirmed.images).toEqual([]);
    // 3) input 类型待决事项附带图片和资料时，保留给即将执行的步骤
    const inputRes = run(askB, { type: 'resolve', id: 'input-b', option: 'provided', materialIds: [MID], images: [IMG] });
    expect(inputRes.materialIds).toContain(MID);
    expect(inputRes.images).toEqual([IMG]);
    // 4) 确认页补充支持只附图片/资料不打字
    const supp = run(ready, { type: 'supplement', value: '', materialIds: [MID], images: [IMG] });
    expect(supp.materialIds).toContain(MID);
    expect(supp.images).toEqual([IMG]);
    expect(supp.understanding.ready).toBe(false);
  });
});

describe('外部调用记录（本机 Skill / 外部 Agent）', () => {
  it('AI 产出带的 Skill 与外部 Agent 调用记录保存在这一步的成果里', () => {
    const skillCall = { kind: 'skill' as const, name: 'pdf', at: '2026-12-07T00:00:00.000Z', ok: true, chars: 12 };
    const agentCall = { kind: 'agent' as const, name: 'Antigravity', at: '2026-12-08T00:00:00.000Z', ok: true, chars: 240 };
    const out = run(workingA, { type: 'output', payload: { stepId: 'a', title: 'A', summary: '', content: 'ok', items: [], questions: [], calls: [skillCall, agentCall] } });
    expect(out.outputs.find((o) => o.stepId === 'a')?.calls).toEqual([skillCall, agentCall]);
  });
  it('没有调用时成果里不带记录', () => {
    expect(waitA.outputs.find((o) => o.stepId === 'a')?.calls).toBeUndefined();
  });
});

describe('轮到机主本人去做的步骤', () => {
  it('发布类步骤停下来时，说的是「轮到你了」，按钮写明「我已发完」，带一句备注确认后接着往下', () => {
    const d = riskP.decisions.find((x) => x.id === 'confirm-p');
    expect(riskP.status).toBe('waiting');
    expect(d?.title).toBe('轮到你了：步骤p');
    expect(d?.options[0]?.label).toBe('我已发完，继续下一步');
    const after = run(riskP, { type: 'resolve', id: 'confirm-p', option: 'confirm', note: '第二条没发' });
    expect(after.steps.find((s) => s.id === 'p')?.status).toBe('done');
    expect(after.supplements).toContain('第二条没发');
  });
  it('发布前可以给已确认的成稿配图：最多 9 张，不动正文、不算改稿，去掉也行', () => {
    const withPic = run(riskP, { type: 'itemImages', stepId: 'a', itemId: 'a-1', images: [PIC] });
    const item = withPic.outputs.find((o) => o.stepId === 'a')?.items.find((it) => it.id === 'a-1');
    expect(item?.images).toEqual([PIC]);
    expect(item?.body).toBe(riskP.outputs.find((o) => o.stepId === 'a')?.items[0]?.body);
    expect(item?.edited).toBe(false);
    expect(withPic.status).toBe('waiting');
    expect(applyAction(withPic, { type: 'itemImages', stepId: 'a', itemId: 'a-1', images: [PIC] })).toBe(withPic);
    const cleared = run(withPic, { type: 'itemImages', stepId: 'a', itemId: 'a-1', images: [] });
    expect(cleared.outputs.find((o) => o.stepId === 'a')?.items[0]?.images).toBeUndefined();
    expect(userActionSchema.safeParse({ type: 'itemImages', stepId: 'a', itemId: 'a-1', images: Array(9).fill(PIC) }).success).toBe(true);
    expect(userActionSchema.safeParse({ type: 'itemImages', stepId: 'a', itemId: 'a-1', images: Array(10).fill(PIC) }).success).toBe(false);
    expect(() => applyAction(done, { type: 'itemImages', stepId: 'a', itemId: 'a-1', images: [PIC] })).toThrow();
  });
  it('配了图再改正文：图留着，并标成等你确认；说“继续用”后不再问', () => {
    const withPic = run(waitA, { type: 'itemImages', stepId: 'a', itemId: 'a-1', images: [PIC] });
    const edited = run(withPic, { type: 'editItem', stepId: 'a', itemId: 'a-1', body: '改过的定稿' });
    const item = edited.outputs.find((o) => o.stepId === 'a')?.items[0];
    expect(item?.images).toEqual([PIC]);
    expect(item?.imagesAsk).toBe(true);
    const kept = run(edited, { type: 'itemImages', stepId: 'a', itemId: 'a-1', images: [PIC] });
    const after = kept.outputs.find((o) => o.stepId === 'a')?.items[0];
    expect(after?.images).toEqual([PIC]);
    expect(after?.imagesAsk).toBeUndefined();
    expect(after?.body).toBe('改过的定稿');
  });
  it('整步重做：原来的配图挂回新稿的同一条上，并等你确认还用不用', () => {
    const withPic = run(waitA, { type: 'itemImages', stepId: 'a', itemId: 'a-2', images: [PIC] });
    const redone = run(withPic, { type: 'redo', stepId: 'a', note: '再口语一点' }, { type: 'claim', target: 'a' }, output('a'));
    const items = redone.outputs.find((o) => o.stepId === 'a')?.items ?? [];
    expect(items[0]?.images).toBeUndefined();
    expect(items[1]?.images).toEqual([PIC]);
    expect(items[1]?.imagesAsk).toBe(true);
    expect(redone.keptImages).toBeUndefined();
  });
});

describe('对齐理解一次问几个问题', () => {
  it('最关键的问题之外可以再带两个；没有主问题或已经有补充说明时不带', () => {
    const many = run(fresh, understood({ question: '重点推哪一款？', more: ['预算多少？', '什么时候要？'] }));
    expect(many.understanding.more).toEqual(['预算多少？', '什么时候要？']);
    expect(run(fresh, understood({ question: null, more: ['预算多少？'] })).understanding.more).toBeUndefined();
    expect(systemActionSchema.safeParse(understood({ question: '重点推哪一款？', more: ['1', '2', '3'] })).success).toBe(false);
    expect(() => run(many, { type: 'start' })).toThrow();
    const answered = run(many, { type: 'answer', value: '我的回答：\n1. 重点推哪一款？ → 乌龙' });
    expect(answered.answer).toContain('乌龙');
  });
  it('旧任务没有这一项，照常读出来', () => { expect(upgradeState(JSON.parse(JSON.stringify(asked))).understanding.more).toBeUndefined(); });

  it('第 1 步开始前要补充时，在对齐确认直接带补充点击 start 可一步进入第 1 步执行，不二次停顿追问', () => {
    const askFirst = run(
      fresh,
      understood({
        steps: [step('f1', { ask: '今天发几条？' }), step('f2', { requiresConfirmation: true })],
      }),
    );
    // 带补充直接 start：第 1 步直接变为 doing，生成已解决的 input-f1 决定，后续 tick 不再停下来问
    const started = run(askFirst, { type: 'start', note: '今天发 2 条用户圈', materialIds: [M], images: [PIC] }, { type: 'tick' });
    expect(started.status).toBe('running');
    expect(started.steps[0]?.status).toBe('doing');
    expect(started.supplements).toContain('今天发 2 条用户圈');
    expect(started.stepMaterials['f1']).toContain(M);
    expect(started.images).toEqual([PIC]);
    expect(started.decisions.find((d) => d.id === 'input-f1')?.resolved).toBe('provided');

    // 不带补充的普通 start：仍按旧逻辑，在 tick 时停下来等补充
    const plainStart = run(askFirst, { type: 'start' }, { type: 'tick' });
    expect(plainStart.status).toBe('waiting');
    expect(plainStart.decisions.find((d) => d.id === 'input-f1')?.resolved).toBeUndefined();
  });
});

describe('步骤开始前 ask 智能去重关卡', () => {
  it('resolveAskChecks 与 satisfiedAsks：已给齐直接跳过，缺小点增量追问，冷启动和高风险绝不跳过，人可随时切回', () => {
    const steps: WorkflowStep[] = [
      step('s1', { title: '定选题方向', ask: '今天发几条？把今天的真实素材贴上来' }),
      step('s2', { title: '发布上线', kind: 'publish', ask: '准备好了吗' }),
    ];
    const resolvedSkip = resolveAskChecks(steps, [
      { step_title: '定选题方向', status: 'satisfied', basis: '第 0 步已提供今日 3 条实发与 2 条补写方向' },
      { step_title: '发布上线', status: 'satisfied', basis: '尝试跳过高风险步骤' },
    ]);
    expect(resolvedSkip).toEqual({
      s1: { mode: 'skip', basis: '第 0 步已提供今日 3 条实发与 2 条补写方向' },
    });

    // satisfied 直接跳过 input-s1 并进入执行态
    const skippedReady = run(fresh, understood({ steps, satisfiedAsks: resolvedSkip }));
    const skippedRun = run(skippedReady, { type: 'start' }, { type: 'tick' });
    expect(skippedRun.status).toBe('running');
    expect(skippedRun.steps[0]?.status).toBe('doing');
    expect(skippedRun.decisions.some((d) => d.id === 'input-s1')).toBe(false);
    // 发布类高风险步骤永远停下来等本人确认
    const pubTick = run(
      skippedRun,
      { type: 'claim', target: 's1' },
      output('s1'),
      { type: 'tick' },
      { type: 'tick' },
    );
    expect(pubTick.status).toBe('waiting');
    expect(pubTick.decisions.some((d) => d.id === 'confirm-s2')).toBe(true);

    // 机主点击「改为执行前停下等我补充」后恢复停顿提问
    const restored = run(skippedReady, { type: 'askMode', stepId: 's1', skip: false }, { type: 'start' }, { type: 'tick' });
    expect(restored.status).toBe('waiting');
    expect(restored.decisions.find((d) => d.id === 'input-s1')?.resolved).toBeUndefined();

    // partial 仅追问增量缺失项
    const resolvedPartial = resolveAskChecks(steps, [
      { step_title: '定选题方向', status: 'partial', basis: '已给出今日条数与海报', missing: '请补充今天学员的反馈原话' },
    ]);
    const partialRun = run(fresh, understood({ steps, satisfiedAsks: resolvedPartial }), { type: 'start' }, { type: 'tick' });
    expect(partialRun.status).toBe('waiting');
    const dec = partialRun.decisions.find((d) => d.id === 'input-s1');
    expect(dec?.context).toContain('已收到：已给出今日条数与海报');
    expect(dec?.context).toContain('还差这一点补充：请补充今天学员的反馈原话');

    // 前置 steps 有 held 未问问题（carriedQuestions）时即使 skip 也必须停下来一起问
    const withHeld = run(
      fresh,
      understood({
        steps: [step('h', { title: '前置' }), step('s1', { title: '定选题方向', ask: '今天发几条' })],
        satisfiedAsks: resolvedSkip,
      }),
      { type: 'start' },
      { type: 'tick' },
      { type: 'claim', target: 'h' },
      gap('h'),
      { type: 'tick' },
    );
    expect(withHeld.status).toBe('waiting');
    expect(withHeld.decisions.find((d) => d.id === 'input-s1')).toBeDefined();
  });

  it('tracks prevBody alongside immutable original, restores previous version, and enforces workingSince lease', () => {
    const claimed = applyAction(doingA, { type: 'claim', target: 'a' });
    expect(typeof claimed.workingSince).toBe('string');
    expect(isTaskLeaseStale(claimed, Date.now())).toBe(false);
    expect(isTaskLeaseStale(claimed, Date.now() + TASK_LEASE_TTL_MS + 1000)).toBe(true);

    const out = applyAction(claimed, {
      type: 'output',
      payload: {
        stepId: 'a',
        title: '成果a',
        summary: '摘要',
        content: '',
        items: [{ title: '卡1', body: '初稿正文' }],
        questions: [],
        engineLabel: 'Antigravity · Gemini 4 Neon',
      },
    });
    expect(out.workingSince).toBeNull();
    expect(out.outputs[0]?.engineLabel).toBe('Antigravity · Gemini 4 Neon');
    expect(out.outputs[0]?.items[0]?.engineLabel).toBe('Antigravity · Gemini 4 Neon');

    const v2 = applyAction(out, { type: 'editItem', stepId: 'a', itemId: 'a-1', body: '第二次改稿', engineLabel: 'Antigravity · Gemini 4 Neon' });
    const v3 = applyAction(v2, { type: 'editItem', stepId: 'a', itemId: 'a-1', body: '第三次改稿' });
    const item3 = v3.outputs[0]!.items[0]!;
    expect(item3.original).toBe('初稿正文');
    expect(item3.prevBody).toBe('第二次改稿');
    expect(item3.body).toBe('第三次改稿');

    const restored = applyAction(v3, { type: 'restoreItemPrev', stepId: 'a', itemId: 'a-1' });
    const itemRestored = restored.outputs[0]!.items[0]!;
    expect(itemRestored.body).toBe('第二次改稿');
    expect(itemRestored.original).toBe('初稿正文');
    expect(itemRestored.prevBody).toBeUndefined();
  });

  it('attaches images directly on output items and replaces or clears them via editItem', () => {
    const img1 = { name: 'desktop-shot.jpg', dataUrl: 'data:image/jpeg;base64,/9j/4AAQ' };
    const img2 = { name: 'mindmap.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' };
    const claimed = applyAction(doingA, { type: 'claim', target: 'a' });
    const out = applyAction(claimed, {
      type: 'output',
      payload: {
        stepId: 'a',
        title: '带图成果',
        summary: '含实拍与脑图',
        content: '',
        items: [{ title: '卡1', body: '成稿正文', images: [img1] }],
        questions: [],
      },
    });
    expect(out.outputs[0]?.items[0]?.images).toEqual([img1]);
    expect(out.outputs[0]?.items[0]?.imagesAsk).toBeUndefined();

    const swapped = applyAction(out, {
      type: 'editItem',
      stepId: 'a',
      itemId: 'a-1',
      body: '修改后正文',
      images: [img2],
    });
    expect(swapped.outputs[0]?.items[0]?.images).toEqual([img2]);
    expect(swapped.outputs[0]?.items[0]?.imagesAsk).toBeUndefined();

    const cleared = applyAction(swapped, {
      type: 'editItem',
      stepId: 'a',
      itemId: 'a-1',
      body: '纯文正文',
      images: [],
    });
    expect(cleared.outputs[0]?.items[0]?.images).toBeUndefined();
  });
});
