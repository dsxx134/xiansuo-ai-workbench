// 记忆与偏好库的纯规则：从每周成果改稿、补充意见与改稿台账里汇总真实证据，以及偏好采用、去重与 SOP 写回。
import { z } from 'zod';
import type { TaskState, WorkflowStep } from './workbench-engine';

export const MEMORY_CATEGORIES = ['表达语气', '结构节奏', '禁词避坑', '配图排版', '口径边界', '其他'] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
export const MEMORY_STATUSES = ['pending', 'confirmed', 'adopted', 'dismissed'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export const MEMORY_SOURCES = ['ai_weekly', 'manual'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export const memoryEvidenceSchema = z.object({
  date: z.string().max(30).default(''),
  sourceType: z.enum(['result_edit', 'decision_note', 'ledger_file', 'pasted_pair', 'positive_exemplar']).default('result_edit'),
  signal: z.enum(['positive', 'negative']).optional(),
  exemplarRef: z.string().max(160).optional(),
  remarkId: z.string().max(80).optional(),
  title: z.string().max(160).default(''),
  before: z.string().max(800).default(''),
  after: z.string().max(800).default(''),
  snippet: z.string().max(800).default(''),
});
export type MemoryEvidenceItem = z.infer<typeof memoryEvidenceSchema>;
export type FeedbackSignal = 'positive' | 'negative';

// 机主自己贴进来的「原稿 / 修改稿」：每次最多几组、每段最多多少字。
export const PAIR_LIMIT = 5;
export const PAIR_TEXT_LIMIT = 4000;
export const editPairSchema = z.object({ before: z.string().max(PAIR_TEXT_LIMIT), after: z.string().max(PAIR_TEXT_LIMIT) });
export type EditPair = z.infer<typeof editPairSchema>;

// 只留下真的改过的组：两边都有字、且不完全一样。没改动的不送模型，不花额度。
export function usablePairs(pairs: EditPair[]): EditPair[] {
  return pairs
    .map((p) => ({ before: p.before.trim(), after: p.after.trim() }))
    .filter((p) => p.before && p.after && p.before !== p.after)
    .slice(0, PAIR_LIMIT);
}

// 是不是从机主提交的改稿对比里提炼出来的（区别于每周自动汇总）。
export function fromPastedPair(evidence: MemoryEvidenceItem[]): boolean {
  return evidence.length > 0 && evidence.every((e) => e.sourceType === 'pasted_pair');
}

export interface MemoryRecord {
  id: string;
  owner_id: string;
  playbook_id: string | null;
  playbook_title: string;
  step_id: string;
  step_title: string;
  category: string;
  rule: string;
  rationale: string;
  status: string;
  enabled: boolean;
  source: string;
  evidence_count: number;
  evidence: unknown;
  window_days: number;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
}

export function parseEvidence(raw: unknown): MemoryEvidenceItem[] {
  const parsed = z.array(memoryEvidenceSchema).safeParse(raw);
  return parsed.success ? parsed.data : [];
}

export function normalizeCategory(value: string): MemoryCategory {
  const clean = value.trim();
  return (MEMORY_CATEGORIES as readonly string[]).includes(clean) ? (clean as MemoryCategory) : '其他';
}

export function dedupeRuleKey(rule: string): string {
  return rule
    .toLowerCase()
    .replace(/[\s，。！？、；：“”‘’（）()【】\[\]《》<>·—\-_.,!?;:'"]+/g, '')
    .trim();
}

export interface EvidenceSourceTask {
  id: string;
  title: string;
  updated_at: string;
  state: TaskState;
}

export interface EvidenceSourceMaterial {
  id: string;
  kind: string;
  category: string;
  title: string;
  path: string;
  content: string;
  updated_at: string;
}

export interface EvidenceSourceRemark {
  id: string;
  task_id: string;
  step_id: string;
  step_title: string;
  kind: string;
  said: string;
  asked: string;
  status: string;
  created_at: string;
}

export interface CollectedEvidence {
  evidence: MemoryEvidenceItem[];
  ledgerIds: string[];
  remarkIds: string[];
  stats: { taskCount: number; editCount: number; noteCount: number; ledgerCount: number };
}

const LEDGER_HINT = /(台账|改稿|复盘|偏好|差异|复审|迭代)/;
const dayOf = (iso: string) => (iso || '').slice(0, 10);
const squashNote = (s: string) => s.replace(/\s+/g, '').trim();

export function collectPreferenceEvidence(input: {
  tasks: EvidenceSourceTask[];
  materials: EvidenceSourceMaterial[];
  remarks?: readonly EvidenceSourceRemark[];
  playbookId: string | null;
  sopOutputPaths?: string[];
  windowDays: number;
  now?: Date;
}): CollectedEvidence {
  const now = input.now ?? new Date();
  const days = Math.max(1, Math.min(90, Math.floor(input.windowDays || 7)));
  const cutoffMs = now.getTime() - days * 24 * 60 * 60 * 1000;
  const inWindow = (iso: string) => {
    const t = Date.parse(iso);
    return Number.isFinite(t) && t >= cutoffMs;
  };

  const matchedTasks = input.tasks.filter((t) => {
    if (t.state.sample) return false;
    if (!inWindow(t.updated_at)) return false;
    if (input.playbookId && t.state.playbookId !== input.playbookId) return false;
    return true;
  });
  const matchedTaskById = new Map(matchedTasks.map((t) => [t.id, t]));
  const allTaskById = new Map(input.tasks.map((t) => [t.id, t]));

  const evidence: MemoryEvidenceItem[] = [];
  let editCount = 0;
  let noteCount = 0;
  const globalSeenNotes = new Set<string>();

  for (const t of matchedTasks) {
    const date = dayOf(t.updated_at);
    for (const out of t.state.outputs) {
      if (out.held) continue;
      for (const item of out.items) {
        if (!item.edited || item.original === undefined) continue;
        const before = item.original.trim();
        const after = item.body.trim();
        if (!before || !after || before === after) continue;
        editCount += 1;
        evidence.push({
          date,
          sourceType: 'result_edit',
          title: `${t.title} · ${item.title}`.slice(0, 160),
          before: before.slice(0, 800),
          after: after.slice(0, 800),
          snippet: '',
        });
      }
    }
    const seenNotes = new Set<string>();
    const ans = (t.state.answer ?? '').trim();
    if (ans.length >= 4 && !seenNotes.has(ans)) {
      const clean = ans;
      seenNotes.add(clean);
      globalSeenNotes.add(`${t.id}::${squashNote(clean)}`);
      noteCount += 1;
      evidence.push({
        date,
        sourceType: 'decision_note',
        title: `${t.title} · 确认补充`,
        before: '',
        after: '',
        snippet: clean.slice(0, 800),
      });
    }
    for (const sup of t.state.supplements) {
      const clean = sup.trim();
      if (clean.length < 4 || seenNotes.has(clean)) continue;
      seenNotes.add(clean);
      globalSeenNotes.add(`${t.id}::${squashNote(clean)}`);
      noteCount += 1;
      evidence.push({
        date,
        sourceType: 'decision_note',
        title: `${t.title} · 补充意见`.slice(0, 160),
        before: '',
        after: '',
        snippet: clean.slice(0, 800),
      });
    }
  }

  // 合并来自 workbench_remarks 的有效未消化机主原话（status = 'raw'），与任务补充意见去重后纳入证据池
  const remarkIds: string[] = [];
  for (const r of input.remarks ?? []) {
    if (r.status !== 'raw') continue;
    if (!inWindow(r.created_at)) continue;
    const ownerTask = allTaskById.get(r.task_id);
    if (ownerTask?.state.sample) continue;
    if (input.playbookId) {
      if (!matchedTaskById.has(r.task_id)) continue;
    }
    const said = r.said.trim();
    if (said.length < 4) continue;
    const key = `${r.task_id}::${squashNote(said)}`;
    if (globalSeenNotes.has(key)) {
      remarkIds.push(r.id);
      continue;
    }
    globalSeenNotes.add(key);
    remarkIds.push(r.id);
    noteCount += 1;
    const taskTitle = ownerTask?.title ?? '任务';
    const stepLabel = r.step_title?.trim() ? ` · ${r.step_title.trim()}` : '';
    const snippet = (r.asked?.trim() ? `问：${r.asked.trim()}\n答：${said}` : said).slice(0, 800);
    evidence.push({
      date: dayOf(r.created_at),
      sourceType: 'decision_note',
      remarkId: r.id,
      title: `${taskTitle}${stepLabel} · 机主原话`.slice(0, 160),
      before: '',
      after: '',
      snippet,
    });
  }

  const outputPaths = (input.sopOutputPaths ?? []).map((p) => p.trim()).filter(Boolean);
  const matchedLedgers = input.materials
    .filter((m) => {
      if (m.kind !== 'knowledge') return false;
      if (!inWindow(m.updated_at)) return false;
      const cat = m.category || '';
      const path = m.path || '';
      const title = m.title || '';
      const pathMatch = outputPaths.some((p) => cat === p || cat.startsWith(`${p}/`) || path.includes(p));
      const hintMatch = LEDGER_HINT.test(cat) || LEDGER_HINT.test(title) || LEDGER_HINT.test(path);
      return input.playbookId ? (outputPaths.length ? pathMatch || hintMatch : hintMatch) : hintMatch;
    })
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
    .slice(0, 8);

  const ledgerIds: string[] = [];
  for (const m of matchedLedgers) {
    ledgerIds.push(m.id);
    evidence.push({
      date: dayOf(m.updated_at),
      sourceType: 'ledger_file',
      title: (m.title || m.path || '改稿台账').slice(0, 160),
      before: '',
      after: '',
      snippet: (m.content || '').trim().slice(0, 800),
    });
  }

  return {
    evidence: evidence.slice(0, 40),
    ledgerIds,
    remarkIds,
    stats: {
      taskCount: matchedTasks.length,
      editCount,
      noteCount,
      ledgerCount: matchedLedgers.length,
    },
  };
}

export function memorySignal(evidence: unknown): FeedbackSignal {
  const items = parseEvidence(evidence);
  return items.some((e) => e.signal === 'positive' || e.sourceType === 'positive_exemplar') ? 'positive' : 'negative';
}

export function memoryExemplar(evidence: unknown): { ref: string; snippet: string; title: string } | null {
  const items = parseEvidence(evidence);
  const hit = items.find((e) => (e.signal === 'positive' || e.sourceType === 'positive_exemplar') && (e.snippet.trim() || e.exemplarRef?.trim()));
  if (!hit) return null;
  return {
    ref: (hit.exemplarRef ?? '').trim(),
    snippet: hit.snippet.trim(),
    title: hit.title.trim(),
  };
}

export function buildPositiveEvidence(input: {
  exemplarRef?: string | undefined;
  exemplarSnippet?: string | undefined;
  title?: string | undefined;
  date?: string | undefined;
}): MemoryEvidenceItem[] {
  const date = (input.date || new Date().toISOString()).slice(0, 10);
  const snippet = (input.exemplarSnippet ?? '').trim().slice(0, 800);
  const ref = (input.exemplarRef ?? '').trim().slice(0, 160);
  const title = (input.title ?? '标杆样张').trim().slice(0, 160);
  return [
    {
      date,
      sourceType: 'positive_exemplar',
      signal: 'positive',
      ...(ref ? { exemplarRef: ref } : {}),
      title,
      before: '',
      after: '',
      snippet,
    },
  ];
}

// 只有老板确认并启用的「记忆偏好（target = preference）」才会进入 AI 执行上下文；
// 已写进 SOP / Skill / 知识库的条目（target !== 'preference'）、待确认建议和已忽略项绝不重复塞进提示词配额。
// 正向保留规则与避坑纠偏规则成对注入，并最多附带 3 条有样张片段的标杆参考，控制上下文不膨胀。
export function activeMemoriesForRun(
  memories: (Pick<MemoryRecord, 'playbook_id' | 'category' | 'rule' | 'status' | 'enabled'> & { target?: string | null; evidence?: unknown })[],
  playbookId: string | null,
): { 类别: string; 信号: '正向保留' | '避坑纠偏'; 偏好要求: string; 适用范围: string; 标杆样张?: string }[] {
  let exemplarBudget = 3;
  return memories
    .filter((m) => {
      if (!m.enabled) return false;
      const target = m.target ?? 'preference';
      if (target !== 'preference') return false;
      if (m.status !== 'confirmed' && m.status !== 'adopted') return false;
      return m.playbook_id === null || (playbookId !== null && m.playbook_id === playbookId);
    })
    .slice(0, 20)
    .map((m) => {
      const sig = memorySignal(m.evidence);
      const ex = sig === 'positive' ? memoryExemplar(m.evidence) : null;
      const snippet = ex?.snippet && exemplarBudget > 0 ? (exemplarBudget -= 1, ex.snippet) : '';
      return {
        类别: m.category,
        信号: sig === 'positive' ? ('正向保留' as const) : ('避坑纠偏' as const),
        偏好要求: m.rule,
        适用范围: m.playbook_id ? '当前 SOP 专属' : '通用偏好',
        ...(snippet ? { 标杆样张: snippet } : {}),
      };
    });
}

// 将一条已确认的偏好写入目标 SOP 步骤的固定要求中（幂等去重，不覆盖原步骤内容）。
export function mergePreferenceIntoSteps(
  steps: WorkflowStep[],
  targetStepId: string,
  targetStepTitle: string,
  rule: string,
): { steps: WorkflowStep[]; stepTitle: string; changed: boolean } {
  const cleanRule = rule.trim();
  if (!steps.length || !cleanRule) return { steps, stepTitle: '', changed: false };
  let idx = targetStepId ? steps.findIndex((s) => s.id === targetStepId) : -1;
  if (idx < 0 && targetStepTitle.trim()) {
    const needle = targetStepTitle.trim();
    idx = steps.findIndex((s) => s.title.includes(needle) || needle.includes(s.title));
  }
  if (idx < 0) idx = steps.findIndex((s) => s.kind === 'work');
  if (idx < 0) idx = 0;

  const target = steps[idx]!;
  const existingKey = dedupeRuleKey(target.detail);
  const ruleKey = dedupeRuleKey(cleanRule);
  if (ruleKey && existingKey.includes(ruleKey)) {
    return { steps, stepTitle: target.title, changed: false };
  }
  const line = `- ${cleanRule}`;
  const detail = target.detail.includes('【已确认偏好】')
    ? `${target.detail.trimEnd()}\n${line}`
    : target.detail.trim()
      ? `${target.detail.trimEnd()}\n\n【已确认偏好】\n${line}`
      : `【已确认偏好】\n${line}`;
  const next = steps.map((s, i) => (i === idx ? { ...s, detail: detail.slice(0, 2000) } : s));
  return { steps: next, stepTitle: target.title, changed: true };
}
