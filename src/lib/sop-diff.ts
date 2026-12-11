// SOP 两个版本之间的差异：纯规则，只比较不改动。步骤按 id 对应，id 对不上再按标题对应。
import { executorKey, executorLabel } from './device-bridge';
import { effectiveExecutionStyle } from './goal-loop-contract';
import type { StepExecutionStyle, WorkflowStep } from './workbench-engine';
import { skillRefKey } from './skills';
import { stepSkillsOf } from './sop-skill';

export interface FieldChange { label: string; before: string; after: string }
export interface RuleLine { type: 'same' | 'added' | 'removed'; text: string }
export interface StepDiff {
  status: 'same' | 'changed' | 'added' | 'removed';
  before: WorkflowStep | null;
  after: WorkflowStep | null;
  // 在各自版本里是第几步（从 1 起），没有则为 0。
  beforeNo: number;
  afterNo: number;
  moved: boolean;
  changes: FieldChange[];
  // 这一步的写作要求（步骤说明）逐行对比。
  rules: RuleLine[];
}
export interface SopDiff { steps: StepDiff[]; added: number; removed: number; changed: number; same: number }
export type StepDiffTarget = Omit<WorkflowStep, 'id'> & { id?: string | undefined };

const KIND_LABEL: Record<WorkflowStep['kind'], string> = { work: 'AI 来做', publish: '你本人去发布', contact: '你本人去联系', spend: '你本人去付款' };
const EXECUTION_STYLE_LABEL: Record<StepExecutionStyle, string> = { goal_loop: '目标自主循环', strict_checklist: '严格清单核对' };
const NEED_LABEL: Record<string, string> = { business: '业务资料', client: '客户资料', knowledge: '知识库' };
const yes = (v: boolean) => (v ? '是' : '否');
const none = (v: string | undefined) => (v ?? '').trim() || '（无）';
const normalizeAcceptance = (list: readonly string[] | undefined): string[] =>
  (list ?? []).map((x) => x.trim()).filter(Boolean);

const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);

// 逐行对比（最长公共子序列）：保持原顺序，标出新增与删去的行。
export function diffLines(before: string, after: string): RuleLine[] {
  const a = lines(before); const b = lines(after);
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: RuleLine[] = [];
  let i = 0; let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i]! }); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) { out.push({ type: 'removed', text: a[i]! }); i++; }
    else { out.push({ type: 'added', text: b[j]! }); j++; }
  }
  while (i < a.length) out.push({ type: 'removed', text: a[i++]! });
  while (j < b.length) out.push({ type: 'added', text: b[j++]! });
  return out;
}

const fanOutKey = (s: StepDiffTarget): string => {
  const f = s.fanOut;
  if (!f?.enabled) return '';
  return JSON.stringify({
    targetMode: f.targetMode,
    targetPlaybookId: f.targetPlaybookId ?? null,
    targetPlaybookTitle: f.targetPlaybookTitle,
    targetSkills: f.targetSkills.map(skillRefKey),
    inheritProject: f.inheritProject,
    inheritPriority: f.inheritPriority,
    extractSchedule: f.extractSchedule,
  });
};

const fanOutDesc = (s: StepDiffTarget): string => {
  const f = s.fanOut;
  if (!f?.enabled) return '（未开启）';
  const target = f.targetMode === 'skill'
    ? `Skill：${f.targetSkills.map((k) => k.name).join(' + ') || '未指定'}`
    : `SOP：${f.targetPlaybookTitle || '自动匹配'}`;
  return `${target}${f.extractSchedule ? '（提取排期）' : ''}`;
};

const toolsKey = (s: StepDiffTarget): string =>
  (s.tools ?? []).map((t) => `${t.connectorId}:${t.actionId}:${t.timing}:${t.inputHint.trim()}`).join('|');

const toolsDesc = (s: StepDiffTarget): string =>
  (s.tools ?? []).map((t) => `${t.connectorId}:${t.actionId}${t.timing === 'on_demand' ? '（按需）' : ''}`).join('、') || '（无）';

// 统一步骤字段差异计算：供版本对比页与 AI 选做法核对（sop-match）共用，覆盖 WorkflowStep / DraftStep 全部结构字段。
export function stepFieldChanges(
  a: StepDiffTarget,
  b: StepDiffTarget,
  opts: { includeDetail?: boolean } = {},
): FieldChange[] {
  const includeDetail = opts.includeDetail !== false;
  const needsA = [...a.needs].sort();
  const needsB = [...b.needs].sort();
  const accA = normalizeAcceptance(a.acceptance);
  const accB = normalizeAcceptance(b.acceptance);
  const accChanged = JSON.stringify(accA) !== JSON.stringify(accB);
  const accBefore = accA.length ? accA.join('；') : '（无）';
  const accAfter = accB.length ? accB.join('；') : '（无）';
  const rows: [string, string, string][] = [
    ['步骤名称', a.title.trim(), b.title.trim()],
    ['目标', none(a.goal), none(b.goal)],
    ...(includeDetail ? [['步骤要求', none(a.detail), none(b.detail)] as [string, string, string]] : []),
    ...(accChanged
      ? [['验收标准', accBefore === accAfter ? accA.join(' | ') : accBefore, accBefore === accAfter ? accB.join(' | ') : accAfter] as [string, string, string]]
      : []),
    ['执行方式', EXECUTION_STYLE_LABEL[effectiveExecutionStyle(a)], EXECUTION_STYLE_LABEL[effectiveExecutionStyle(b)]],
    ['谁来做', KIND_LABEL[a.kind], KIND_LABEL[b.kind]],
    ['做完要你确认', yes(a.requiresConfirmation), yes(b.requiresConfirmation)],
    ['有疑问先停下', yes(!!a.pauseOnQuestion), yes(!!b.pauseOnQuestion)],
    ['开始前要你补充', none(a.ask), none(b.ask)],
    ['用到的资料', none(needsA.map((n) => NEED_LABEL[n] ?? n).join('、')), none(needsB.map((n) => NEED_LABEL[n] ?? n).join('、'))],
    ['产出类型', a.output, b.output],
    ['产出名称', none(a.outputName), none(b.outputName)],
    ['存到知识库', none(a.outputPath), none(b.outputPath)],
  ];
  const out = rows.filter(([, x, y]) => x !== y).map(([label, before, after]) => ({ label, before, after }));

  const skA = stepSkillsOf(a);
  const skB = stepSkillsOf(b);
  if (skA.map(skillRefKey).join('|') !== skB.map(skillRefKey).join('|')) {
    out.push({
      label: '写法规范（Skill）',
      before: skA.map((s) => s.name).join(' + ') || '（无）',
      after: skB.map((s) => s.name).join(' + ') || '（无）',
    });
  }

  if (executorKey(a.executor) !== executorKey(b.executor)) {
    out.push({
      label: '执行设备',
      before: executorLabel(a.executor),
      after: executorLabel(b.executor),
    });
  }

  if (toolsKey(a) !== toolsKey(b)) {
    out.push({
      label: '产前外部工具',
      before: toolsDesc(a),
      after: toolsDesc(b),
    });
  }

  if (fanOutKey(a) !== fanOutKey(b)) {
    const da = fanOutDesc(a);
    const db = fanOutDesc(b);
    out.push({
      label: '子任务扇出（L1→L2）',
      before: da === db ? `${da}（旧配置）` : da,
      after: da === db ? `${db}（已调整）` : db,
    });
  }
  return out;
}

export function diffSteps(from: WorkflowStep[], to: WorkflowStep[]): SopDiff {
  const used = new Set<number>();
  const pair = to.map((s) => {
    let idx = from.findIndex((f, i) => !used.has(i) && f.id === s.id);
    if (idx >= 0) used.add(idx);
    return idx;
  });
  to.forEach((s, k) => {
    if (pair[k]! >= 0) return;
    const idx = from.findIndex((f, i) => !used.has(i) && f.title.trim() === s.title.trim());
    if (idx >= 0) { used.add(idx); pair[k] = idx; }
  });
  // 对应上的步骤里，相对先后变了的算“挪了位置”。
  const matched = pair.filter((i) => i >= 0);
  let maxSeen = -1;
  const movedSet = new Set<number>();
  for (const i of matched) { if (i < maxSeen) movedSet.add(i); else maxSeen = i; }

  const steps: StepDiff[] = to.map((s, k) => {
    const i = pair[k]!;
    if (i < 0) return { status: 'added', before: null, after: s, beforeNo: 0, afterNo: k + 1, moved: false, changes: [], rules: lines(s.detail).map((text) => ({ type: 'added' as const, text })) };
    const f = from[i]!;
    const changes = stepFieldChanges(f, s, { includeDetail: false });
    const rules = diffLines(f.detail, s.detail);
    const moved = movedSet.has(i);
    const changed = changes.length > 0 || moved || rules.some((r) => r.type !== 'same');
    return { status: changed ? 'changed' : 'same', before: f, after: s, beforeNo: i + 1, afterNo: k + 1, moved, changes, rules };
  });
  // 删去的步骤插回它原来大致所在的位置。
  from.forEach((f, i) => {
    if (used.has(i)) return;
    const entry: StepDiff = { status: 'removed', before: f, after: null, beforeNo: i + 1, afterNo: 0, moved: false, changes: [], rules: lines(f.detail).map((text) => ({ type: 'removed' as const, text })) };
    const at = steps.findIndex((d) => d.beforeNo > i + 1);
    if (at < 0) steps.push(entry); else steps.splice(at, 0, entry);
  });
  const count = (st: StepDiff['status']) => steps.filter((d) => d.status === st).length;
  return { steps, added: count('added'), removed: count('removed'), changed: count('changed'), same: count('same') };
}
