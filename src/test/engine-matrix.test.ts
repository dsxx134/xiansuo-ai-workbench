// 任务的“每种状态 × 每种操作”全量枚举：每一格写明允许（ok）、原样不动（same）还是拒绝（no），
// 并对所有格子检查不变量。新增状态或操作时，这张表必须跟着补，否则测试会失败。
import { describe, expect, it } from 'vitest';
import { applyAction, initialTask, systemActionSchema, userActionSchema, type TaskAction, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';

const SOP = '11111111-1111-4111-8111-111111111111';
const M = '22222222-2222-4222-8222-222222222222';
const step = (id: string, o: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, title: `步骤${id}`, detail: '', kind: 'work', requiresConfirmation: false, pauseOnQuestion: false, needs: [], output: '文档', ask: '', outputName: '', outputPath: '', ...o });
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

const STATES: Record<string, TaskState> = { fresh, understanding, ready, asked, noSop, dirty, doingA, workingA, pausedA, failedA, waitA, askB, doingB, beforeP, riskP, afterP, done, heldH, waitK, wrapH, stopQ, sampleFresh, sampleReady, sampleRun };

// 每种操作都对着“当前这一步”提交一份合法的内容。
const current = (s: TaskState) => s.steps.find((x) => x.status !== 'done')?.id ?? s.steps[s.steps.length - 1]?.id ?? 'a';
const openDecision = (s: TaskState) => s.decisions.find((d) => !d.resolved);
const ACTIONS: Record<string, (s: TaskState) => TaskAction> = {
  answer: () => ({ type: 'answer', value: '第一款' }),
  understanding: () => ({ type: 'understanding', patch: { goal: '新目标' } }),
  materials: () => ({ type: 'materials', ids: [M] }),
  step: (s) => ({ type: 'step', stepId: current(s), patch: { detail: '再改' } }),
  stepMaterials: (s) => ({ type: 'stepMaterials', stepId: current(s), ids: [M] }),
  reunderstand: () => ({ type: 'reunderstand' }),
  attach: () => ({ type: 'attach', ids: [M], note: '补充说明' }),
  supplement: () => ({ type: 'supplement', value: '补充一句' }),
  start: () => ({ type: 'start' }), tick: () => ({ type: 'tick' }), pause: () => ({ type: 'pause' }), resume: () => ({ type: 'resume' }),
  resolve: (s) => { const d = openDecision(s); return { type: 'resolve', id: d?.id ?? 'none', option: d?.options[0]?.id ?? 'confirm' }; },
  edit: (s) => ({ type: 'edit', stepId: current(s), content: '人改的' }),
  editItem: (s) => ({ type: 'editItem', stepId: current(s), itemId: `${current(s)}-1`, body: '人改的一条' }),
  checkItem: (s) => ({ type: 'checkItem', stepId: current(s), itemId: `${current(s)}-1`, ok: true }),
  redo: (s) => ({ type: 'redo', stepId: current(s), note: '再口语一点' }),
  sample: () => ({ type: 'sample' }),
  claim: (s) => ({ type: 'claim', target: s.status === 'confirming' ? 'understand' : current(s) }),
  understood: () => understood(),
  output: (s) => output(current(s)),
  fail: () => ({ type: 'fail', message: '超时' }),
  sop: () => ({ type: 'sop', playbookId: SOP, version: 2, title: '我的 SOP' }),
};
const SYSTEM = ['claim', 'understood', 'output', 'fail', 'sop'];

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
  ready: 'answer understanding materials step stepMaterials reunderstand supplement start tick= sop',
  asked: 'answer understanding materials step stepMaterials reunderstand supplement tick= sop',
  noSop: 'answer understanding materials step stepMaterials reunderstand supplement tick= sop',
  dirty: 'answer understanding materials step stepMaterials reunderstand supplement tick= sop',
  doingA: 'attach tick= pause resume claim',
  workingA: 'attach tick= pause resume output fail',
  pausedA: 'attach tick= pause resume',
  failedA: 'attach tick= pause resume',
  waitA: 'attach tick= resolve edit editItem checkItem redo',
  askB: 'attach tick= resolve',
  doingB: 'attach tick= pause resume claim',
  beforeP: 'attach tick pause resume',
  riskP: 'attach tick= resolve',
  afterP: 'attach tick pause resume',
  done: 'tick=',
  heldH: 'attach tick pause resume',
  waitK: 'attach tick= resolve edit editItem checkItem redo',
  wrapH: 'attach tick= resolve edit editItem checkItem',
  stopQ: 'attach tick= resolve edit editItem checkItem redo',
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
      for (const o of s.outputs.filter((o) => o.held)) if (name !== 'resolve') expect(next.outputs.find((y) => y.stepId === o.stepId)?.held, `${at}：占位成果未经确认就放行`).toBe(true);
      // 还有占位成果没看过的任务不会结束。
      if (next.status === 'done') expect(next.outputs.some((o) => o.held), `${at}：带着没看过的占位成果结束`).toBe(false);
      // 步骤只会往前走，不会从完成退回去。
      for (const x of s.steps.filter((x) => x.status === 'done')) expect(next.steps.find((y) => y.id === x.id)?.status, `${at}：${x.id} 从完成退回`).toBe('done');
      // 有待你决定的事时，任务一定停在“等你”。
      if (next.decisions.some((d) => !d.resolved)) expect(next.status, `${at}：有待决定却没有停下`).toBe('waiting');
      // 全部完成的任务不会再变。
      if (s.status === 'done') expect(next.status, `${at}：完成的任务被改了状态`).toBe('done');
    }
  });

  it('AI 才能做的操作，浏览器提交不了', () => {
    for (const name of SYSTEM) expect(userActionSchema.safeParse(ACTIONS[name]!(doingA)).success, name).toBe(false);
    for (const name of Object.keys(ACTIONS).filter((n) => !SYSTEM.includes(n))) expect(userActionSchema.safeParse(ACTIONS[name]!(waitA)).success, name).toBe(true);
  });

  it('真实任务没有定成自己的 SOP、或步骤改了没存回去，都不能开始', () => {
    expect(cell(noSop, 'start').kind).toBe('no');
    expect(cell(dirty, 'start').kind).toBe('no');
    expect(cell(run(dirty, { type: 'sop', playbookId: SOP, version: 2, title: '我的 SOP' }), 'start').kind).toBe('ok');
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
