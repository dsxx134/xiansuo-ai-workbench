// 调优的纯规则：一条微调意见该沉淀到哪（写作偏好 / SOP / 知识库 / Skill）、现在走到哪一步、去哪个页面继续调。
// 意见都存在偏好记忆表里：pending = AI 提的或刚记下的，等机主看；confirmed = 机主确认了，写稿时已经会照做；
// adopted = 已经写进去向（SOP 新版、知识库文件、Skill 说明）；dismissed = 不要了。
import { z } from 'zod';
import type { WorkflowStep } from './workbench-engine';

export const TUNE_TARGETS = ['preference', 'sop', 'knowledge', 'skill'] as const;
export type TuneTarget = (typeof TUNE_TARGETS)[number];
export const TARGET_LABEL: Record<TuneTarget, string> = { preference: '记忆偏好', sop: 'SOP', knowledge: '知识库', skill: 'Skill' };
export const TARGET_PAGE: Record<TuneTarget, '/playbooks' | '/materials' | '/skills'> = { preference: '/materials', sop: '/playbooks', knowledge: '/materials', skill: '/skills' };
export const TUNE_SOURCES = ['task_tune', 'chat'] as const;
export const TUNE_ITEM_LIMIT = 5;

export const tuneTarget = (v: unknown): TuneTarget => ((TUNE_TARGETS as readonly unknown[]).includes(v) ? (v as TuneTarget) : 'preference');

// 模型给的一条提议。target 写不对就当写作偏好，不让一条意见因为格式丢掉。
export const tuneItemSchema = z.object({
  said: z.string().max(2000).default(''),
  rule: z.string().min(1).max(600),
  target: z.preprocess(tuneTarget, z.enum(TUNE_TARGETS)),
  step_title: z.string().max(120).default(''),
  ref_name: z.string().max(200).default(''),
  category: z.string().max(20).default('其他'),
  rationale: z.string().max(600).default(''),
  signal: z.enum(['positive', 'negative']).catch('negative').default('negative'),
  exemplar_ref: z.string().max(160).default(''),
  exemplar_snippet: z.string().max(800).default(''),
});
export type TuneItem = z.infer<typeof tuneItemSchema>;
export const tuneOutputSchema = z.object({
  kind: z.preprocess((v) => (v === 'question' ? 'question' : 'opinion'), z.enum(['opinion', 'question'])),
  reply: z.string().max(600).default(''),
  items: z.array(tuneItemSchema).max(8).default([]),
});

export interface TuneRow { id: string; status: string; target: string; task_id: string | null; playbook_id: string | null; updated_at: string }

export const NEW_SKILL_PREFIX = 'new:';
export const isNewSkillRef = (ref: string | null | undefined): boolean => !!ref && ref.startsWith(NEW_SKILL_PREFIX);
export const makeNewSkillRef = (name: string): string => `${NEW_SKILL_PREFIX}${name.trim().slice(0, 60)}`;
export const newSkillNameFromRef = (ref: string | null | undefined): string => (isNewSkillRef(ref) ? ref!.slice(NEW_SKILL_PREFIX.length).trim() : '');

export const isNewSopRef = isNewSkillRef;
export const makeNewSopRef = (name: string): string => `${NEW_SKILL_PREFIX}${name.trim().slice(0, 120)}`;
export const newSopNameFromRef = newSkillNameFromRef;

export function buildNewSkillContent(input: { name: string; rule: string; said?: string | null; rationale?: string | null }): string {
  const parts = [
    `# ${input.name.trim()}`,
    '',
    '## 执行规范',
    `- ${input.rule.trim()}`,
  ];
  if (input.rationale?.trim()) {
    parts.push('', '## 适用背景与依据', input.rationale.trim());
  }
  if (input.said?.trim() && input.said.trim() !== input.rule.trim()) {
    parts.push('', '## 原始反馈', input.said.trim());
  }
  return `${parts.join('\n')}\n`;
}

export function buildNewSopSteps(input: { name: string; rule: string; said?: string | null; rationale?: string | null }): WorkflowStep[] {
  const stepDetail = [
    input.rule.trim(),
    input.rationale?.trim() ? `【设立依据】${input.rationale.trim()}` : '',
    input.said?.trim() && input.said.trim() !== input.rule.trim() ? `【老板原话】${input.said.trim()}` : '',
  ].filter(Boolean).join('\n\n').slice(0, 2000);
  return [
    {
      id: 's1',
      title: `按「${input.name.trim().slice(0, 40)}」准备并执行`,
      detail: stepDetail,
      kind: 'work',
      requiresConfirmation: true,
      pauseOnQuestion: false,
      needs: ['business', 'knowledge'],
      ask: '这次要做哪一笔具体任务？补充背景或相关资料。',
      output: '文档',
      outputName: input.name.trim().slice(0, 60),
      outputPath: '',
      skill: null,
    },
    {
      id: 's2',
      title: '核对成品并完成收尾',
      detail: '对照上一轮结果做最后核对，由老板确认通过后收尾归档。',
      kind: 'work',
      requiresConfirmation: true,
      pauseOnQuestion: false,
      needs: ['knowledge'],
      ask: '',
      output: '文档',
      outputName: '',
      outputPath: '',
      skill: null,
    },
  ];
}

// 四象限硬护栏：单句个人表达习惯、避坑约束或单个工具选用规则，除非明确涉及多阶段流程步骤编排/增删步骤/人工卡点，否则拦截误分进 SOP，自动改归「记忆偏好」。
const MULTI_STAGE_SOP_RE = /(第[一二三四五六七八九十\d]+步|增加一步|新增一步|加一步|删掉这一步|拆成两步|先.+再.+最后|步骤顺序|流程阶段|人工确认节点|发完后|发布前必须停|扇出子任务|端到端流程)/;
const PREF_RULE_HINT_RE = /(必须用|不要用|别用|禁止|避免|绝不|优先用|不要写|别写|流水账|语气|口吻|工具词|专业名词|字数|开头|结尾|采集工具|默认原地覆盖|先查是否已有|先看有没有旧文件|不要从零新建)/;

export function classifyTuningBoundary(input: {
  rule: string;
  said?: string | null;
  proposedTarget: TuneTarget;
  stepTitle?: string | null;
}): { target: TuneTarget; reroutedFrom?: TuneTarget; reason?: string } {
  const target = tuneTarget(input.proposedTarget);
  if (target !== 'sop') return { target };
  const text = `${input.rule ?? ''} ${input.said ?? ''}`.trim();
  if (!text) return { target };
  if (MULTI_STAGE_SOP_RE.test(text)) return { target: 'sop' };
  if (PREF_RULE_HINT_RE.test(text) || (!input.stepTitle?.trim() && text.length <= 220)) {
    return {
      target: 'preference',
      reroutedFrom: 'sop',
      reason: '单句工具选用、避坑约束或风格习惯属于「记忆偏好」，不进入多阶段「业务 SOP」步骤骨架',
    };
  }
  return { target: 'sop' };
}

// 统一「记忆与偏好」总览视图的投影：仅归属 preference 的条目，与顶部导航角标口径完全对齐。
export const memoriesForVault = <T extends { target?: string | null }>(rows: readonly T[]): T[] =>
  rows.filter((r) => tuneTarget(r.target) === 'preference');

// 统一判断存量匹配 vs 增量新建：
// - sop：带 new: 或未命中存量 SOP 列表的明确新名 → 增量 SOP 提议；命中存量列表则返回对应 SOP id；空名随当前任务 SOP，无则退回写作偏好。
// - skill：带 new: 或未命中存量 Skill 的明确新名 → 增量 Skill 提议（不被单个存量 Skill 强行劫持）；仅空名时才兜底唯一存量 Skill 或退回写作偏好。
export function settleTarget(
  item: Pick<TuneItem, 'target' | 'ref_name'>,
  has: { playbook: boolean; playbooks?: { id: string; title: string }[]; skills: { id: string; name: string }[] },
): { target: TuneTarget; ref: string } {
  const name = item.ref_name.trim();
  if (item.target === 'sop') {
    if (isNewSopRef(name)) {
      const clean = newSopNameFromRef(name);
      return clean ? { target: 'sop', ref: makeNewSopRef(clean) } : has.playbook ? { target: 'sop', ref: '' } : { target: 'preference', ref: '' };
    }
    const pbs = has.playbooks ?? [];
    const hit = name ? (pbs.find((p) => p.title === name) ?? pbs.find((p) => p.title.includes(name) || name.includes(p.title))) : undefined;
    if (hit) return { target: 'sop', ref: hit.id };
    if (name) return { target: 'sop', ref: makeNewSopRef(name) };
    return has.playbook ? { target: 'sop', ref: '' } : { target: 'preference', ref: '' };
  }
  if (item.target === 'skill') {
    if (isNewSkillRef(name)) {
      const clean = newSkillNameFromRef(name);
      return clean ? { target: 'skill', ref: makeNewSkillRef(clean) } : { target: 'preference', ref: '' };
    }
    const hit =
      has.skills.find((s) => s.name === name) ??
      (name ? has.skills.find((s) => s.name.includes(name) || name.includes(s.name)) : undefined) ??
      (!name && has.skills.length === 1 ? has.skills[0] : undefined);
    if (hit) return { target: 'skill', ref: hit.id };
    return name ? { target: 'skill', ref: makeNewSkillRef(name) } : { target: 'preference', ref: '' };
  }
  if (item.target === 'knowledge') return { target: 'knowledge', ref: name.replace(/^\/+|\/+$/g, '').slice(0, 120) };
  return { target: 'preference', ref: '' };
}

export interface TuningDestinationInput {
  rule: string;
  said?: string | undefined;
  target: TuneTarget;
  targetRef?: string | undefined;
  stepTitle?: string | undefined;
  currentPlaybook?: { id: string; title: string } | null | undefined;
  playbooks?: readonly { id: string; title: string }[] | undefined;
  steps?: readonly { id: string; title: string }[] | undefined;
  skills?: readonly { id: string; name: string }[] | undefined;
}

export interface TuningDestination {
  target: TuneTarget;
  targetRef: string;
  playbookId: string | null;
  playbookTitle: string;
  stepId: string;
  stepTitle: string;
  reroutedFrom?: TuneTarget;
  reroutedReason?: string;
}

// 统一解析一条调优意见的最终去向（先走 settleTarget 匹配存量 SOP/Skill/新建前缀，再过四象限硬护栏）。
export function resolveTuningDestination(input: TuningDestinationInput): TuningDestination {
  const playbooks = [...(input.playbooks ?? [])];
  const skills = [...(input.skills ?? [])];
  const steps = input.steps ?? [];
  const currentPb = input.currentPlaybook ?? null;
  const refName = input.targetRef !== undefined ? input.targetRef : input.target === 'knowledge' ? '业务口径' : '';
  const rawWhere = settleTarget(
    { target: input.target, ref_name: refName },
    { playbook: !!currentPb, playbooks, skills },
  );
  const boundary = classifyTuningBoundary({
    rule: input.rule,
    said: input.said ?? '',
    proposedTarget: rawWhere.target,
    stepTitle: input.stepTitle ?? '',
  });
  if (boundary.target !== rawWhere.target) {
    return {
      target: boundary.target,
      targetRef: '',
      playbookId: currentPb?.id ?? null,
      playbookTitle: currentPb?.title ?? '',
      stepId: '',
      stepTitle: '',
      ...(boundary.reroutedFrom ? { reroutedFrom: boundary.reroutedFrom } : {}),
      ...(boundary.reason ? { reroutedReason: boundary.reason } : {}),
    };
  }
  if (rawWhere.target === 'sop' && isNewSopRef(rawWhere.ref)) {
    return { target: 'sop', targetRef: rawWhere.ref, playbookId: null, playbookTitle: '', stepId: '', stepTitle: '' };
  }
  if (rawWhere.target === 'sop' && /^[0-9a-f-]{36}$/i.test(rawWhere.ref) && rawWhere.ref !== currentPb?.id) {
    const hitPb = playbooks.find((p) => p.id === rawWhere.ref);
    return {
      target: 'sop',
      targetRef: '',
      playbookId: hitPb?.id ?? null,
      playbookTitle: hitPb?.title ?? '',
      stepId: '',
      stepTitle: (input.stepTitle ?? '').trim().slice(0, 120),
    };
  }
  const stepNeed = (input.stepTitle ?? '').trim();
  const matchedStep = stepNeed
    ? steps.find((x) => x.title === stepNeed || x.title.includes(stepNeed) || stepNeed.includes(x.title))
    : undefined;
  return {
    target: rawWhere.target,
    targetRef: rawWhere.target === 'sop' ? '' : rawWhere.ref,
    playbookId: currentPb?.id ?? null,
    playbookTitle: currentPb?.title ?? '',
    stepId: matchedStep?.id ?? '',
    stepTitle: matchedStep?.title ?? (rawWhere.target === 'sop' ? stepNeed.slice(0, 120) : ''),
  };
}

// 一句意见模型没给出提议时，也原样记下来等机主处理：意见不能丢。
export function fallbackItem(message: string): TuneItem {
  const text = message.trim().slice(0, 600);
  return { said: text, rule: text, target: 'preference', step_title: '', ref_name: '', category: '其他', rationale: '你在任务里说的原话，还没有整理', signal: 'negative', exemplar_ref: '', exemplar_snippet: '' };
}

// 这件事名下的调优：不要了的不显示。
export const tuningOfTask = <T extends TuneRow>(rows: T[], taskId: string): T[] => rows.filter((r) => r.task_id === taskId && r.status !== 'dismissed');
// 某个板块里等着处理的调优：AI 提的（pending）和机主确认过但还没写进去的（confirmed）。
// 外部 Agent 单独提给 SOP / Skill / 知识库的建议（task_id 可为空）也要进对应板块收件箱；写作偏好无任务来源的条目由「记忆与偏好」总览展示，不重复进收件箱。
export const tuningInbox = <T extends TuneRow>(rows: T[], target: TuneTarget): T[] =>
  rows.filter((r) => r.target === target && (target !== 'preference' || r.task_id !== null) && (r.status === 'pending' || r.status === 'confirmed'));

export interface NavPendingCounts {
  tasks: number;
  playbooks: number;
  materials: number;
  skills: number;
  total: number;
}

/**
 * 统计左侧导航四个工作板块各自等待机主拍板的事项数量（互不重复计数）。
 */
export function navPendingCounts(input: {
  tasksPending: number;
  memories: readonly { status: string; target: string; task_id: string | null }[];
  openConflicts: number;
  proposedCategories: number;
}): NavPendingCounts {
  const rows = input.memories.map((m, i) => ({ id: String(i), playbook_id: null, updated_at: '', ...m }));
  const playbooks = tuningInbox(rows, 'sop').length;
  const skills = tuningInbox(rows, 'skill').length;
  const kbPendingMemories = input.memories.filter((m) => {
    const t = tuneTarget(m.target);
    if (t === 'preference') return m.status === 'pending';
    if (t === 'knowledge') return m.status === 'pending' || m.status === 'confirmed';
    return false;
  }).length;
  const materials = kbPendingMemories + input.openConflicts + input.proposedCategories;
  const tasks = input.tasksPending;
  return { tasks, playbooks, materials, skills, total: tasks + playbooks + materials + skills };
}
export const tuneStage = (status: string): '等你看' | '已确认，写稿时会照做' | '已写进去' | '不要了' =>
  status === 'adopted' ? '已写进去' : status === 'confirmed' ? '已确认，写稿时会照做' : status === 'dismissed' ? '不要了' : '等你看';

// 把一条规则追加到 Skill 说明末尾的「调优补充」里；已经有同样的话就不重复加。
export function appendToSkill(content: string, rule: string): { content: string; changed: boolean } {
  const line = `- ${rule.trim()}`;
  if (!rule.trim() || content.includes(line)) return { content, changed: false };
  const next = content.includes('## 调优补充') ? `${content.trimEnd()}\n${line}\n` : `${content.trimEnd()}\n\n## 调优补充\n${line}\n`;
  return { content: next, changed: true };
}

// 一条已生效的意见之后在哪些事的哪一步被带给了 AI。同一件事同一步只记一次（更新时间），最多留最近 20 处。
export const USED_IN_LIMIT = 20;
export const usedInSchema = z.array(z.object({ taskId: z.string(), taskTitle: z.string().default(''), stepId: z.string().default(''), stepTitle: z.string().default(''), at: z.string().default('') })).catch([]);
export type UsedIn = z.infer<typeof usedInSchema>[number];
export function recordUse(raw: unknown, use: UsedIn): UsedIn[] {
  const rest = usedInSchema.parse(raw ?? []).filter((u) => !(u.taskId === use.taskId && u.stepId === use.stepId));
  return [...rest, { ...use, taskTitle: use.taskTitle.slice(0, 120), stepTitle: use.stepTitle.slice(0, 120) }].slice(-USED_IN_LIMIT);
}
// 展示用：同一件事并成一行，最近用上的在前。
export function usesByTask(raw: unknown): { taskId: string; taskTitle: string; steps: string[]; at: string }[] {
  const out = new Map<string, { taskId: string; taskTitle: string; steps: string[]; at: string }>();
  for (const u of usedInSchema.parse(raw ?? [])) {
    const cur = out.get(u.taskId) ?? { taskId: u.taskId, taskTitle: u.taskTitle, steps: [], at: '' };
    if (u.stepTitle && !cur.steps.includes(u.stepTitle)) cur.steps.push(u.stepTitle);
    if (u.at > cur.at) cur.at = u.at;
    out.set(u.taskId, cur);
  }
  return [...out.values()].sort((a, b) => b.at.localeCompare(a.at));
}
// 可以清理的提示：已经生效、但过了 30 天一次都没用上的。只提示，删不删由机主定。
export const STALE_DAYS = 30;
export function isStale(m: { status: string; enabled?: boolean; used_in?: unknown; confirmed_at?: string | null; updated_at: string }, now: number): boolean {
  if (!(m.status === 'confirmed' || m.status === 'adopted') || m.enabled === false) return false;
  if (usedInSchema.parse(m.used_in ?? []).length) return false;
  const since = Date.parse(m.confirmed_at ?? m.updated_at);
  return Number.isFinite(since) && now - since > STALE_DAYS * 86400000;
}

// Graphiti/Zep 风格偏好时序失效判定：当新确认一条记忆偏好时，识别同 SOP 作用域下语义高度重合
// 或主题一致但指令极性反转（不要/禁止/别 vs 必须/一定/优先）的旧生效偏好，保留历史仅置为失效。
const PREF_NEG_POLARITY_RE = /(?:不要|禁止|严禁|禁用|绝不|切忌|避免|不能|不可|少用|(?<![特区类识辨告离分])别)/;
const PREF_POS_POLARITY_RE = /(?:必须|(?<!不)一定|优先|务必|多用|坚持)/;
const PREF_DIRECTIVE_STRIP_RE = /(?:绝对|严格|一律|千万|尽量|适当|不要|禁止|严禁|禁用|绝不|切忌|避免|不能|不可|少用|(?<![特区类识辨告离分])别|必须|(?<!不)一定|优先|务必|多用|坚持)/g;
const PREF_PUNCT_RE = /[\s\u3000，。！？、；：“”‘’（）()【】[\]《》<>·—\-_.,!?;:'"「」]+/g;

export interface ActivePreferenceCandidate {
  id: string;
  rule: string;
  playbook_id?: string | null | undefined;
  target?: string | null | undefined;
  status?: string | null | undefined;
  enabled?: boolean | undefined;
  evidence?: unknown;
}

export type IncomingPreferenceInput =
  | string
  | {
      id?: string | undefined;
      rule: string;
      playbook_id?: string | null | undefined;
    };

type DirectivePolarity = 'negative' | 'positive' | 'neutral';

function detectDirectivePolarity(rule: string): DirectivePolarity {
  const hasNeg = PREF_NEG_POLARITY_RE.test(rule);
  const hasPos = PREF_POS_POLARITY_RE.test(rule);
  if (hasNeg && !hasPos) return 'negative';
  if (hasPos && !hasNeg) return 'positive';
  return 'neutral';
}

function buildRuleBigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(PREF_PUNCT_RE, '');
  const out = new Set<string>();
  if (!clean) return out;
  if (clean.length === 1) {
    out.add(clean);
    return out;
  }
  for (let i = 0; i < clean.length - 1; i += 1) {
    out.add(clean.slice(i, i + 2));
  }
  return out;
}

function bigramOverlap(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): { inter: number; dice: number; minOverlap: number } {
  if (!a.size || !b.size) return { inter: 0, dice: 0, minOverlap: 0 };
  let inter = 0;
  for (const g of a) {
    if (b.has(g)) inter += 1;
  }
  return {
    inter,
    dice: (2 * inter) / (a.size + b.size),
    minOverlap: inter / Math.min(a.size, b.size),
  };
}

export function findSupersededPreferences<T extends ActivePreferenceCandidate>(
  incomingRule: IncomingPreferenceInput,
  existingActivePrefs: readonly T[],
  opts?: { playbookId?: string | null | undefined; excludeId?: string | undefined },
): T[] {
  const ruleText = (typeof incomingRule === 'string' ? incomingRule : incomingRule.rule).trim();
  if (!ruleText) return [];
  const scopePlaybookId =
    opts && 'playbookId' in opts
      ? (opts.playbookId ?? null)
      : typeof incomingRule === 'object'
        ? (incomingRule.playbook_id ?? null)
        : null;
  const excludeId = opts?.excludeId ?? (typeof incomingRule === 'object' ? incomingRule.id : undefined);

  const incomingNorm = ruleText.toLowerCase().replace(PREF_PUNCT_RE, '');
  const incomingTopic = buildRuleBigrams(ruleText.replace(PREF_DIRECTIVE_STRIP_RE, ''));
  const incomingPolarity = detectDirectivePolarity(ruleText);
  if (!incomingNorm || !incomingTopic.size) return [];

  const superseded: T[] = [];
  for (const cand of existingActivePrefs) {
    if (excludeId && cand.id === excludeId) continue;
    if (cand.enabled === false) continue;
    if (cand.target !== undefined && cand.target !== null && tuneTarget(cand.target) !== 'preference') continue;
    if (cand.status !== undefined && cand.status !== null && cand.status !== 'confirmed' && cand.status !== 'adopted') continue;
    if ((cand.playbook_id ?? null) !== scopePlaybookId) continue;

    const candRule = (cand.rule ?? '').trim();
    if (!candRule) continue;
    const candNorm = candRule.toLowerCase().replace(PREF_PUNCT_RE, '');
    if (candNorm === incomingNorm) {
      superseded.push(cand);
      continue;
    }

    const candTopic = buildRuleBigrams(candRule.replace(PREF_DIRECTIVE_STRIP_RE, ''));
    const { inter, dice, minOverlap } = bigramOverlap(incomingTopic, candTopic);
    if (inter >= 2 && dice >= 0.45) {
      superseded.push(cand);
      continue;
    }

    const candPolarity = detectDirectivePolarity(candRule);
    const opposing =
      (incomingPolarity === 'negative' && candPolarity === 'positive') ||
      (incomingPolarity === 'positive' && candPolarity === 'negative');
    if (opposing && ((inter === 1 && dice === 1) || (inter >= 2 && (dice >= 0.3 || minOverlap >= 0.45)))) {
      superseded.push(cand);
    }
  }
  return superseded;
}
