import { z } from 'zod';
import { INITIAL_STEPS, QUESTION, SAMPLE_STEP_OUTPUTS, SAMPLE_TITLE, UNDERSTANDING } from './mock/demo';
import type { Decision, TaskStatus } from './mock/types';
import { callSchema, skillRefSchema, type ExternalCall } from './skills';
import { stepExecutorSchema } from './device-bridge';
import { REUSE_MIN, similarity } from './question-gate';
import { stepSkillsOf } from './sop-skill';

// 底座的纯流转规则：不认识任何一套具体做法，只认识“步骤、产出、待决事项”。
export const RISKY_KINDS = ['publish', 'contact', 'spend'] as const;
export const OUTPUT_KINDS = ['文档', '表格', '内容', '客户资料'] as const;
export const MATERIAL_KINDS = ['business', 'client', 'knowledge'] as const;
// 这三类步骤由机主本人去做，工作台只等他回来说一声做完了。
export const RISKY_DONE_LABEL: Record<(typeof RISKY_KINDS)[number], string> = { publish: '我已发完，继续下一步', contact: '我已联系，继续下一步', spend: '我已付款，继续下一步' };
const isRisky = (kind: string) => (RISKY_KINDS as readonly string[]).includes(kind);

export const stepToolBindingSchema = z.object({
  connectorId: z.string().min(1).max(60),
  actionId: z.string().min(1).max(60),
  timing: z.enum(['before_step', 'on_demand']).default('before_step'),
  inputHint: z.string().max(300).default(''),
});
export type StepToolBinding = z.infer<typeof stepToolBindingSchema>;

// SOP 步骤级「子任务扇出」配置：确认本步产出卡片后，勾选派发为挂在 L1 名下的待确认 L2 子任务（零数据库改表）。
export const stepFanOutSchema = z.object({
  enabled: z.boolean().default(true),
  targetMode: z.enum(['sop', 'skill']).default('sop'),
  targetPlaybookId: z.string().uuid().nullable().optional(),
  targetPlaybookTitle: z.string().max(120).default(''),
  targetSkills: z.array(skillRefSchema).max(6).default([]),
  inheritProject: z.boolean().default(true),
  inheritPriority: z.boolean().default(true),
  extractSchedule: z.boolean().default(true),
});
export type StepFanOut = z.infer<typeof stepFanOutSchema>;

// AI 在理解阶段按需提议的通用可复用 Skill 草案（单任务可提 0 / 1 / 多个，经机主勾选才入库并回挂步骤）。
export const skillProposalSchema = z.object({
  id: z.string().min(1).max(60),
  name: z.string().min(1).max(120),
  description: z.string().max(300).default(''),
  content: z.string().max(12000).default(''),
  stepIds: z.array(z.string().max(80)).max(20).default([]),
  reason: z.string().max(400).default(''),
  savedSkillId: z.string().uuid().optional(),
});
export type SkillProposal = z.infer<typeof skillProposalSchema>;

export const EXECUTION_STYLES = ['goal_loop', 'strict_checklist'] as const;
export type StepExecutionStyle = (typeof EXECUTION_STYLES)[number];

export const stepSchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  detail: z.string().max(2000),
  // 这一步要达成的终态业务目标（可选，兼容旧版不可变 SOP；为空时由 title + detail 共同表达）。
  goal: z.string().max(400).optional(),
  // 交付给机主前由 AI 自检的合格验收标准清单（最多 8 条，可选，兼容旧版）。
  acceptance: z.array(z.string().min(1).max(200)).max(8).optional(),
  // 执行风格：默认 goal_loop（参考路径，遇阻自主绕路）；财务/合规核对等场景可设为 strict_checklist。
  executionStyle: z.enum(EXECUTION_STYLES).optional(),
  // 旧版本里的“示例卖点 / 示例笔记”按普通工作读取。
  kind: z.preprocess((v) => (v === 'selling' || v === 'notes' ? 'work' : v), z.enum(['work', ...RISKY_KINDS])),
  requiresConfirmation: z.boolean(),
  // 不用人确认的步骤遇到资料不足时，默认先用【待补充】占位继续；设为 true 时有疑问必须当场停。
  pauseOnQuestion: z.boolean().default(false),
  needs: z.array(z.enum(MATERIAL_KINDS)).max(3).default([]),
  // 开始这一步之前，必须由人补充的信息或材料；留空表示 AI 可以直接做。
  ask: z.string().max(500).default(''),
  output: z.enum(OUTPUT_KINDS).default('文档'),
  // 这份产出物叫什么、存到知识库的哪个分类；旧版本里没有，按空读取。
  outputName: z.string().max(120).default(''),
  outputPath: z.string().max(130).default(''),
  // 这一步引用的单个 Skill（兼容旧版本）与多个 Skill 组合（新版本支持单步叠加 1–6 个 Skill）。
  skill: skillRefSchema.nullable().optional(),
  skills: z.array(skillRefSchema).max(6).optional(),
  // 跨设备执行器（指定哪台已接入设备的哪个 Agent 来做这一步）；危险步始终置空，旧版本按空读取。
  executor: stepExecutorSchema.nullable().optional(),
  // 步骤级外部只读工具/连接器绑定（仅声明与产前只读预采集，绝不静默触发写入/发布/花钱）。
  tools: z.array(stepToolBindingSchema).max(6).optional(),
  // 步骤级 L1→L2 子任务扇出配置（危险步始终剥离）。
  fanOut: stepFanOutSchema.nullable().optional(),
});
export type WorkflowStep = z.infer<typeof stepSchema>;
type RunStep = WorkflowStep & { status: 'todo' | 'doing' | 'done' };

export function normalizeSteps(steps: WorkflowStep[]): WorkflowStep[] {
  if (!steps.length || steps.length > 20 || new Set(steps.map((s) => s.id)).size !== steps.length) throw new Error('SOP 需要 1–20 个不同的步骤');
  return steps.map((s) => {
    const mergedSkills = stepSkillsOf(s).slice(0, 6);
    const cleanGoal = typeof s.goal === 'string' ? s.goal.trim().slice(0, 400) : '';
    const cleanAcceptance = Array.isArray(s.acceptance)
      ? [...new Set(s.acceptance.map((x) => x.trim().slice(0, 200)).filter(Boolean))].slice(0, 8)
      : [];
    const clean: WorkflowStep = {
      ...s,
      requiresConfirmation: s.requiresConfirmation || isRisky(s.kind),
      pauseOnQuestion: !!s.pauseOnQuestion,
      skill: mergedSkills[0] ?? null,
      ...(mergedSkills.length > 0 ? { skills: mergedSkills } : {}),
      ...(isRisky(s.kind) ? { executor: null } : {}),
    };
    if (cleanGoal) clean.goal = cleanGoal;
    else delete clean.goal;
    if (cleanAcceptance.length) clean.acceptance = cleanAcceptance;
    else delete clean.acceptance;
    if (s.executionStyle === 'strict_checklist' || s.executionStyle === 'goal_loop') clean.executionStyle = s.executionStyle;
    else delete clean.executionStyle;
    if (!mergedSkills.length) delete clean.skills;
    if (isRisky(s.kind)) {
      delete clean.goal;
      delete clean.acceptance;
      delete clean.executionStyle;
      delete clean.tools;
      delete clean.fanOut;
    } else if (clean.fanOut && !clean.fanOut.enabled) {
      delete clean.fanOut;
    }
    return clean;
  });
}

export const sampleSteps: WorkflowStep[] = INITIAL_STEPS.map((s, i) => ({
  id: s.id, title: s.title, detail: s.detail, kind: i === 4 ? 'publish' : 'work', requiresConfirmation: i === 2 || i === 4, pauseOnQuestion: false, needs: [], ask: '', outputName: '', outputPath: '', skill: null,
  output: i === 1 ? '表格' : i === 2 ? '内容' : '文档',
}));

// 一句话的依据：引用了知识库里哪几份资料。
export interface SourceRef { id: string; title: string }
// from：material = 有资料依据；said = 来自机主这次说的话；guess = AI 的推测。
export interface LineBasis { from: 'material' | 'said' | 'guess'; sources: SourceRef[] }
export interface Understanding {
  // refs：按“我已经掌握的资料”里每一条的原文记它的依据；机主改过的那一条就对不上了，不再显示依据。
  refs?: Record<string, LineBasis>;
  ready: boolean; goal: string; materials: string[]; deliverables: string[]; plan: string[];
  question: string | null; questionWhy: string; options: string[]; basis: string;
  // more：除了最关键的那个问题，AI 还想一起问的（不带选项，逐条可答，不答也能开始）。旧任务没有这一项。
  more?: string[];
  engineLabel?: string;
}
// 一份成果里的一个对象（一篇笔记、一条文案、一天的计划）：各自一张卡，可以单独改、单独确认。
// original：人第一次改动之前 AI 写的原文，留着给后面的步骤对比“改了哪里”；没改过就没有。
// prevBody / prevTitle：紧邻上一次修改前的正文与标题，供卡片“对比上一版 / 恢复上一版”使用，不覆盖 original。
// engineLabel：最近产出或改写该卡的引擎铭牌（如 Antigravity · Gemini 4 Neon / 内置 DeepSeek）。
// images：老板给这一条配的图（比如朋友圈配图），只跟着这一条走，不算改稿，也不会发给 AI。
// imagesAsk：配图之后正文又改过（手改、让 AI 改或整步重做），图先留着，等老板说一声还用不用。
// refs：这一条引用了哪些资料；空数组 = 没有引用任何资料；没有这个字段 = 以前做的，没记。
export interface OutputItem { id: string; title: string; body: string; edited: boolean; ok: boolean; original?: string; prevBody?: string; prevTitle?: string; engineLabel?: string; refs?: SourceRef[]; images?: ImageRef[]; imagesAsk?: boolean }
// held：不用人确认的一步里有资料不足的地方，先用【待补充】占位做完，问题留到下一次停下来一起问；
// 到你确认之前，这份成果还能改，也不算成果、不存进知识库。asked：这些问题已经在某次停下来时列给你看过。
export interface StepOutput { stepId: string; title: string; summary: string; content: string; questions: string[]; edited: boolean; items: OutputItem[]; held?: boolean; asked?: boolean; calls?: ExternalCall[]; settled?: Record<string, Settled>; engineLabel?: string }
export const imageRefSchema = z.object({
  name: z.string().min(1).max(160),
  dataUrl: z.string().regex(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/).max(400_000),
});
export type ImageRef = z.infer<typeof imageRefSchema>;
const materialIdsOpt = z.array(z.string().uuid()).max(20).optional();
const imagesOpt = z.array(imageRefSchema).max(3).optional();
// 一条成果最多配几张图（朋友圈九宫格），以及每张压缩后的大小上限：图存在任务数据里，压小一点才不拖慢这件事。
export const ITEM_IMAGE_LIMIT = 9;
export const ITEM_IMAGE_MAX_URL = 110_000;
export const itemImageSchema = imageRefSchema.extend({ dataUrl: imageRefSchema.shape.dataUrl.max(ITEM_IMAGE_MAX_URL) });

export const PLACEHOLDER = '【待补充';
export const placeholders = (text: string) => text.split(PLACEHOLDER).length - 1;
const joinItems = (items: Pick<OutputItem, 'title' | 'body'>[]) => items.map((it) => `${it.title}\n${it.body}`).join('\n\n');
export interface TaskState {
  status: TaskStatus; input: string; answer: string | null; supplements: string[];
  understanding: Understanding; materialIds: string[]; images: ImageRef[];
  steps: RunStep[]; outputs: StepOutput[]; decisions: Decision[];
  activity: { id: string; text: string }[]; seq: number;
  paused: boolean; working: string | null; workingSince?: string | null; error: string | null;
  playbookId: string | null; playbookVersion: number; playbookTitle: string; sample: boolean;
  // 这件事的步骤从哪来：own=引用你自己的 SOP，skill=单点任务按 Skill 直跑（不造假 SOP），reference=未审定的参考草稿，new=AI 新拟的。
  sopSource: SopSource; sopWhy: string;
  // 步骤在确认页被改过、还没存回 SOP；存好之前不能开始。
  sopDirty: boolean;
  // 每一步专门选的资料，以及你亲手改过的地方（goal / materials / deliverables / step:<id>）。
  stepMaterials: Record<string, string[]>; edited: string[];
  // 重做某一步时先替它留着的配图（按第几条存）；新稿出来后挂回同一条上，并标成“等你确认还用不用”。
  keptImages?: Record<string, ImageRef[][]>;
  // 开始前补充的智能去重结论：前面已给齐或只缺一小点时跳过或精简提问（人可随时切回）。
  satisfiedAsks?: Record<string, AskCheck>;
  // 理解阶段按需提议的通用可复用 Skill 草案（0 / 1 / 多个，经机主勾选才入库）。
  skillProposals?: SkillProposal[];
  // 任务级「到点自动激活」开关配置（旧数据默认关闭，仅用于只读采集/起草步骤）。
  autoActivate?: TaskAutoActivate;
  // 按步骤记住历史上已经问过老板的问题（含 redo 重做前问过的），防止重做删掉旧产出后又把同一批问题再问一遍。
  askedByStep?: Record<string, string[]>;
}
export type SopSource = 'own' | 'skill' | 'reference' | 'new';

export const taskAutoActivateSchema = z.object({
  enabled: z.boolean().default(false),
  missedPolicy: z.enum(['run_within_30m', 'skip']).default('run_within_30m'),
  deviceId: z.string().max(80).default(''),
});
export type TaskAutoActivate = z.infer<typeof taskAutoActivateSchema>;

export const askCheckSchema = z.object({
  mode: z.enum(['skip', 'partial']),
  basis: z.string().max(300),
  missing: z.string().max(500).optional(),
});
export type AskCheck = z.infer<typeof askCheckSchema>;

const emptyUnderstanding: Understanding = { ready: false, goal: '', materials: [], deliverables: [], plan: [], question: null, questionWhy: '', options: [], basis: '' };

export function initialTask(input = '', opts: { sample?: boolean; steps?: WorkflowStep[]; playbookId?: string | null; playbookVersion?: number; playbookTitle?: string } = {}): TaskState {
  const steps = opts.sample ? sampleSteps : opts.steps ?? [];
  return {
    status: 'confirming', input, answer: null, supplements: [], understanding: { ...emptyUnderstanding }, materialIds: [], images: [],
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
  const parsedAsks = z.record(z.string().max(80), askCheckSchema).safeParse(r.satisfiedAsks);
  const parsedSkillProposals = z.array(skillProposalSchema).max(6).safeParse(r.skillProposals);
  const parsedAutoActivate = r.autoActivate ? taskAutoActivateSchema.safeParse(r.autoActivate) : null;
  const parsedAskedByStep = z.record(z.string().max(80), z.array(z.string().max(500)).max(20)).safeParse(r.askedByStep);
  const upgraded: TaskState = {
    ...base, ...r,
    understanding: { ...emptyUnderstanding, ...u, ready: legacy ? typeof u.goal === 'string' && u.goal !== '' : !!u.ready },
    steps: steps.success ? steps.data : [],
    outputs: legacy ? [] : (r.outputs as StepOutput[]).map((o) => ({ ...o, questions: Array.isArray(o.questions) ? o.questions : [], items: Array.isArray(o.items) ? o.items.map((it) => ({ ...it, edited: !!it.edited, ok: !!it.ok })) : [] })),
    supplements: Array.isArray(r.supplements) ? r.supplements : [],
    materialIds: Array.isArray(r.materialIds) ? r.materialIds : [],
    images: z.array(imageRefSchema).max(6).catch([]).parse(r.images ?? []),
    decisions: Array.isArray(r.decisions) ? r.decisions : [],
    activity: Array.isArray(r.activity) ? r.activity : [],
    seq: typeof r.seq === 'number' ? r.seq : Array.isArray(r.activity) ? r.activity.length : 0,
    working: typeof r.working === 'string' ? r.working : null,
    ...(typeof r.workingSince === 'string' && r.workingSince ? { workingSince: r.workingSince } : {}),
    error: typeof r.error === 'string' ? r.error : null,
    sample: legacy ? true : !!r.sample,
    status: (r.status as TaskStatus) ?? 'confirming',
    sopSource: r.sopSource === 'own' || r.sopSource === 'skill' || r.sopSource === 'reference' || r.sopSource === 'new' ? r.sopSource : r.playbookId ? 'own' : r.playbookTitle ? 'reference' : 'new',
    sopWhy: typeof r.sopWhy === 'string' ? r.sopWhy : '', sopDirty: !!r.sopDirty,
    stepMaterials: z.record(z.string(), z.array(z.string())).catch({}).parse(r.stepMaterials ?? {}),
    edited: Array.isArray(r.edited) ? r.edited.filter((x): x is string => typeof x === 'string') : [],
  };
  if (parsedAsks.success && Object.keys(parsedAsks.data).length) upgraded.satisfiedAsks = parsedAsks.data;
  else delete upgraded.satisfiedAsks;
  if (parsedSkillProposals.success && parsedSkillProposals.data.length) upgraded.skillProposals = parsedSkillProposals.data;
  else delete upgraded.skillProposals;
  if (parsedAutoActivate?.success && parsedAutoActivate.data.enabled) upgraded.autoActivate = parsedAutoActivate.data;
  else delete upgraded.autoActivate;
  if (parsedAskedByStep.success && Object.keys(parsedAskedByStep.data).length) upgraded.askedByStep = parsedAskedByStep.data;
  else delete upgraded.askedByStep;
  return upgraded;
}

export const MAX_MORE_QUESTIONS = 2; // 对齐理解时，除最关键的那个问题外最多再带几个
const refSchema = z.object({ id: z.string().max(80), title: z.string().max(200) });
const understoodSchema = z.object({
  refs: z.record(z.string().max(500), z.object({ from: z.enum(['material', 'said', 'guess']), sources: z.array(refSchema).max(10) })).optional(),
  goal: z.string().max(5000), materials: z.array(z.string().max(500)).max(30), deliverables: z.array(z.string().max(500)).max(30),
  question: z.string().max(500).nullable(), questionWhy: z.string().max(500), options: z.array(z.string().max(200)).max(6), basis: z.string().max(300),
  more: z.array(z.string().max(500)).max(MAX_MORE_QUESTIONS).optional(),
  materialIds: z.array(z.string()).max(100),
  steps: z.array(stepSchema).max(20).optional(), playbookId: z.string().nullable().optional(), playbookVersion: z.number().int().optional(), playbookTitle: z.string().max(120).optional(),
  sopSource: z.enum(['own', 'skill', 'reference', 'new']).optional(), sopWhy: z.string().max(500).optional(), sopDirty: z.boolean().optional(),
  satisfiedAsks: z.record(z.string().max(80), askCheckSchema).optional(),
  skillProposals: z.array(skillProposalSchema).max(6).optional(),
  engineLabel: z.string().max(80).optional(),
});
export type UnderstoodPayload = z.infer<typeof understoodSchema>;
// settled：提问关卡的结论——第几个问题资料里已有答案（material）、机主以前答过（said）或基于全库生成的推荐建议（suggested）；只用来在卡片上预填回答与引用文档，不替机主作数。
const settledSchema = z.object({
  answer: z.string().max(300),
  from: z.enum(['material', 'said', 'suggested']),
  quote: z.string().max(300),
  materialId: z.string().optional(),
  title: z.string().optional(),
  remarkId: z.string().optional(),
  recommendedMaterialIds: z.array(z.string().max(80)).max(5).optional(),
  recommendedTitles: z.array(z.string().max(200)).max(5).optional(),
});
export type Settled = z.infer<typeof settledSchema>;
const outputSchema = z.object({ stepId: z.string(), title: z.string().min(1).max(300), summary: z.string().max(1000), content: z.string().max(60000).default(''), items: z.array(z.object({ title: z.string().max(300), body: z.string().max(60000), refs: z.array(refSchema).max(20).optional(), images: z.array(itemImageSchema).max(ITEM_IMAGE_LIMIT).optional() })).max(40).default([]), questions: z.array(z.string().max(500)).max(20), calls: z.array(callSchema).max(10).optional(), settled: z.record(z.string(), settledSchema).optional(), engineLabel: z.string().max(80).optional() });

// 用户能做的动作。
export const userActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('answer'), value: z.string().min(1).max(5000) }),
  z.object({ type: z.literal('understanding'), patch: z.object({ goal: z.string().max(5000).optional(), materials: z.array(z.string().max(500)).max(30).optional(), deliverables: z.array(z.string().max(500)).max(30).optional() }) }),
  z.object({ type: z.literal('materials'), ids: z.array(z.string().uuid()).max(100) }),
  // 确认页里微调某一步；若当前绑定了 SOP，改过之后要先存回 SOP 才能开始；单点 Skill 直跑可直接微调。
  z.object({ type: z.literal('step'), stepId: z.string(), patch: z.object({ title: z.string().min(1).max(120).optional(), detail: z.string().max(2000).optional(), goal: z.string().max(400).optional(), acceptance: z.array(z.string().min(1).max(200)).max(8).optional(), executionStyle: z.enum(EXECUTION_STYLES).optional(), ask: z.string().max(500).optional(), skill: skillRefSchema.nullable().optional(), skills: z.array(skillRefSchema).max(6).optional(), executor: stepExecutorSchema.nullable().optional(), tools: z.array(stepToolBindingSchema).max(6).optional(), fanOut: stepFanOutSchema.nullable().optional(), requiresConfirmation: z.boolean().optional(), pauseOnQuestion: z.boolean().optional(), outputName: z.string().max(120).optional(), outputPath: z.string().max(130).optional() }) }),
  // 给某一步专门选资料：只影响这件事，不改 SOP。
  z.object({ type: z.literal('stepMaterials'), stepId: z.string(), ids: z.array(z.string().uuid()).max(30) }),
  // 切换某一步开始前是否跳过补充提问（人可随时改回仍停下问）。
  z.object({ type: z.literal('askMode'), stepId: z.string(), skip: z.boolean() }),
  z.object({ type: z.literal('reunderstand') }),
  // 开始之后随时补充资料、图片或说明。
  z.object({ type: z.literal('attach'), ids: z.array(z.string().uuid()).max(100), note: z.string().max(2000).default(''), images: imagesOpt }),
  z.object({ type: z.literal('supplement'), value: z.string().max(5000).default(''), materialIds: materialIdsOpt, images: imagesOpt }),
  z.object({ type: z.literal('start'), note: z.string().max(2000).optional(), materialIds: materialIdsOpt, images: imagesOpt }), z.object({ type: z.literal('tick') }), z.object({ type: z.literal('pause') }), z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('resolve'), id: z.string(), option: z.string(), note: z.string().max(2000).optional(), materialIds: materialIdsOpt, images: imagesOpt }),
  z.object({ type: z.literal('edit'), stepId: z.string(), content: z.string().max(60000) }),
  // 只改成果里的某一个对象，或单独标记它看过了，或一键恢复紧邻上一版。
  z.object({ type: z.literal('editItem'), stepId: z.string(), itemId: z.string(), title: z.string().min(1).max(300).optional(), body: z.string().max(60000), engineLabel: z.string().max(80).optional(), images: z.array(itemImageSchema).max(ITEM_IMAGE_LIMIT).optional() }),
  z.object({ type: z.literal('restoreItemPrev'), stepId: z.string(), itemId: z.string() }),
  z.object({ type: z.literal('checkItem'), stepId: z.string(), itemId: z.string(), ok: z.boolean() }),
  // 给成果里的某一条配图（整组替换，空数组表示去掉）；已确认的成果也可以配，不改正文。
  z.object({ type: z.literal('itemImages'), stepId: z.string(), itemId: z.string(), images: z.array(itemImageSchema).max(ITEM_IMAGE_LIMIT) }),
  z.object({ type: z.literal('redo'), stepId: z.string(), note: z.string().max(2000).default(''), materialIds: materialIdsOpt, images: imagesOpt }),
  // 回到上一步：现在这一步作废重来，上一步的成果重新摆出来等你改、重做或再确认。
  z.object({ type: z.literal('back') }),
  z.object({ type: z.literal('sample') }),
]);
// 只有服务端在 AI 真实完成后才会应用的动作，浏览器不能提交。
export const systemActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('claim'), target: z.string() }),
  z.object({ type: z.literal('understood'), payload: understoodSchema }),
  z.object({ type: z.literal('output'), payload: outputSchema }),
  z.object({ type: z.literal('fail'), message: z.string().max(500) }),
  // 步骤已存成你自己的 SOP（新建、出新版或退回原版）。
  z.object({ type: z.literal('sop'), playbookId: z.string().uuid(), version: z.number().int().positive(), title: z.string().min(1).max(120), steps: z.array(stepSchema).min(1).max(20).optional(), skillProposals: z.array(skillProposalSchema).max(6).optional() }),
  // 单点任务按 Skill 直接执行（不向 SOP 库造假 SOP）；可选同时回写已勾选保存的 Skill 提案。
  z.object({ type: z.literal('skillRun'), steps: z.array(stepSchema).min(1).max(20), skillProposals: z.array(skillProposalSchema).max(6).optional() }),
]);
export type UserAction = z.infer<typeof userActionSchema>;
export type TaskAction = UserAction | z.infer<typeof systemActionSchema>;

function record(s: TaskState, text: string): TaskState {
  return { ...s, seq: s.seq + 1, activity: [{ id: `a-${s.seq + 1}`, text }, ...s.activity].slice(0, 200) };
}
const WRAPUP = 'wrapup';
const pending = (s: TaskState) => s.decisions.some((d) => !d.resolved);

export const needsUnderstanding = (s: TaskState) => s.status === 'confirming' && !s.understanding.ready;
// 轮到 AI 真正做事的那一步；没有则返回 null。
export function pendingWork(s: TaskState): RunStep | null {
  if (s.status !== 'running' || s.paused || s.working !== null || pending(s)) return null;
  const step = s.steps.find((x) => x.status !== 'done');
  return step && step.status === 'doing' && !isRisky(step.kind) && !s.outputs.some((o) => o.stepId === step.id) ? step : null;
}
export const TASK_LEASE_TTL_MS = 12 * 60_000;
export function isTaskLeaseStale(s: Pick<TaskState, 'working' | 'workingSince'>, nowMs = Date.now(), ttlMs = TASK_LEASE_TTL_MS): boolean {
  if (!s.working || !s.workingSince) return false;
  const ts = Date.parse(s.workingSince);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts >= ttlMs;
}
// 重新打开时先停住等你点“继续”；步骤已经全部做完的不用停，只差收尾，不会再调用 AI。
export function restoreTask(s: TaskState): TaskState { return s.status === 'running' && s.steps.some((x) => x.status !== 'done') ? { ...s, paused: true } : s; }

export function resolveAskChecks(
  steps: readonly Pick<WorkflowStep, 'id' | 'title' | 'kind' | 'ask'>[],
  checks: readonly { step_title: string; status: 'satisfied' | 'partial' | 'missing'; basis?: string | undefined; missing?: string | undefined }[],
): Record<string, AskCheck> {
  const out: Record<string, AskCheck> = {};
  const candidates = steps.filter((s) => !isRisky(s.kind) && !!s.ask.trim());
  if (!candidates.length || !checks.length) return out;
  const matchStep = (rawTitle: string) => {
    const t = rawTitle.trim();
    if (!t) return undefined;
    const exact = candidates.find((s) => s.title.trim() === t);
    if (exact) return exact;
    const fuzzy = candidates.filter((s) => s.title.includes(t) || t.includes(s.title));
    return fuzzy.length === 1 ? fuzzy[0] : undefined;
  };
  for (const c of checks) {
    const step = matchStep(c.step_title);
    if (!step) continue;
    const basis = (c.basis ?? '').trim().slice(0, 300);
    const missing = (c.missing ?? '').trim().slice(0, 500);
    if (c.status === 'satisfied' && basis.length >= 2) {
      out[step.id] = { mode: 'skip', basis };
    } else if (c.status === 'partial' && basis.length >= 2 && missing.length >= 2) {
      out[step.id] = { mode: 'partial', basis, missing };
    }
  }
  return out;
}

function applyUnderstood(s: TaskState, p: UnderstoodPayload): TaskState {
  if (!needsUnderstanding(s)) throw new Error('理解已完成');
  const steps = s.steps.length ? s.steps : normalizeSteps(p.steps ?? []).map((x) => ({ ...x, status: 'todo' as const }));
  const nextAsks: Record<string, AskCheck> = {};
  if (p.satisfiedAsks) {
    for (const st of steps) {
      if (isRisky(st.kind) || !st.ask.trim()) continue;
      const c = p.satisfiedAsks[st.id];
      if (!c) continue;
      const basis = c.basis.trim().slice(0, 300);
      const missing = c.missing?.trim().slice(0, 500);
      if (c.mode === 'skip' && basis) nextAsks[st.id] = { mode: 'skip', basis };
      else if (c.mode === 'partial' && basis && missing) nextAsks[st.id] = { mode: 'partial', basis, missing };
    }
  }
  const nextState: TaskState = {
    ...s, working: null, workingSince: null, error: null, steps, materialIds: p.materialIds,
    playbookId: s.steps.length ? s.playbookId : p.playbookId ?? null,
    playbookVersion: s.steps.length ? s.playbookVersion : p.playbookVersion ?? 1,
    playbookTitle: s.steps.length ? s.playbookTitle : p.playbookTitle ?? '',
    sopSource: s.steps.length ? s.sopSource : p.sopSource ?? (p.playbookId ? 'own' : p.playbookTitle ? 'reference' : 'new'),
    sopWhy: s.steps.length ? s.sopWhy : p.sopWhy ?? '', sopDirty: s.steps.length ? s.sopDirty : !!p.sopDirty,
    understanding: { ...(p.refs ? { refs: p.refs } : {}), ...(p.engineLabel ? { engineLabel: p.engineLabel } : {}), ready: true, goal: p.goal, materials: p.materials, deliverables: p.deliverables, plan: steps.map((x) => x.title), question: s.answer ? null : p.question, questionWhy: p.questionWhy, options: p.options, basis: p.basis, ...(!s.answer && p.question && p.more?.length ? { more: p.more } : {}) },
  };
  if (Object.keys(nextAsks).length) nextState.satisfiedAsks = nextAsks;
  else delete nextState.satisfiedAsks;
  if (p.skillProposals?.length) nextState.skillProposals = p.skillProposals.slice(0, 6);
  else delete nextState.skillProposals;
  return record(nextState, 'AI 讲清了它的理解，等你确认');
}

// 前面几步先占位、还没问过你的问题，按步骤分组列出来。
function carriedQuestions(s: TaskState): { count: number; text: string; stepIds: string[] } {
  const groups = s.outputs.filter((o) => o.held && !o.asked && o.questions.length);
  const count = groups.reduce((n, o) => n + o.questions.length, 0);
  const text = groups.map((o) => `前面「${s.steps.find((x) => x.id === o.stepId)?.title ?? o.title}」先用【待补充】占位的：\n${o.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`).join('\n\n');
  return { count, text, stepIds: groups.map((o) => o.stepId) };
}
function markAsked(s: TaskState) { for (const o of s.outputs) if (o.held) o.asked = true; }
// 还没经你看过的占位成果（步骤已经走过去了）。
export const heldOutputs = (s: Pick<TaskState, 'outputs'>) => s.outputs.filter((o) => o.held);
// 哪几份前序占位成果的遗留问题应该挂在当前这张决定卡上：
// 1. 新引擎生成的决定卡严格以 carriedStepIds 为准（问过一次后重做即为 []，绝不重复追问）；
// 2. 兼容旧任务没写 carriedStepIds 的决定卡：只挂 d.context 里明确提到对应问题的占位成果；
// 3. 只要前序占位成果已不再 held 或问题已被清空，都不再出现。
export function carriedOutputsForDecision(
  s: Pick<TaskState, 'outputs'>,
  d: Pick<Decision, 'context' | 'carriedStepIds'>,
  currentStepId?: string,
): StepOutput[] {
  if (d.carriedStepIds !== undefined) {
    const allow = new Set(d.carriedStepIds);
    return s.outputs.filter((o) => o.held && o.stepId !== currentStepId && allow.has(o.stepId) && o.questions.length > 0);
  }
  return s.outputs.filter(
    (o) => o.held && o.stepId !== currentStepId && o.questions.length > 0 && o.questions.some((q) => d.context.includes(q)),
  );
}

function applyOutput(s: TaskState, p: z.infer<typeof outputSchema>): TaskState {
  const step = s.steps.find((x) => x.id === p.stepId);
  if (!step || step.status !== 'doing' || s.outputs.some((o) => o.stepId === p.stepId)) throw new Error('这一步现在不能写入成果');
  s.working = null; s.workingSince = null; s.error = null;
  const kept = s.keptImages?.[p.stepId] ?? [];
  if (s.keptImages) { const { [p.stepId]: _used, ...rest } = s.keptImages; if (Object.keys(rest).length) s.keptImages = rest; else delete s.keptImages; }
  const items: OutputItem[] = (p.items ?? []).filter((it) => it.body.trim()).map((it, i) => ({ id: `${p.stepId}-${i + 1}`, title: it.title.trim() || `第 ${i + 1} 项`, body: it.body, edited: false, ok: false, ...(p.engineLabel ? { engineLabel: p.engineLabel } : {}), ...(it.refs ? { refs: it.refs } : {}), ...(it.images?.length ? { images: it.images } : kept[i]?.length ? { images: kept[i], imagesAsk: true } : {}) }));
  const content = items.length ? joinItems(items).slice(0, 60000) : p.content ?? '';
  const out: StepOutput = { stepId: p.stepId, title: p.title, summary: p.summary, questions: p.questions, content, items, edited: false, ...(p.engineLabel ? { engineLabel: p.engineLabel } : {}), ...(p.calls?.length ? { calls: p.calls } : {}), ...(p.settled && Object.keys(p.settled).length ? { settled: p.settled } : {}) };
  // 不用人确认、且未开启“有疑问必须当场停”的一步有疑问：只要交得出东西，就先占位往下走，问题留到下一次停下来一起问。一点都交不出来或开启当场停开关时当场停。
  if (!step.requiresConfirmation && !step.pauseOnQuestion && p.questions.length && content.trim()) {
    s.outputs.push({ ...out, held: true });
    step.status = 'done';
    return record(s, `做完了「${step.title}」：有 ${p.questions.length} 处资料不足，先用【待补充】占位，稍后一起问你`);
  }
  const carried = carriedQuestions(s);
  s.outputs.push(out);
  if (step.requiresConfirmation || p.questions.length) {
    const count = p.questions.length + carried.count;
    s.status = 'waiting';
    s.decisions.push({
      id: `confirm-${step.id}`, kind: 'judgement',
      title: count ? `「${step.title}」做好了，有 ${count} 处需要你补充` : `请确认：${step.title}`,
      context: [
        p.questions.length ? `资料里没有这些信息，AI 没有猜：\n${p.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}` : '',
        carried.text,
        count ? '在下面一次答完，AI 可以按你的回答重做这一步；前面带【待补充】的卡片可以直接改，或点“补上”。' : '看一下这一步的成果。没问题就确认；想调整可以直接修改，或补充要求后重做。',
      ].filter(Boolean).join('\n\n'),
      options: [{ id: 'confirm', label: '确认这一步' }],
      carriedStepIds: carried.stepIds,
    });
    markAsked(s);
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
      if (action.patch.goal !== undefined) {
        const cleanGoal = action.patch.goal.trim().slice(0, 400);
        if (cleanGoal) step.goal = cleanGoal;
        else delete step.goal;
      }
      if (action.patch.acceptance !== undefined) {
        const cleanAcceptance = [...new Set(action.patch.acceptance.map((x) => x.trim().slice(0, 200)).filter(Boolean))].slice(0, 8);
        if (cleanAcceptance.length) step.acceptance = cleanAcceptance;
        else delete step.acceptance;
      }
      if (action.patch.skills !== undefined || action.patch.skill !== undefined) {
        const merged = stepSkillsOf({
          skill: action.patch.skill !== undefined ? action.patch.skill : (action.patch.skills !== undefined ? null : step.skill),
          skills: action.patch.skills !== undefined ? action.patch.skills : (action.patch.skill !== undefined ? undefined : step.skills),
        }).slice(0, 6);
        step.skill = merged[0] ?? null;
        if (merged.length) step.skills = merged;
        else delete step.skills;
      }
      if (isRisky(step.kind)) { step.requiresConfirmation = true; step.executor = null; delete step.tools; delete step.fanOut; delete step.goal; delete step.acceptance; delete step.executionStyle; }
      if (action.patch.ask !== undefined && s.satisfiedAsks?.[step.id]) {
        const nextAsks = { ...s.satisfiedAsks };
        delete nextAsks[step.id];
        if (Object.keys(nextAsks).length) s.satisfiedAsks = nextAsks;
        else delete s.satisfiedAsks;
      }
      s.understanding.plan = s.steps.map((x) => x.title);
      if (s.sopSource !== 'skill') s.sopDirty = true;
      s.edited = [...new Set([...s.edited, `step:${step.id}`])];
      return record(s, `你调整了步骤「${step.title}」`);
    }
    case 'askMode': {
      if (s.status !== 'confirming' || s.working !== null || !s.understanding.ready) throw new Error('现在不能调整这一步的补充方式');
      const step = s.steps.find((x) => x.id === action.stepId);
      if (!step || isRisky(step.kind) || !step.ask.trim()) throw new Error('这一步不支持调整开始前补充开关');
      const nextAsks = { ...(s.satisfiedAsks ?? {}) };
      if (action.skip) {
        nextAsks[step.id] = { mode: 'skip', basis: '你已确认前面给的信息够用了' };
        s.satisfiedAsks = nextAsks;
        return record(s, `「${step.title}」已设为开始后直接执行`);
      }
      delete nextAsks[step.id];
      if (Object.keys(nextAsks).length) s.satisfiedAsks = nextAsks;
      else delete s.satisfiedAsks;
      return record(s, `「${step.title}」开始前改为停下来等你补充`);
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
      if (!s.understanding.ready) throw new Error('AI 还没讲清理解，不能定 SOP');
      const steps = action.steps ? normalizeSteps(action.steps).map((x) => ({ ...x, status: 'todo' as const })) : s.steps;
      const keep = new Set(steps.map((x) => x.id));
      const keptAsks = Object.fromEntries(Object.entries(s.satisfiedAsks ?? {}).filter(([k]) => {
        const st = steps.find((x) => x.id === k);
        return keep.has(k) && !!st && !isRisky(st.kind) && !!st.ask.trim();
      }));
      const nextSopState: TaskState = { ...s, steps, playbookId: action.playbookId, playbookVersion: action.version, playbookTitle: action.title, sopSource: 'own', sopDirty: false,
        stepMaterials: Object.fromEntries(Object.entries(s.stepMaterials).filter(([k]) => keep.has(k))),
        edited: action.steps ? s.edited.filter((x) => !x.startsWith('step:')) : s.edited,
        understanding: { ...s.understanding, plan: steps.map((x) => x.title) } };
      if (Object.keys(keptAsks).length) nextSopState.satisfiedAsks = keptAsks;
      else delete nextSopState.satisfiedAsks;
      if (action.skillProposals) {
        if (action.skillProposals.length) nextSopState.skillProposals = action.skillProposals;
        else delete nextSopState.skillProposals;
      }
      return record(nextSopState, `步骤已定为你的 SOP「${action.title}」第 ${action.version} 版`);
    }
    case 'skillRun': {
      if (s.status !== 'confirming' || s.sample) throw new Error('开始之后不能切换执行方式');
      if (!s.understanding.ready) throw new Error('AI 还没讲清理解，不能开始');
      const steps = normalizeSteps(action.steps).map((x) => ({ ...x, status: 'todo' as const }));
      if (!steps.length) throw new Error('至少需要一个执行步骤');
      const keep = new Set(steps.map((x) => x.id));
      const keptAsks = Object.fromEntries(Object.entries(s.satisfiedAsks ?? {}).filter(([k]) => {
        const st = steps.find((x) => x.id === k);
        return keep.has(k) && !!st && !isRisky(st.kind) && !!st.ask.trim();
      }));
      const nextSkillState: TaskState = {
        ...s,
        steps,
        playbookId: null,
        playbookVersion: 1,
        playbookTitle: '',
        sopSource: 'skill',
        sopDirty: false,
        stepMaterials: Object.fromEntries(Object.entries(s.stepMaterials).filter(([k]) => keep.has(k))),
        understanding: { ...s.understanding, plan: steps.map((x) => x.title) },
      };
      if (Object.keys(keptAsks).length) nextSkillState.satisfiedAsks = keptAsks;
      else delete nextSkillState.satisfiedAsks;
      if (action.skillProposals) {
        if (action.skillProposals.length) nextSkillState.skillProposals = action.skillProposals;
        else delete nextSkillState.skillProposals;
      }
      return record(nextSkillState, '已确认按 Skill 直接执行（不新建业务 SOP）');
    }
    case 'attach': {
      if (s.status !== 'running' && s.status !== 'waiting') throw new Error('现在不能补充资料');
      const added = action.ids.filter((x) => !s.materialIds.includes(x));
      const imgs = (action.images ?? []).filter((im) => !s.images.some((x) => x.dataUrl === im.dataUrl));
      if (!added.length && !imgs.length && !action.note.trim()) return source;
      if (s.materialIds.length + added.length > 100) throw new Error('一件事最多用 100 份资料');
      s.materialIds = [...s.materialIds, ...added];
      if (imgs.length) s.images = [...s.images, ...imgs].slice(-6);
      if (action.note.trim()) s.supplements.push(action.note.trim());
      return record(s, added.length ? `你补充了 ${added.length} 份资料` : imgs.length ? `你附上了 ${imgs.length} 张图片` : '你补充了说明');
    }
    case 'supplement': {
      if (s.status !== 'confirming') throw new Error('理解已确认');
      const added = (action.materialIds ?? []).filter((x) => !s.materialIds.includes(x));
      const imgs = (action.images ?? []).filter((im) => !s.images.some((x) => x.dataUrl === im.dataUrl));
      const val = action.value.trim();
      if (!val && !added.length && !imgs.length) throw new Error('请先写下补充说明、引用资料或附上图片');
      if (s.materialIds.length + added.length > 100) throw new Error('一件事最多用 100 份资料');
      const extraLine = val || [added.length ? `补充了 ${added.length} 份资料` : '', imgs.length ? `附上了 ${imgs.length} 张图片` : ''].filter(Boolean).join('，');
      const nextState: TaskState = { ...s, materialIds: [...s.materialIds, ...added], images: imgs.length ? [...s.images, ...imgs].slice(-6) : s.images, answer: s.answer ? `${s.answer}\n${extraLine}` : extraLine, working: null, error: null, understanding: { ...s.understanding, ready: false } };
      delete nextState.satisfiedAsks;
      return record(nextState, '你补充了说明，AI 重新理解');
    }
    case 'reunderstand': {
      if (s.status !== 'confirming') throw new Error('理解已确认');
      const nextState: TaskState = { ...s, working: null, workingSince: null, error: null, understanding: { ...s.understanding, ready: false } };
      delete nextState.satisfiedAsks;
      return record(nextState, '你让 AI 重新理解');
    }
    case 'claim':
      if (s.working !== null) throw new Error('AI 已经在处理，请不要重复提交');
      if (action.target === 'understand' ? !needsUnderstanding(s) : pendingWork(s)?.id !== action.target) throw new Error('现在没有需要 AI 处理的内容');
      return { ...s, working: action.target, workingSince: new Date().toISOString(), error: null };
    case 'understood':
      return applyUnderstood(s, action.payload);
    case 'fail':
      // 只有 AI 正在处理的那一次才会失败；没有在处理时不接受，免得给已完成或没开始的事记上错误。
      if (s.working === null) throw new Error('现在没有正在处理的内容');
      return record({ ...s, working: null, workingSince: null, error: action.message, paused: s.status === 'running' ? true : s.paused }, `没有完成：${action.message}`);
    case 'start': {
      if (s.status !== 'confirming' || !s.understanding.ready || !s.steps.length || (s.understanding.question && !s.answer)) throw new Error('请先回答问题并确认理解');
      // 先定 SOP 或确认单点 Skill 直跑，再产出：多步业务必须引用自有 SOP 且无未存改动；单点活可走 Skill 直跑不造假 SOP。
      const readyViaSop = !!s.playbookId && !s.sopDirty;
      const readyViaSkill = s.sopSource === 'skill' && !s.sopDirty && s.steps.length > 0;
      if (!s.sample && !readyViaSop && !readyViaSkill) throw new Error('先把这几步定成你的 SOP，或确认按 Skill 直接执行，再开始做');
      const note = action.note?.trim() ?? '';
      const added = (action.materialIds ?? []).filter((x) => !s.materialIds.includes(x));
      const imgs = (action.images ?? []).filter((im) => !s.images.some((x) => x.dataUrl === im.dataUrl));
      if (s.materialIds.length + added.length > 100) throw new Error('一件事最多用 100 份资料');
      const hasPrefill = !!note || added.length > 0 || imgs.length > 0 || (action.materialIds?.length ?? 0) > 0;
      const nextMaterialIds = [...s.materialIds, ...added];
      const nextImages = imgs.length ? [...s.images, ...imgs].slice(-6) : s.images;
      const extraLine = note || [added.length ? `补充了 ${added.length} 份资料` : '', imgs.length ? `附上了 ${imgs.length} 张图` : ''].filter(Boolean).join('，');
      const nextSupplements = extraLine ? [...s.supplements, extraLine] : s.supplements;
      let nextSteps = s.steps;
      let nextStepMaterials = s.stepMaterials;
      let nextDecisions = s.decisions;
      const first = s.steps[0];
      if (hasPrefill && first && first.status === 'todo' && !isRisky(first.kind) && first.ask.trim()) {
        nextSteps = s.steps.map((x, idx) => (idx === 0 ? { ...x, status: 'doing' as const } : x));
        if (action.materialIds?.length) {
          const merged = [...new Set([...(s.stepMaterials[first.id] ?? []), ...action.materialIds])];
          nextStepMaterials = { ...s.stepMaterials, [first.id]: merged };
        }
        nextDecisions = [
          ...s.decisions,
          {
            id: `input-${first.id}`,
            kind: 'input',
            title: `开始「${first.title}」前，需要你补充`,
            context: first.ask.trim(),
            options: [{ id: 'provided', label: '补充好了，开始做' }],
            resolved: 'provided',
            ...(extraLine ? { note: extraLine } : {}),
          },
        ];
      }
      return record(
        {
          ...s,
          status: 'running',
          paused: false,
          materialIds: nextMaterialIds,
          images: nextImages,
          supplements: nextSupplements,
          steps: nextSteps,
          stepMaterials: nextStepMaterials,
          decisions: nextDecisions,
        },
        s.sample ? '你确认了任务，开始示例演示' : hasPrefill && first?.ask.trim() ? `你已补充第 1 步「${first.title}」所需内容，AI 开始做` : '你确认了理解，AI 开始做',
      );
    }
    case 'pause':
    case 'resume':
      if (s.status !== 'running') throw new Error('当前不能继续执行');
      return record({ ...s, paused: action.type === 'pause', ...(action.type === 'resume' ? { working: null, workingSince: null, error: null } : {}) }, action.type === 'pause' ? '你暂停了任务' : '你点击了继续');
    case 'output':
      if (s.working !== action.payload.stepId) throw new Error('这一步没有在处理中');
      return applyOutput(s, action.payload);
    case 'edit': {
      const step = s.steps.find((x) => x.id === action.stepId); const out = s.outputs.find((o) => o.stepId === action.stepId);
      if (!step || !out || (step.status === 'done' && !out.held)) throw new Error('这份成果已确认，请到任务清单里打开它修改');
      const hadGaps = placeholders(out.content) > 0;
      out.content = action.content; out.edited = true;
      if (out.held && hadGaps && placeholders(out.content) === 0) { out.questions = []; delete out.settled; }
      return record(s, `你修改了「${step.title}」的成果`);
    }
    case 'editItem':
    case 'restoreItemPrev':
    case 'checkItem': {
      const step = s.steps.find((x) => x.id === action.stepId); const out = s.outputs.find((o) => o.stepId === action.stepId);
      const item = out?.items.find((it) => it.id === action.itemId);
      if (!step || !out || !item || (step.status === 'done' && !out.held)) throw new Error('这份成果已确认，请到任务清单里打开它修改');
      if (action.type === 'checkItem') { item.ok = action.ok; return record(s, action.ok ? `你确认了「${item.title}」` : `你取消了对「${item.title}」的确认`); }
      if (action.type === 'restoreItemPrev') {
        if (item.prevBody === undefined) throw new Error('没有可恢复的上一版内容');
        const nextBody = item.prevBody;
        const nextTitle = item.prevTitle ?? item.title;
        if (item.images?.length && item.body !== nextBody) item.imagesAsk = true;
        item.body = nextBody;
        item.title = nextTitle;
        delete item.prevBody;
        delete item.prevTitle;
        item.edited = true; item.ok = false;
        out.content = joinItems(out.items).slice(0, 60000); out.edited = true;
        return record(s, `你恢复了「${item.title}」的上一版内容`);
      }
      const hadGaps = placeholders(out.content) > 0;
      if (action.title && action.title !== item.title) {
        item.prevTitle = item.title;
        item.title = action.title;
      }
      if (action.images !== undefined) {
        delete item.imagesAsk;
        if (action.images.length) item.images = action.images;
        else delete item.images;
      } else if (item.body !== action.body && item.images?.length) {
        item.imagesAsk = true;
      }
      if (item.body !== action.body) {
        if (item.original === undefined) item.original = item.body;
        item.prevBody = item.body;
      }
      if (action.engineLabel) item.engineLabel = action.engineLabel;
      item.body = action.body; item.edited = true; item.ok = false;
      out.content = joinItems(out.items).slice(0, 60000); out.edited = true;
      if (out.held && hadGaps && placeholders(out.content) === 0) { out.questions = []; delete out.settled; }
      return record(s, `你修改了「${item.title}」`);
    }
    case 'itemImages': {
      if (s.status !== 'running' && s.status !== 'waiting') throw new Error('现在不能配图');
      const item = s.outputs.find((o) => o.stepId === action.stepId)?.items.find((it) => it.id === action.itemId);
      if (!item) throw new Error('没找到要配图的这一条');
      const same = (item.images ?? []).map((x) => x.dataUrl).join('|') === action.images.map((x) => x.dataUrl).join('|');
      if (same && !item.imagesAsk) return source;
      // 提交一遍一样的图 = 改稿之后说“这些图继续用”。
      const asked = !!item.imagesAsk; delete item.imagesAsk;
      if (action.images.length) item.images = action.images; else delete item.images;
      return record(s, same && asked ? `你确认「${item.title}」继续用原来的配图` : action.images.length ? `你给「${item.title}」配了 ${action.images.length} 张图` : `你去掉了「${item.title}」的配图`);
    }
    case 'redo': {
      const step = s.steps.find((x) => x.id === action.stepId);
      if (!step || step.status !== 'doing' || !s.outputs.some((o) => o.stepId === step.id)) throw new Error('这一步现在不能重做');
      const addedIds = (action.materialIds ?? []).filter((x) => !s.materialIds.includes(x));
      if (s.materialIds.length + addedIds.length > 100) throw new Error('一件事最多用 100 份资料');
      if (addedIds.length) s.materialIds = [...s.materialIds, ...addedIds];
      if (action.materialIds?.length) s.stepMaterials = { ...s.stepMaterials, [step.id]: [...new Set([...(s.stepMaterials[step.id] ?? []), ...action.materialIds])].slice(0, 30) };
      const imgs = (action.images ?? []).filter((im) => !s.images.some((x) => x.dataUrl === im.dataUrl));
      if (imgs.length) s.images = [...s.images, ...imgs].slice(-6);
      const prevOut = s.outputs.find((o) => o.stepId === step.id);
      const pics = (prevOut?.items ?? []).map((it) => it.images ?? []);
      if (pics.some((x) => x.length)) s.keptImages = { ...s.keptImages, [step.id]: pics };
      const pendingConfirm = s.decisions.find((d) => d.id === `confirm-${step.id}` && !d.resolved);
      const nextAskedByStep: Record<string, string[]> = { ...(s.askedByStep ?? {}) };
      const rememberStepQs = (sid: string, qs: readonly string[]) => {
        const clean = qs.map((q) => q.trim().slice(0, 500)).filter(Boolean);
        if (!clean.length) return;
        const merged = [...(nextAskedByStep[sid] ?? [])];
        for (const q of clean) if (!merged.includes(q)) merged.push(q);
        nextAskedByStep[sid] = merged.slice(-20);
      };
      if (prevOut?.questions.length) rememberStepQs(step.id, prevOut.questions);
      for (const carriedId of pendingConfirm?.carriedStepIds ?? []) {
        const carriedOut = s.outputs.find((o) => o.stepId === carriedId);
        if (carriedOut?.questions.length) rememberStepQs(carriedId, carriedOut.questions);
      }
      if (Object.keys(nextAskedByStep).length) s.askedByStep = nextAskedByStep;
      s.outputs = s.outputs.filter((o) => o.stepId !== step.id);
      s.decisions = s.decisions.filter((d) => d.id !== `confirm-${step.id}` || d.resolved);
      const parts = [action.note.trim(), action.materialIds?.length ? `已引用 ${action.materialIds.length} 份资料` : '', imgs.length ? `已附 ${imgs.length} 张图片（${imgs.map((x) => x.name).join('、')}）` : ''].filter(Boolean);
      if (parts.length) s.supplements.push(`关于「${step.title}」：${parts.join('；')}`);
      s.status = 'running'; s.paused = false;
      return record(s, `你补充了要求，重做「${step.title}」`);
    }
    case 'back': {
      if (s.working !== null) throw new Error('AI 正在做，等它停下来再回上一步');
      if (s.status !== 'running' && s.status !== 'waiting') throw new Error('现在不能回上一步');
      const at = s.steps.findIndex((x) => x.status !== 'done');
      const cur = at >= 0 ? s.steps[at] : undefined;
      const prev = s.steps[(at >= 0 ? at : s.steps.length) - 1];
      const out = prev ? s.outputs.find((o) => o.stepId === prev.id) : undefined;
      if (!prev || !out) throw new Error('前面没有可以回去的一步');
      if (cur) { cur.status = 'todo'; s.outputs = s.outputs.filter((o) => o.stepId !== cur.id); }
      // 没处理的决定都属于被作废的这一步；上一步以前那次确认也拿掉，换一张新的。
      s.decisions = s.decisions.filter((d) => d.resolved && d.id !== `confirm-${prev.id}`);
      prev.status = 'doing'; delete out.held; delete out.asked;
      s.decisions.push({ id: `confirm-${prev.id}`, kind: 'judgement', title: `请确认：${prev.title}`, context: '你回到了这一步。可以直接修改，或补充要求后重做；再确认之后，后面的步骤会按新的重新做。', options: [{ id: 'confirm', label: '确认这一步' }], carriedStepIds: [] });
      s.status = 'waiting'; s.paused = false; s.error = null;
      return record(s, cur ? `你回到了上一步「${prev.title}」，「${cur.title}」之后会重新做` : `你回到了上一步「${prev.title}」`);
    }
    case 'resolve': {
      const d = s.decisions.find((x) => x.id === action.id && !x.resolved);
      if (!d || !d.options.some((o) => o.id === action.option)) throw new Error('这项决定已处理或选项无效');
      const addedIds = (action.materialIds ?? []).filter((x) => !s.materialIds.includes(x));
      if (s.materialIds.length + addedIds.length > 100) throw new Error('一件事最多用 100 份资料');
      if (addedIds.length) s.materialIds = [...s.materialIds, ...addedIds];
      const inputStep = d.kind === 'input' ? s.steps.find((x) => `input-${x.id}` === d.id) : undefined;
      if (inputStep && action.materialIds?.length) s.stepMaterials = { ...s.stepMaterials, [inputStep.id]: [...new Set([...(s.stepMaterials[inputStep.id] ?? []), ...action.materialIds])].slice(0, 30) };
      const newImgs = action.images ?? [];
      d.resolved = action.option;
      const parts = [action.note?.trim() ?? '', action.materialIds?.length ? `补充引用 ${action.materialIds.length} 份资料` : '', newImgs.length ? `补充图片 ${newImgs.map((x) => x.name).join('、')}` : ''].filter(Boolean);
      if (parts.length) s.supplements.push(parts.join('；'));
      const step = s.steps.find((x) => `confirm-${x.id}` === d.id);
      if (step) step.status = 'done';
      // 输入步骤保留全部图片给即将执行的步骤；确认通过旧步骤后清空旧图，只留本次新附的图给后续步骤。
      if (d.kind === 'input') {
        const fresh = newImgs.filter((im) => !s.images.some((x) => x.dataUrl === im.dataUrl));
        if (fresh.length) s.images = [...s.images, ...fresh].slice(-6);
      } else if (step || d.id === WRAPUP) {
        s.images = newImgs.slice(-6);
        // 你确认过一次，前面先占位的成果也一起算数：从这时起才成为成果、存进知识库。
        for (const o of s.outputs) { delete o.held; delete o.asked; }
      }
      s.status = 'running'; s.paused = false;
      if (d.id === WRAPUP) return record(s, '你看过了先占位的地方，收尾');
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
      if (!step && heldOutputs(s).length) {
        // 后面没有要你确认的步骤了：结束前停一次，不带着没问的问题悄悄做完。
        const carried = carriedQuestions(s); const n = heldOutputs(s).length;
        const remainingGaps = heldOutputs(s).reduce((sum, o) => sum + placeholders(o.content), 0);
        s.status = 'waiting';
        s.decisions.push({ id: WRAPUP, kind: 'judgement', title: remainingGaps > 0 ? `结束前，还有 ${n} 份成果里有【待补充】` : `结束前，还有 ${n} 份先占位做的成果等你确认`, context: [carried.text, '这些地方 AI 没有猜，先占了位。带【待补充】的卡片可以直接改，或点“补上”；看过之后再收尾，它们才算成果、存进知识库。'].filter(Boolean).join('\n\n'), options: [{ id: 'confirm', label: '都看过了，收尾' }], carriedStepIds: carried.stepIds });
        markAsked(s);
        return record(s, '全部做完了，结束前停下来等你看先占位的地方');
      }
      if (!step) return record({ ...s, status: 'done' }, s.sample ? '示例演示完成' : '全部完成，成果已挂在任务清单里这件事下面');
      if (step.status === 'todo') {
        step.status = 'doing';
        if (step.ask.trim() && !isRisky(step.kind)) {
          const check = s.satisfiedAsks?.[step.id];
          const carried = carriedQuestions(s);
          if (check?.mode === 'skip' && !carried.text) {
            return record(s, `开始「${step.title}」（前面已提供所需信息：${check.basis}）`);
          }
          const askBody = check?.mode === 'partial' && check.missing?.trim()
            ? `已收到：${check.basis}\n\n还差这一点补充：${check.missing.trim()}`
            : step.ask.trim();
          s.status = 'waiting';
          s.decisions.push({ id: `input-${step.id}`, kind: 'input', title: `开始「${step.title}」前，需要你补充`, context: [askBody, carried.text].filter(Boolean).join('\n\n'), options: [{ id: 'provided', label: '补充好了，开始做' }], carriedStepIds: carried.stepIds });
          markAsked(s);
          return record(s, `「${step.title}」开始前停下来，等你补充`);
        }
        return record(s, `开始：${step.title}`);
      }
      if (isRisky(step.kind)) {
        s.status = 'waiting';
        const carried = carriedQuestions(s);
        s.decisions.push({ id: `confirm-${step.id}`, kind: 'publish', title: `轮到你了：${step.title}`, context: ['这一步由你本人去做，工作台不会替你发布、联系客户或花钱，只等你回来说一声做完了。任何做法版本都不能关闭这一步确认。', carried.text].filter(Boolean).join('\n\n'), options: [{ id: 'confirm', label: RISKY_DONE_LABEL[step.kind as (typeof RISKY_KINDS)[number]] ?? '确认这一步' }], carriedStepIds: carried.stepIds });
        markAsked(s);
        return record(s, '停下来等待你确认');
      }
      return source; // 轮到 AI 做事，由服务端生成后写入
    }
  }
}

// 这次动作之后新确认完成的步骤成果，存入成果中心。
export function resultsFor(prev: TaskState, next: TaskState) {
  // 先占位的成果要等你确认过才算数。
  const settled = (st: TaskState, id: string) => st.steps.find((p) => p.id === id)?.status === 'done' && !st.outputs.find((o) => o.stepId === id)?.held;
  return next.steps.filter((x) => settled(next, x.id) && !settled(prev, x.id)).flatMap((x) => {
    const o = next.outputs.find((out) => out.stepId === x.id);
    if (!o) return [];
    // step_id：回到上一步再确认时，这一步上一次存的成果由新的替换，不多存一份。
    const base = { business: next.playbookTitle || '临时任务', kind: x.output, summary: o.summary, sample: next.sample, path: x.outputPath, name: x.outputName, step_id: x.id };
    // 多个对象的成果，一个对象存一份，之后可以单独打开、单独改。
    return o.items.length > 1 ? o.items.map((it) => ({ ...base, title: it.title, content: it.body })) : [{ ...base, title: o.title, content: o.content }];
  });
}

// 删掉一份成果后，任务里对应的那张卡也去掉：只在一步有多张卡时才去掉其中一张；只有一张的保留作记录。
export function dropResultItem(source: TaskState, title: string): TaskState {
  const hit = source.outputs.find((o) => !o.held && o.items.length > 1 && o.items.some((it) => it.title === title) && source.steps.find((x) => x.id === o.stepId)?.status === 'done');
  if (!hit) return source;
  const s = structuredClone(source);
  const out = s.outputs.find((o) => o.stepId === hit.stepId)!;
  const at = out.items.findIndex((it) => it.title === title);
  out.items.splice(at, 1);
  out.content = joinItems(out.items).slice(0, 60000);
  return s;
}

// 同一件事里已经问过的问题不再问第二遍（问法略有出入或重做前刚问过的也算同一个），免得每一步都为同一件事停下来。
const bare = (q: string) => q.replace(/[\s，。？！、：；“”"'（）()?!,.:;【】「」]/g, '');
export function freshQuestions(asked: string[], now: string[]): string[] {
  const seen = asked.map(bare).filter((x) => x.length >= 4);
  const out: string[] = [];
  for (const q of now) {
    const b = bare(q); if (!b) continue;
    if (seen.some((x) => x === b || (Math.min(x.length, b.length) >= 8 && (x.includes(b) || b.includes(x) || similarity(x, b) >= REUSE_MIN)))) continue;
    seen.push(b); out.push(q);
  }
  return out;
}

// 汇总本任务历史上已经问过老板的全部问题：包含其他步骤产出里问过的 + 本步及前序步在 redo 重做前问过的，
// 防止重做删掉旧 output 后把老板刚答完的问题又原样或换词再问一遍。
export function previouslyAskedQuestions(
  state: Pick<TaskState, 'outputs' | 'askedByStep'>,
  currentStepId?: string,
): string[] {
  const out: string[] = [];
  const push = (q: string) => {
    const clean = q.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  for (const o of state.outputs) {
    if (o.stepId === currentStepId) continue;
    if (o.held && !o.asked) continue;
    for (const q of o.questions) push(q);
  }
  for (const qs of Object.values(state.askedByStep ?? {})) {
    for (const q of qs) push(q);
  }
  return out;
}

// 区分「本步正文里的【待补充】」与「前面暂存 held 步骤留下的旧【待补充】」：
// 避免前序 held 步骤的旧占位绑架当前步骤的“按回答重做”主按钮（重做本步永远改不到前序卡片）。
export function stepDecisionGaps(
  state: Pick<TaskState, 'outputs'>,
  stepId?: string | null,
): { currentStepGaps: number; carriedHeldGaps: number; currentHasQuestions: boolean; currentNeedsRedo: boolean } {
  const out = stepId ? state.outputs.find((o) => o.stepId === stepId) : undefined;
  const currentStepGaps = out ? placeholders(out.content) : 0;
  const carriedHeldGaps = state.outputs
    .filter((o) => o.held && o.stepId !== stepId)
    .reduce((n, o) => n + placeholders(o.content), 0);
  const currentHasQuestions = Boolean(out && out.questions.length > 0);
  return {
    currentStepGaps,
    carriedHeldGaps,
    currentHasQuestions,
    currentNeedsRedo: currentStepGaps > 0 || currentHasQuestions,
  };
}

export const MAX_STEP_QUESTIONS = 3;

// 单步 AI 追问去重后最多保留 3 条，防止非关键细节把人淹没。
export function trimStepQuestions(asked: string[], now: string[], limit = MAX_STEP_QUESTIONS): string[] {
  return freshQuestions(asked, now).slice(0, Math.max(0, limit)).map((q) => q.slice(0, 500));
}

// 区分“本步最新补充”与“全局与前序补充”：已完成步骤的重做指令已落地到已确认成果里，不再带入后续步骤避免翻旧账。
export function scopeSupplements(
  state: Pick<TaskState, 'answer' | 'supplements' | 'steps'>,
  currentStep: { id: string; title: string },
): { current: string[]; background: string[] } {
  const doneTitles = new Set(state.steps.filter((x) => x.status === 'done' && x.id !== currentStep.id).map((x) => x.title));
  const currentPrefix = `关于「${currentStep.title}」：`;
  const current: string[] = [];
  const background: string[] = state.answer?.trim() ? [state.answer.trim()] : [];
  for (const raw of state.supplements) {
    const text = raw.trim();
    if (!text) continue;
    if (text.startsWith(currentPrefix)) {
      const body = text.slice(currentPrefix.length).trim();
      if (body) current.push(body);
      continue;
    }
    const match = /^关于「([^」]+)」：/.exec(text);
    if (match?.[1] && doneTitles.has(match[1])) continue;
    background.push(text);
  }
  return { current, background };
}

export function reviewSuggestions(events: { action: string }[]) {
  const edits = events.filter((e) => ['edit', 'editItem', 'redo', 'understanding', 'answer', 'step', 'attach', 'supplement'].includes(e.action)).length;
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

export type BatchStartRejectionCode =
  | 'not_confirming'
  | 'not_ready'
  | 'unanswered_question'
  | 'risky_first_step'
  | 'missing_sop';

export function canBatchStartTask(
  state: TaskState,
): { ok: true } | { ok: false; reason: string; code: BatchStartRejectionCode } {
  if (state.status !== 'confirming') {
    return { ok: false, code: 'not_confirming', reason: '已不在等确认状态' };
  }
  if (!state.understanding.ready) {
    return { ok: false, code: 'not_ready', reason: 'AI 还没完成理解，请先点进确认' };
  }
  if (state.understanding.question && !state.answer) {
    return { ok: false, code: 'unanswered_question', reason: '有待回答的问题，请单条补充' };
  }
  const first = state.steps[0];
  if (first && isRisky(first.kind)) {
    return { ok: false, code: 'risky_first_step', reason: '第一步涉及发布/联系/花钱，需单独确认' };
  }
  const readyViaSop = !!state.playbookId && !state.sopDirty;
  const readyViaSkill = state.sopSource === 'skill' && !state.sopDirty && state.steps.length > 0;
  if (!state.steps.length || (!state.sample && !readyViaSop && !readyViaSkill)) {
    return { ok: false, code: 'missing_sop', reason: '先把这几步定成你的 SOP，或确认按 Skill 直接执行，再开始做' };
  }
  return { ok: true };
}
