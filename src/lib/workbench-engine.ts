import { z } from 'zod';
import { INITIAL_STEPS, QUESTION, SAMPLE_STEP_OUTPUTS, SAMPLE_TITLE, UNDERSTANDING } from './mock/demo';
import type { Decision, TaskStatus } from './mock/types';

// 底座的纯流转规则：不认识任何一套具体做法，只认识“步骤、产出、待决事项”。
export const RISKY_KINDS = ['publish', 'contact', 'spend'] as const;
export const OUTPUT_KINDS = ['文档', '表格', '内容', '客户资料'] as const;
export const MATERIAL_KINDS = ['business', 'client', 'knowledge'] as const;
const isRisky = (kind: string) => (RISKY_KINDS as readonly string[]).includes(kind);

export const stepSchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  detail: z.string().max(2000),
  // 旧版本里的“示例卖点 / 示例笔记”按普通工作读取。
  kind: z.preprocess((v) => (v === 'selling' || v === 'notes' ? 'work' : v), z.enum(['work', ...RISKY_KINDS])),
  requiresConfirmation: z.boolean(),
  needs: z.array(z.enum(MATERIAL_KINDS)).max(3).default([]),
  // 开始这一步之前，必须由人补充的信息或材料；留空表示 AI 可以直接做。
  ask: z.string().max(500).default(''),
  output: z.enum(OUTPUT_KINDS).default('文档'),
  // 这份产出物叫什么、存到知识库的哪个分类；旧版本里没有，按空读取。
  outputName: z.string().max(120).default(''),
  outputPath: z.string().max(130).default(''),
});
export type WorkflowStep = z.infer<typeof stepSchema>;
type RunStep = WorkflowStep & { status: 'todo' | 'doing' | 'done' };

export function normalizeSteps(steps: WorkflowStep[]): WorkflowStep[] {
  if (!steps.length || steps.length > 20 || new Set(steps.map((s) => s.id)).size !== steps.length) throw new Error('SOP 需要 1–20 个不同的步骤');
  return steps.map((s) => ({ ...s, requiresConfirmation: s.requiresConfirmation || isRisky(s.kind) }));
}

export const sampleSteps: WorkflowStep[] = INITIAL_STEPS.map((s, i) => ({
  id: s.id, title: s.title, detail: s.detail, kind: i === 4 ? 'publish' : 'work', requiresConfirmation: i === 2 || i === 4, needs: [], ask: '', outputName: '', outputPath: '',
  output: i === 1 ? '表格' : i === 2 ? '内容' : '文档',
}));

export interface Understanding {
  ready: boolean; goal: string; materials: string[]; deliverables: string[]; plan: string[];
  question: string | null; questionWhy: string; options: string[]; basis: string;
}
// 一份成果里的一个对象（一篇笔记、一条文案、一天的计划）：各自一张卡，可以单独改、单独确认。
export interface OutputItem { id: string; title: string; body: string; edited: boolean; ok: boolean }
export interface StepOutput { stepId: string; title: string; summary: string; content: string; questions: string[]; edited: boolean; items: OutputItem[] }
const joinItems = (items: Pick<OutputItem, 'title' | 'body'>[]) => items.map((it) => `${it.title}\n${it.body}`).join('\n\n');
export interface TaskState {
  status: TaskStatus; input: string; answer: string | null; supplements: string[];
  understanding: Understanding; materialIds: string[];
  steps: RunStep[]; outputs: StepOutput[]; decisions: Decision[];
  activity: { id: string; text: string }[]; seq: number;
  paused: boolean; working: string | null; error: string | null;
  playbookId: string | null; playbookVersion: number; playbookTitle: string; sample: boolean;
  // 这件事的步骤从哪来：own=引用你自己的 SOP，reference=未审定的参考草稿，new=AI 新拟的。
  sopSource: SopSource; sopWhy: string;
  // 步骤在确认页被改过、还没存回 SOP；存好之前不能开始。
  sopDirty: boolean;
  // 每一步专门选的资料，以及你亲手改过的地方（goal / materials / deliverables / step:<id>）。
  stepMaterials: Record<string, string[]>; edited: string[];
}
export type SopSource = 'own' | 'reference' | 'new';

const emptyUnderstanding: Understanding = { ready: false, goal: '', materials: [], deliverables: [], plan: [], question: null, questionWhy: '', options: [], basis: '' };

export function initialTask(input = '', opts: { sample?: boolean; steps?: WorkflowStep[]; playbookId?: string | null; playbookVersion?: number; playbookTitle?: string } = {}): TaskState {
  const steps = opts.sample ? sampleSteps : opts.steps ?? [];
  return {
    status: 'confirming', input, answer: null, supplements: [], understanding: { ...emptyUnderstanding }, materialIds: [],
    steps: steps.length ? normalizeSteps(steps).map((s) => ({ ...s, status: 'todo' as const })) : [],
    outputs: [], decisions: [], activity: [], seq: 0, paused: false, working: null, error: null,
    playbookId: opts.playbookId ?? null, playbookVersion: opts.playbookVersion ?? 1,
    playbookTitle: opts.sample ? SAMPLE_TITLE : opts.playbookTitle ?? '', sample: !!opts.sample,
    sopSource: opts.playbookId ? 'own' : opts.playbookTitle ? 'reference' : 'new', sopWhy: '', sopDirty: false, stepMaterials: {}, edited: [],
  };
}

// 读取早期保存的任务：那时只有示例试运行，所以一律标为示例，缺的字段补默认值。
export function upgradeState(raw: unknown): TaskState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<TaskState> & Record<string, unknown>;
  const legacy = !Array.isArray(r.outputs);
  const base = initialTask(typeof r.input === 'string' ? r.input : '');
  const u = (r.understanding ?? {}) as Partial<Understanding>;
  const steps = z.array(stepSchema.extend({ status: z.enum(['todo', 'doing', 'done']).default('todo') })).safeParse(r.steps ?? []);
  return {
    ...base, ...r,
    understanding: { ...emptyUnderstanding, ...u, ready: legacy ? typeof u.goal === 'string' && u.goal !== '' : !!u.ready },
    steps: steps.success ? steps.data : [],
    outputs: legacy ? [] : (r.outputs as StepOutput[]).map((o) => ({ ...o, items: Array.isArray(o.items) ? o.items.map((it) => ({ ...it, edited: !!it.edited, ok: !!it.ok })) : [] })),
    supplements: Array.isArray(r.supplements) ? r.supplements : [],
    materialIds: Array.isArray(r.materialIds) ? r.materialIds : [],
    decisions: Array.isArray(r.decisions) ? r.decisions : [],
    activity: Array.isArray(r.activity) ? r.activity : [],
    seq: typeof r.seq === 'number' ? r.seq : Array.isArray(r.activity) ? r.activity.length : 0,
    working: typeof r.working === 'string' ? r.working : null,
    error: typeof r.error === 'string' ? r.error : null,
    sample: legacy ? true : !!r.sample,
    status: (r.status as TaskStatus) ?? 'confirming',
    sopSource: r.sopSource === 'own' || r.sopSource === 'reference' || r.sopSource === 'new' ? r.sopSource : r.playbookId ? 'own' : r.playbookTitle ? 'reference' : 'new',
    sopWhy: typeof r.sopWhy === 'string' ? r.sopWhy : '', sopDirty: !!r.sopDirty,
    stepMaterials: z.record(z.string(), z.array(z.string())).catch({}).parse(r.stepMaterials ?? {}),
    edited: Array.isArray(r.edited) ? r.edited.filter((x): x is string => typeof x === 'string') : [],
  };
}

const understoodSchema = z.object({
  goal: z.string().max(5000), materials: z.array(z.string().max(500)).max(30), deliverables: z.array(z.string().max(500)).max(30),
  question: z.string().max(500).nullable(), questionWhy: z.string().max(500), options: z.array(z.string().max(200)).max(6), basis: z.string().max(300),
  materialIds: z.array(z.string()).max(100),
  steps: z.array(stepSchema).max(20).optional(), playbookId: z.string().nullable().optional(), playbookVersion: z.number().int().optional(), playbookTitle: z.string().max(120).optional(),
  sopSource: z.enum(['own', 'reference', 'new']).optional(), sopWhy: z.string().max(500).optional(), sopDirty: z.boolean().optional(),
});
export type UnderstoodPayload = z.infer<typeof understoodSchema>;
const outputSchema = z.object({ stepId: z.string(), title: z.string().min(1).max(300), summary: z.string().max(1000), content: z.string().max(60000).default(''), items: z.array(z.object({ title: z.string().max(300), body: z.string().max(60000) })).max(40).default([]), questions: z.array(z.string().max(500)).max(20) });

// 用户能做的动作。
export const userActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('answer'), value: z.string().min(1).max(5000) }),
  z.object({ type: z.literal('understanding'), patch: z.object({ goal: z.string().max(5000).optional(), materials: z.array(z.string().max(500)).max(30).optional(), deliverables: z.array(z.string().max(500)).max(30).optional() }) }),
  z.object({ type: z.literal('materials'), ids: z.array(z.string().uuid()).max(100) }),
  // 确认页里微调某一步；改过之后要先存回 SOP 才能开始。
  z.object({ type: z.literal('step'), stepId: z.string(), patch: z.object({ title: z.string().min(1).max(120).optional(), detail: z.string().max(2000).optional(), ask: z.string().max(500).optional(), requiresConfirmation: z.boolean().optional(), outputName: z.string().max(120).optional(), outputPath: z.string().max(130).optional() }) }),
  // 给某一步专门选资料：只影响这件事，不改 SOP。
  z.object({ type: z.literal('stepMaterials'), stepId: z.string(), ids: z.array(z.string().uuid()).max(30) }),
  z.object({ type: z.literal('reunderstand') }),
  // 开始之后随时补充资料或说明。
  z.object({ type: z.literal('attach'), ids: z.array(z.string().uuid()).max(100), note: z.string().max(2000).default('') }),
  z.object({ type: z.literal('supplement'), value: z.string().min(1).max(5000) }),
  z.object({ type: z.literal('start') }), z.object({ type: z.literal('tick') }), z.object({ type: z.literal('pause') }), z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('resolve'), id: z.string(), option: z.string(), note: z.string().max(2000).optional() }),
  z.object({ type: z.literal('edit'), stepId: z.string(), content: z.string().max(60000) }),
  // 只改成果里的某一个对象，或单独标记它看过了。
  z.object({ type: z.literal('editItem'), stepId: z.string(), itemId: z.string(), title: z.string().min(1).max(300).optional(), body: z.string().max(60000) }),
  z.object({ type: z.literal('checkItem'), stepId: z.string(), itemId: z.string(), ok: z.boolean() }),
  z.object({ type: z.literal('redo'), stepId: z.string(), note: z.string().max(2000) }),
  z.object({ type: z.literal('sample') }),
]);
// 只有服务端在 AI 真实完成后才会应用的动作，浏览器不能提交。
export const systemActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('claim'), target: z.string() }),
  z.object({ type: z.literal('understood'), payload: understoodSchema }),
  z.object({ type: z.literal('output'), payload: outputSchema }),
  z.object({ type: z.literal('fail'), message: z.string().max(500) }),
  // 步骤已存成你自己的 SOP（新建、出新版或退回原版）。
  z.object({ type: z.literal('sop'), playbookId: z.string().uuid(), version: z.number().int().positive(), title: z.string().min(1).max(120), steps: z.array(stepSchema).min(1).max(20).optional() }),
]);
export type UserAction = z.infer<typeof userActionSchema>;
export type TaskAction = UserAction | z.infer<typeof systemActionSchema>;

function record(s: TaskState, text: string): TaskState {
  return { ...s, seq: s.seq + 1, activity: [{ id: `a-${s.seq + 1}`, text }, ...s.activity].slice(0, 200) };
}
const pending = (s: TaskState) => s.decisions.some((d) => !d.resolved);

export const needsUnderstanding = (s: TaskState) => s.status === 'confirming' && !s.understanding.ready;
// 轮到 AI 真正做事的那一步；没有则返回 null。
export function pendingWork(s: TaskState): RunStep | null {
  if (s.status !== 'running' || s.paused || s.working !== null || pending(s)) return null;
  const step = s.steps.find((x) => x.status !== 'done');
  return step && step.status === 'doing' && !isRisky(step.kind) && !s.outputs.some((o) => o.stepId === step.id) ? step : null;
}
// 重新打开时先停住等你点“继续”；步骤已经全部做完的不用停，只差收尾，不会再调用 AI。
export function restoreTask(s: TaskState): TaskState { return s.status === 'running' && s.steps.some((x) => x.status !== 'done') ? { ...s, paused: true } : s; }

function applyUnderstood(s: TaskState, p: UnderstoodPayload): TaskState {
  if (!needsUnderstanding(s)) throw new Error('理解已完成');
  const steps = s.steps.length ? s.steps : normalizeSteps(p.steps ?? []).map((x) => ({ ...x, status: 'todo' as const }));
  return record({
    ...s, working: null, error: null, steps, materialIds: p.materialIds,
    playbookId: s.steps.length ? s.playbookId : p.playbookId ?? null,
    playbookVersion: s.steps.length ? s.playbookVersion : p.playbookVersion ?? 1,
    playbookTitle: s.steps.length ? s.playbookTitle : p.playbookTitle ?? '',
    sopSource: s.steps.length ? s.sopSource : p.sopSource ?? (p.playbookId ? 'own' : p.playbookTitle ? 'reference' : 'new'),
    sopWhy: s.steps.length ? s.sopWhy : p.sopWhy ?? '', sopDirty: s.steps.length ? s.sopDirty : !!p.sopDirty,
    understanding: { ready: true, goal: p.goal, materials: p.materials, deliverables: p.deliverables, plan: steps.map((x) => x.title), question: s.answer ? null : p.question, questionWhy: p.questionWhy, options: p.options, basis: p.basis },
  }, 'AI 讲清了它的理解，等你确认');
}

function applyOutput(s: TaskState, p: z.infer<typeof outputSchema>): TaskState {
  const step = s.steps.find((x) => x.id === p.stepId);
  if (!step || step.status !== 'doing' || s.outputs.some((o) => o.stepId === p.stepId)) throw new Error('这一步现在不能写入成果');
  s.working = null; s.error = null;
  const items = (p.items ?? []).filter((it) => it.body.trim()).map((it, i) => ({ id: `${p.stepId}-${i + 1}`, title: it.title.trim() || `第 ${i + 1} 项`, body: it.body, edited: false, ok: false }));
  s.outputs.push({ stepId: p.stepId, title: p.title, summary: p.summary, questions: p.questions, content: items.length ? joinItems(items).slice(0, 60000) : p.content ?? '', items, edited: false });
  if (step.requiresConfirmation || p.questions.length) {
    s.status = 'waiting';
    s.decisions.push({
      id: `confirm-${step.id}`, kind: 'judgement',
      title: p.questions.length ? `「${step.title}」有 ${p.questions.length} 处需要你补充` : `请确认：${step.title}`,
      context: p.questions.length ? `资料里没有这些信息，AI 没有猜：\n${p.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}` : '看一下这一步的成果。没问题就确认；想调整可以直接修改，或补充要求后重做。',
      options: [{ id: 'confirm', label: '确认这一步' }],
    });
    return record(s, `做完了「${step.title}」，停下来等你确认`);
  }
  step.status = 'done';
  return record(s, `完成：${step.title}`);
}

export function applyAction(source: TaskState, action: TaskAction): TaskState {
  const s = structuredClone(source);
  switch (action.type) {
    case 'answer':
      if (s.status !== 'confirming') throw new Error('理解已确认');
      return record({ ...s, answer: action.value }, '你补充了说明');
    case 'understanding':
      if (s.status !== 'confirming' || !s.understanding.ready) throw new Error('现在不能修改理解');
      return record({ ...s, edited: [...new Set([...s.edited, ...Object.entries(action.patch).filter(([, v]) => v !== undefined).map(([k]) => k)])], understanding: { ...s.understanding, ...Object.fromEntries(Object.entries(action.patch).filter(([, v]) => v !== undefined)) } }, '你修改了任务理解');
    case 'materials':
      if (s.status !== 'confirming') throw new Error('开始后不能更换资料');
      return record({ ...s, materialIds: action.ids, stepMaterials: Object.fromEntries(Object.entries(s.stepMaterials).map(([k, v]) => [k, v.filter((x) => action.ids.includes(x))])) }, '你调整了要用的资料');
    case 'step': {
      if (s.status !== 'confirming' || !s.understanding.ready || s.sample) throw new Error('现在不能调整步骤');
      const step = s.steps.find((x) => x.id === action.stepId);
      if (!step) throw new Error('没找到这一步');
      const patch = Object.fromEntries(Object.entries(action.patch).filter(([, v]) => v !== undefined));
      if (!Object.keys(patch).length) return source;
      Object.assign(step, patch);
      if (isRisky(step.kind)) step.requiresConfirmation = true;
      s.understanding.plan = s.steps.map((x) => x.title);
      s.sopDirty = true; s.edited = [...new Set([...s.edited, `step:${step.id}`])];
      return record(s, `你调整了步骤「${step.title}」`);
    }
    case 'stepMaterials': {
      if (s.status !== 'confirming' || s.sample) throw new Error('开始后不能更换资料');
      const step = s.steps.find((x) => x.id === action.stepId);
      if (!step) throw new Error('没找到这一步');
      const ids = [...new Set(action.ids)];
      const all = [...new Set([...s.materialIds, ...ids])];
      if (all.length > 100) throw new Error('一件事最多用 100 份资料');
      return record({ ...s, materialIds: all, stepMaterials: { ...s.stepMaterials, [step.id]: ids } }, `你给「${step.title}」选了资料`);
    }
    case 'sop': {
      if (s.status !== 'confirming' || s.sample) throw new Error('开始之后不能再更换 SOP');
      const steps = action.steps ? normalizeSteps(action.steps).map((x) => ({ ...x, status: 'todo' as const })) : s.steps;
      const keep = new Set(steps.map((x) => x.id));
      return record({ ...s, steps, playbookId: action.playbookId, playbookVersion: action.version, playbookTitle: action.title, sopSource: 'own', sopDirty: false,
        stepMaterials: Object.fromEntries(Object.entries(s.stepMaterials).filter(([k]) => keep.has(k))),
        edited: action.steps ? s.edited.filter((x) => !x.startsWith('step:')) : s.edited,
        understanding: { ...s.understanding, plan: steps.map((x) => x.title) } }, `步骤已定为你的 SOP「${action.title}」第 ${action.version} 版`);
    }
    case 'attach': {
      if (s.status !== 'running' && s.status !== 'waiting') throw new Error('现在不能补充资料');
      const added = action.ids.filter((x) => !s.materialIds.includes(x));
      if (!added.length && !action.note.trim()) return source;
      if (s.materialIds.length + added.length > 100) throw new Error('一件事最多用 100 份资料');
      s.materialIds = [...s.materialIds, ...added];
      if (action.note.trim()) s.supplements.push(action.note.trim());
      return record(s, added.length ? `你补充了 ${added.length} 份资料` : '你补充了说明');
    }
    case 'supplement':
      if (s.status !== 'confirming') throw new Error('理解已确认');
      return record({ ...s, answer: s.answer ? `${s.answer}\n${action.value}` : action.value, working: null, error: null, understanding: { ...s.understanding, ready: false } }, '你补充了说明，AI 重新理解');
    case 'reunderstand':
      if (s.status !== 'confirming') throw new Error('理解已确认');
      return record({ ...s, working: null, error: null, understanding: { ...s.understanding, ready: false } }, '你让 AI 重新理解');
    case 'claim':
      if (s.working !== null) throw new Error('AI 已经在处理，请不要重复提交');
      if (action.target === 'understand' ? !needsUnderstanding(s) : pendingWork(s)?.id !== action.target) throw new Error('现在没有需要 AI 处理的内容');
      return { ...s, working: action.target, error: null };
    case 'understood':
      return applyUnderstood(s, action.payload);
    case 'fail':
      return record({ ...s, working: null, error: action.message, paused: s.status === 'running' ? true : s.paused }, `没有完成：${action.message}`);
    case 'start':
      if (s.status !== 'confirming' || !s.understanding.ready || !s.steps.length || (s.understanding.question && !s.answer)) throw new Error('请先回答问题并确认理解');
      // 先定 SOP，再产出：真实的事必须引用一套你自己的 SOP，且步骤的改动已经存回去。
      if (!s.sample && (!s.playbookId || s.sopDirty)) throw new Error('先把这几步定成你的 SOP，再开始做');
      return record({ ...s, status: 'running', paused: false }, s.sample ? '你确认了任务，开始示例演示' : '你确认了理解，AI 开始做');
    case 'pause':
    case 'resume':
      if (s.status !== 'running') throw new Error('当前不能继续执行');
      return record({ ...s, paused: action.type === 'pause', ...(action.type === 'resume' ? { working: null, error: null } : {}) }, action.type === 'pause' ? '你暂停了任务' : '你点击了继续');
    case 'output':
      if (s.working !== action.payload.stepId) throw new Error('这一步没有在处理中');
      return applyOutput(s, action.payload);
    case 'edit': {
      const step = s.steps.find((x) => x.id === action.stepId); const out = s.outputs.find((o) => o.stepId === action.stepId);
      if (!step || !out || step.status === 'done') throw new Error('这份成果已确认，请到任务清单里打开它修改');
      out.content = action.content; out.edited = true;
      return record(s, `你修改了「${step.title}」的成果`);
    }
    case 'editItem':
    case 'checkItem': {
      const step = s.steps.find((x) => x.id === action.stepId); const out = s.outputs.find((o) => o.stepId === action.stepId);
      const item = out?.items.find((it) => it.id === action.itemId);
      if (!step || !out || !item || step.status === 'done') throw new Error('这份成果已确认，请到任务清单里打开它修改');
      if (action.type === 'checkItem') { item.ok = action.ok; return record(s, action.ok ? `你确认了「${item.title}」` : `你取消了对「${item.title}」的确认`); }
      if (action.title) item.title = action.title;
      item.body = action.body; item.edited = true; item.ok = false;
      out.content = joinItems(out.items).slice(0, 60000); out.edited = true;
      return record(s, `你修改了「${item.title}」`);
    }
    case 'redo': {
      const step = s.steps.find((x) => x.id === action.stepId);
      if (!step || step.status !== 'doing' || !s.outputs.some((o) => o.stepId === step.id)) throw new Error('这一步现在不能重做');
      s.outputs = s.outputs.filter((o) => o.stepId !== step.id);
      s.decisions = s.decisions.filter((d) => d.id !== `confirm-${step.id}` || d.resolved);
      if (action.note.trim()) s.supplements.push(`关于「${step.title}」：${action.note.trim()}`);
      s.status = 'running'; s.paused = false;
      return record(s, `你补充了要求，重做「${step.title}」`);
    }
    case 'resolve': {
      const d = s.decisions.find((x) => x.id === action.id && !x.resolved);
      if (!d || !d.options.some((o) => o.id === action.option)) throw new Error('这项决定已处理或选项无效');
      d.resolved = action.option;
      if (action.note?.trim()) s.supplements.push(action.note.trim());
      const step = s.steps.find((x) => `confirm-${x.id}` === d.id);
      if (step) step.status = 'done';
      s.status = 'running'; s.paused = false;
      return record(s, step && isRisky(step.kind) ? '你确认了一项决定（仅记录确认，不实际发布、联系或付款）' : d.kind === 'input' ? '你补充好了，AI 接着做' : `你确认了「${step?.title ?? d.title}」`);
    }
    case 'sample': {
      if (!s.sample) throw new Error('只有示例任务可以使用示例内容');
      if (needsUnderstanding(s)) return applyUnderstood(s, { goal: UNDERSTANDING.goal, materials: UNDERSTANDING.materials, deliverables: UNDERSTANDING.deliverables, question: QUESTION.text, questionWhy: QUESTION.why, options: QUESTION.options, basis: '内置示例，不经过 AI', materialIds: [] });
      const step = pendingWork(s); const demo = step ? SAMPLE_STEP_OUTPUTS[step.id] : undefined;
      if (!step) return source;
      return applyOutput(s, { stepId: step.id, title: demo?.title ?? `${step.title}（示例）`, summary: demo?.summary ?? '示例内容。', content: demo?.content ?? '这是示例做法里的占位内容，不是 AI 生成的成果。', items: demo?.items ?? [], questions: [] });
    }
    case 'tick': {
      if (s.status !== 'running' || s.paused || s.working !== null || pending(s)) return source;
      const step = s.steps.find((x) => x.status !== 'done');
      if (!step) return record({ ...s, status: 'done' }, s.sample ? '示例演示完成' : '全部完成，成果已挂在任务清单里这件事下面');
      if (step.status === 'todo') {
        step.status = 'doing';
        if (step.ask.trim() && !isRisky(step.kind)) {
          s.status = 'waiting';
          s.decisions.push({ id: `input-${step.id}`, kind: 'input', title: `开始「${step.title}」前，需要你补充`, context: step.ask.trim(), options: [{ id: 'provided', label: '补充好了，开始做' }] });
          return record(s, `「${step.title}」开始前停下来，等你补充`);
        }
        return record(s, `开始：${step.title}`);
      }
      if (isRisky(step.kind)) {
        s.status = 'waiting';
        s.decisions.push({ id: `confirm-${step.id}`, kind: 'publish', title: `请确认：${step.title}`, context: '只记录你的决定，不实际发布、联系客户或花钱。任何做法版本都不能关闭这一步确认。', options: [{ id: 'confirm', label: '确认这一步' }] });
        return record(s, '停下来等待你确认');
      }
      return source; // 轮到 AI 做事，由服务端生成后写入
    }
  }
}

// 这次动作之后新确认完成的步骤成果，存入成果中心。
export function resultsFor(prev: TaskState, next: TaskState) {
  return next.steps.filter((x) => x.status === 'done' && prev.steps.find((p) => p.id === x.id)?.status !== 'done').flatMap((x) => {
    const o = next.outputs.find((out) => out.stepId === x.id);
    if (!o) return [];
    const base = { business: next.playbookTitle || '临时任务', kind: x.output, summary: o.summary, sample: next.sample, path: x.outputPath, name: x.outputName };
    // 多个对象的成果，一个对象存一份，之后可以单独打开、单独改。
    return o.items.length > 1 ? o.items.map((it) => ({ ...base, title: it.title, content: it.body })) : [{ ...base, title: o.title, content: o.content }];
  });
}

export function reviewSuggestions(events: { action: string }[]) {
  const edits = events.filter((e) => ['edit', 'redo', 'understanding', 'answer'].includes(e.action)).length;
  const redos = events.filter((e) => e.action === 'redo').length;
  return [
    `这件事里你做了 ${edits} 次修改或补充，其中 ${redos} 次是让 AI 重做。`,
    redos ? '重做多的步骤，说明这一步的要求还不够准：把你补充的要求写进“业务 SOP”对应的那一步，再试跑一次。' : '这次没有重做。同一版 SOP 跑顺了，就可以到“业务 SOP”里把它固化。',
    '发布、联系客户、花钱的确认环节保持不变。',
  ];
}

// 一套 SOP 的某一版完整跑完过几次；跑过至少一次才能固化。
export function cleanRuns(states: Pick<TaskState, 'playbookId' | 'playbookVersion' | 'status' | 'sample'>[], playbookId: string, version: number) {
  return states.filter((s) => !s.sample && s.playbookId === playbookId && s.playbookVersion === version && s.status === 'done').length;
}

// 新建 SOP 前的查重：名称相同，或步骤名称大半重合，就算“已经有一套差不多的”。
const norm = (t: string) => t.replace(/[\s\p{P}]/gu, '').toLowerCase();
export function similarSops<T extends { title: string; steps: { title: string }[] }>(title: string, steps: { title: string }[], existing: T[]): T[] {
  const mine = new Set(steps.map((x) => norm(x.title)).filter(Boolean));
  return existing.filter((e) => {
    if (norm(e.title) && norm(e.title) === norm(title)) return true;
    const theirs = new Set(e.steps.map((x) => norm(x.title)).filter(Boolean));
    const both = [...mine].filter((x) => theirs.has(x)).length;
    const union = new Set([...mine, ...theirs]).size;
    return union > 0 && both / union >= 0.6;
  });
}
