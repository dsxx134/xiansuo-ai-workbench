// 工作台四板块治理自检纯规则（零 I/O）：
// 覆盖 SOP / Skill / 知识库与记忆偏好 / 任务与后台执行，只读诊断并生成可由机主逐项确认处置的问题清单。
import {
  detectOverfragmentedSopChains,
  detectRigidSkillIssues,
  type OverfragmentedSopIssue,
  type RigidSkillIssue,
} from './goal-loop-contract';
import { detectFolderAnomalies, detectVersionChains, isTestSampleDoc, type FolderAnomalies, type GovDoc, type VersionChain } from './knowledge-governance';
import { detectAmbiguousTitleReason } from './kb-naming';
import { isSavedSkill } from './skills';
import { detectSpecificSopNameWarning, generalizeSopName, stepSkillsOf } from './sop-skill';
import { systemSopDefByKey } from './system-default-sops';
import {
  detectDuplicateTaskGroups,
  detectTaskTitleIssues,
  type DuplicateTaskGroup,
  type TaskTitleIssue,
} from './task-naming';
import {
  detectCoarseSchedules,
  detectScheduleOverlaps,
  detectScheduleRationalityIssues,
  type Horizon,
  type Priority,
  type ScheduleRationalityIssue,
  type TaskScheduleIssue,
  type TaskScheduleOverlap,
} from './task-schedule';
import { classifyTuningBoundary, tuneTarget } from './tuning';
import { isTaskLeaseStale, type TaskState, type WorkflowStep } from './workbench-engine';

export type AuditBoard = 'sop' | 'skill' | 'knowledge' | 'tasks';
export type AuditSeverity = 'high' | 'medium' | 'low';

export interface AuditPlaybookInput {
  id: string;
  title: string;
  status: string;
  steps: WorkflowStep[];
  isSystemDefault?: boolean | undefined;
}

export interface AuditSkillInput {
  id: string;
  name: string;
  description?: string | null | undefined;
  content?: string | null | undefined;
}

export interface AuditMemoryInput {
  id: string;
  rule: string;
  said?: string | null;
  target?: string | null;
  status: string;
  step_title?: string | null;
  playbook_title?: string | null;
}

export interface AuditTaskInput {
  id: string;
  title: string;
  state: TaskState;
  updatedAt?: string;
  createdAt?: string;
  horizon?: string;
}

export interface AuditTaskMetaInput {
  parentId?: string | null | undefined;
  startAt?: string | null | undefined;
  dueDate?: string | null | undefined;
  workflowStatus?: string | null | undefined;
}

export interface WorkbenchAuditInput {
  playbooks: readonly AuditPlaybookInput[];
  skills: readonly AuditSkillInput[];
  materials: readonly GovDoc[];
  extraFolders?: readonly string[];
  memories: readonly AuditMemoryInput[];
  tasks: readonly AuditTaskInput[];
  taskMeta: Record<string, AuditTaskMetaInput | undefined>;
  nowMs?: number;
}

export interface SopAuditSummary {
  singleStepSops: { id: string; title: string; stepTitle: string; reason: string }[];
  specificNamedSops: { id: string; title: string; suggested: string; reasons: string[] }[];
  duplicateSops: { normalized: string; items: { id: string; title: string }[] }[];
  misroutedTunings: { id: string; rule: string; playbookTitle: string; reason: string }[];
  overfragmentedSops?: OverfragmentedSopIssue[] | undefined;
}

export interface SkillAuditSummary {
  duplicateNames: { normalized: string; items: { id: string; name: string }[] }[];
  brokenRefs: { playbookId: string; playbookTitle: string; stepTitle: string; skillId: string; skillName: string }[];
  unusedSkills: { id: string; name: string }[];
  rigidPipelineSkills?: RigidSkillIssue[] | undefined;
}

export interface KnowledgeAuditSummary {
  versionChains: VersionChain[];
  folderAnomalies: FolderAnomalies;
  ambiguousTitles?: { id: string; title: string; category: string; reason: string }[] | undefined;
  testSampleCount: number;
  testSamples: { id: string; title: string; category: string }[];
}

export interface TasksAuditSummary {
  orphanTaskMetaIds: string[];
  danglingParentTaskIds: { id: string; title: string; missingParentId: string }[];
  staleWorkingTasks: { id: string; title: string; working: string; workingSince: string }[];
  staleDraftTasks: { id: string; title: string; updatedAt: string; ageDays: number }[];
  namingIssues?: TaskTitleIssue[];
  duplicateTasks?: DuplicateTaskGroup[];
  coarseSchedules?: TaskScheduleIssue[];
  scheduleOverlaps?: TaskScheduleOverlap[];
  scheduleRationality?: ScheduleRationalityIssue[];
}

export interface AuditScoreBreakdownItem {
  key:
    | 'misroutedTunings'
    | 'brokenRefs'
    | 'staleWorkingTasks'
    | 'staleDraftTasks'
    | 'duplicateTasks'
    | 'taskNamingIssues'
    | 'coarseSchedules'
    | 'scheduleOverlaps'
    | 'scheduleRationality'
    | 'versionChains'
    | 'parallelFolders'
    | 'singleStepSops'
    | 'specificNamedSops'
    | 'duplicateSops'
    | 'overfragmentedSops'
    | 'duplicateNames'
    | 'unusedSkills'
    | 'rigidPipelineSkills'
    | 'orphanTaskMetaIds'
    | 'danglingParentTaskIds'
    | 'rootStrays'
    | 'emptyFolders'
    | 'ambiguousTitles';
  board: AuditBoard;
  label: string;
  count: number;
  /** 本类问题在扣分公式中的单项扣分（未受全局 20 分保底截断） */
  penaltyPoints: number;
  /** 仅修完本类问题后，健康分预计净涨几分（精确考虑 20 分保底与共享封顶） */
  soloGain: number;
  actionHint: string;
}

export interface AuditRepairProjection {
  currentScore: number;
  /** 修完目标范围内全部问题后的预计健康分（全量修复时为 100） */
  projectedScore: number;
  /** 修完目标范围内全部问题预计提升的分值 */
  scoreGain: number;
  /** 目标范围内待修问题条数 */
  repairableCount: number;
  /** 当前总扣分（可能超过 80） */
  totalPenalty: number;
  /** 单独修完某个板块的全部问题预计能净涨几分 */
  boardGain: Record<AuditBoard, number>;
  /** 单独修完某个板块的全部问题预计到达的分数 */
  boardProjectedScore: Record<AuditBoard, number>;
  /** 各板块名下问题的理论扣分合计 */
  boardPenalty: Record<AuditBoard, number>;
  /** 按扣分从高到低排序的明细（仅保留 count > 0 的类目） */
  items: AuditScoreBreakdownItem[];
  sopKey: 'audit';
  sopTitle: string;
  stepsPreview: { index: number; title: string; detail: string }[];
}

export interface WorkbenchAuditReport {
  checkedAt: string;
  healthScore: number;
  totalIssues: number;
  counts: Record<AuditBoard, number>;
  repairProjection: AuditRepairProjection;
  sop: SopAuditSummary;
  skill: SkillAuditSummary;
  knowledge: KnowledgeAuditSummary;
  tasks: TasksAuditSummary;
}

export const AUDIT_BOARD_LABEL: Record<AuditBoard, string> = {
  sop: '业务 SOP',
  skill: 'Skill',
  knowledge: '知识库与偏好',
  tasks: '任务与执行',
};

export const STALE_DRAFT_TASK_DAYS = 14;

interface PenaltyCounts {
  misroutedTunings: number;
  brokenRefs: number;
  staleWorkingTasks: number;
  staleDraftTasks: number;
  duplicateTasks: number;
  taskNamingIssues: number;
  coarseSchedules: number;
  scheduleOverlaps: number;
  scheduleRationality: number;
  versionChains: number;
  parallelFolders: number;
  singleStepSops: number;
  specificNamedSops: number;
  duplicateSops: number;
  overfragmentedSops: number;
  duplicateNames: number;
  unusedSkills: number;
  rigidPipelineSkills: number;
  orphanTaskMetaIds: number;
  danglingParentTaskIds: number;
  rootStrays: number;
  emptyFolders: number;
  ambiguousTitles: number;
}

function penaltyCountsOf(report: Pick<WorkbenchAuditReport, 'sop' | 'skill' | 'knowledge' | 'tasks'>): PenaltyCounts {
  return {
    misroutedTunings: report.sop.misroutedTunings.length,
    brokenRefs: report.skill.brokenRefs.length,
    staleWorkingTasks: report.tasks.staleWorkingTasks.length,
    staleDraftTasks: report.tasks.staleDraftTasks.length,
    duplicateTasks: report.tasks.duplicateTasks?.length ?? 0,
    taskNamingIssues: report.tasks.namingIssues?.length ?? 0,
    coarseSchedules: report.tasks.coarseSchedules?.length ?? 0,
    scheduleOverlaps: report.tasks.scheduleOverlaps?.length ?? 0,
    scheduleRationality: (report.tasks.scheduleRationality ?? []).filter((x) => x.severity === 'warn').length,
    versionChains: report.knowledge.versionChains.length,
    parallelFolders: report.knowledge.folderAnomalies.parallelFolders.length,
    singleStepSops: report.sop.singleStepSops.length,
    specificNamedSops: report.sop.specificNamedSops.length,
    duplicateSops: report.sop.duplicateSops.length,
    overfragmentedSops: report.sop.overfragmentedSops?.length ?? 0,
    duplicateNames: report.skill.duplicateNames.length,
    unusedSkills: report.skill.unusedSkills.length,
    rigidPipelineSkills: report.skill.rigidPipelineSkills?.length ?? 0,
    orphanTaskMetaIds: report.tasks.orphanTaskMetaIds.length,
    danglingParentTaskIds: report.tasks.danglingParentTaskIds.length,
    rootStrays: report.knowledge.folderAnomalies.rootStrays.length,
    emptyFolders: report.knowledge.folderAnomalies.emptyFolders?.length ?? 0,
    ambiguousTitles: report.knowledge.ambiguousTitles?.length ?? 0,
  };
}

export function computeAuditPenalty(c: PenaltyCounts): number {
  return (
    c.misroutedTunings * 6 +
    c.brokenRefs * 8 +
    c.staleWorkingTasks * 8 +
    c.staleDraftTasks * 3 +
    Math.min(12, c.duplicateTasks * 3) +
    Math.min(8, c.taskNamingIssues) +
    Math.min(8, c.coarseSchedules) +
    Math.min(6, c.scheduleOverlaps * 2) +
    Math.min(8, c.scheduleRationality * 2) +
    c.versionChains * 4 +
    c.parallelFolders * 4 +
    c.singleStepSops * 3 +
    c.specificNamedSops * 3 +
    c.duplicateSops * 4 +
    Math.min(12, c.overfragmentedSops * 3) +
    c.duplicateNames * 4 +
    Math.min(8, c.unusedSkills * 2) +
    Math.min(12, c.rigidPipelineSkills * 3) +
    Math.min(8, c.emptyFolders * 2) +
    Math.min(8, c.ambiguousTitles) +
    Math.min(12, c.orphanTaskMetaIds * 2 + c.danglingParentTaskIds * 3 + c.rootStrays)
  );
}

export function scoreFromPenalty(penalty: number): number {
  return Math.max(20, Math.min(100, 100 - penalty));
}

const BREAKDOWN_META: readonly {
  key: keyof PenaltyCounts;
  board: AuditBoard;
  label: string;
  actionHint: string;
}[] = [
  { key: 'brokenRefs', board: 'skill', label: 'Skill 断链引用', actionHint: '在对应 SOP 步骤重新选择有效 Skill 或清除失效引用' },
  { key: 'staleWorkingTasks', board: 'tasks', label: '执行锁超时任务', actionHint: '释放超时执行锁以便继续，或确认归档' },
  { key: 'misroutedTunings', board: 'sop', label: '误分到 SOP 的偏好', actionHint: '一键改归「记忆与偏好」' },
  { key: 'versionChains', board: 'knowledge', label: '知识库新旧版本链', actionHint: '核对最新真源后将演进旧稿移入回收站' },
  { key: 'parallelFolders', board: 'knowledge', label: '平行重复目录', actionHint: '确认主目录并合并重复分层，或标明合理分工' },
  { key: 'duplicateSops', board: 'sop', label: '重名 SOP', actionHint: '合并为同一套 SOP 的不同版本并下线冗余项' },
  { key: 'duplicateNames', board: 'skill', label: '重名 Skill', actionHint: '合并同类规范并保留唯一名称' },
  { key: 'singleStepSops', board: 'sop', label: '单步可转 Skill', actionHint: '一键转为通用 Skill 供其他 SOP 复用' },
  { key: 'specificNamedSops', board: 'sop', label: '具体日期/人名 SOP', actionHint: '改为泛化通用 SOP 名称，去掉具体日期与人名' },
  { key: 'overfragmentedSops', board: 'sop', label: '过细伪步骤 SOP', actionHint: '去 SOP 编辑合并连续 AI 微操步，改为带目标与验收标准的单步自主循环' },
  { key: 'staleDraftTasks', board: 'tasks', label: '长期滞留草稿', actionHint: '确认继续推进或安全归档为已取消' },
  { key: 'duplicateTasks', board: 'tasks', label: '同主题重复旧任务', actionHint: '保留最新/已推进任务，一键清理重复旧卡' },
  { key: 'taskNamingIssues', board: 'tasks', label: '任务标题不规范', actionHint: '一键按 MM-DD｜主题 规范批量改名（消除今天/本周与截断）' },
  { key: 'coarseSchedules', board: 'tasks', label: '排期太泛或缺小时', actionHint: '单张原子任务超过 3 小时或缺少小时起止，请拆细到具体 1–2 小时时段（L1 母任务除外）' },
  { key: 'scheduleOverlaps', board: 'tasks', label: '同日小时时段撞车', actionHint: '调整两张重叠任务的执行小时段，错峰安排上午/下午/晚间' },
  { key: 'scheduleRationality', board: 'tasks', label: '排期合理性预警', actionHint: '控制单日专注工时 <= 7h、硬锚点前留 1h 缓冲、修正前后置倒挂并分摊逾期扎堆任务' },
  { key: 'unusedSkills', board: 'skill', label: '未挂载 Skill', actionHint: '挂进对应 SOP 步骤，或停用不再使用的 Skill' },
  { key: 'rigidPipelineSkills', board: 'skill', label: '硬编排 Skill', actionHint: '去 Skill 板块补充目标与参考路径声明' },
  { key: 'danglingParentTaskIds', board: 'tasks', label: '断链父子任务', actionHint: '一键清理失效父任务引用' },
  { key: 'orphanTaskMetaIds', board: 'tasks', label: '残留任务排期元数据', actionHint: '一键清理已删任务的残留配置' },
  { key: 'rootStrays', board: 'knowledge', label: '根目录未归类文档', actionHint: '归进已有业务目录或确认删除草稿' },
  { key: 'emptyFolders', board: 'knowledge', label: '冗余空文件夹', actionHint: '一键清理零文件的闲置自定义目录' },
  { key: 'ambiguousTitles', board: 'knowledge', label: '缺日期/场次模糊命名', actionHint: '用知识库「AI 智能命名」补齐日期与场景' },
];

function zeroBoard(counts: PenaltyCounts, board: AuditBoard): PenaltyCounts {
  const next = { ...counts };
  for (const m of BREAKDOWN_META) {
    if (m.board === board) next[m.key] = 0;
  }
  return next;
}

export function projectAuditRepair(
  report: Pick<WorkbenchAuditReport, 'sop' | 'skill' | 'knowledge' | 'tasks' | 'counts'>,
  opts?: {
    board?: AuditBoard | null | undefined;
    sopTitle?: string | undefined;
    sopSteps?: readonly { title: string; detail: string }[] | undefined;
  },
): AuditRepairProjection {
  const counts = penaltyCountsOf(report);
  const totalPenalty = computeAuditPenalty(counts);
  const currentScore = scoreFromPenalty(totalPenalty);
  const targetBoard = opts?.board ?? null;

  const afterCounts = targetBoard
    ? zeroBoard(counts, targetBoard)
    : Object.fromEntries((Object.keys(counts) as (keyof PenaltyCounts)[]).map((k) => [k, 0])) as unknown as PenaltyCounts;
  const projectedScore = scoreFromPenalty(computeAuditPenalty(afterCounts));
  const scoreGain = Math.max(0, projectedScore - currentScore);

  const boardGain: Record<AuditBoard, number> = { sop: 0, skill: 0, knowledge: 0, tasks: 0 };
  const boardProjectedScore: Record<AuditBoard, number> = {
    sop: currentScore,
    skill: currentScore,
    knowledge: currentScore,
    tasks: currentScore,
  };
  const boardPenalty: Record<AuditBoard, number> = { sop: 0, skill: 0, knowledge: 0, tasks: 0 };

  for (const b of ['sop', 'skill', 'knowledge', 'tasks'] as const) {
    const withoutBoardPenalty = computeAuditPenalty(zeroBoard(counts, b));
    const afterBoardScore = scoreFromPenalty(withoutBoardPenalty);
    boardProjectedScore[b] = afterBoardScore;
    boardGain[b] = Math.max(0, afterBoardScore - currentScore);
    boardPenalty[b] = Math.max(0, totalPenalty - withoutBoardPenalty);
  }

  const items: AuditScoreBreakdownItem[] = [];
  for (const meta of BREAKDOWN_META) {
    const cnt = counts[meta.key];
    if (cnt <= 0) continue;
    if (targetBoard && meta.board !== targetBoard) continue;
    const withoutItem = { ...counts, [meta.key]: 0 };
    const withoutPenalty = computeAuditPenalty(withoutItem);
    const penaltyPoints = Math.max(0, totalPenalty - withoutPenalty);
    const soloGain = Math.max(0, scoreFromPenalty(withoutPenalty) - currentScore);
    items.push({
      key: meta.key,
      board: meta.board,
      label: meta.label,
      count: cnt,
      penaltyPoints,
      soloGain,
      actionHint: meta.actionHint,
    });
  }
  items.sort((a, b) => b.penaltyPoints - a.penaltyPoints || b.count - a.count);

  const auditDef = systemSopDefByKey('audit');
  const sopTitle = opts?.sopTitle?.trim() || auditDef.title;
  const rawSteps = opts?.sopSteps?.length ? opts.sopSteps : auditDef.defaultSteps;
  const stepsPreview = rawSteps.map((s, idx) => ({
    index: idx + 1,
    title: s.title,
    detail: s.detail,
  }));

  const repairableCount = targetBoard
    ? report.counts[targetBoard]
    : report.counts.sop + report.counts.skill + report.counts.knowledge + report.counts.tasks;

  return {
    currentScore,
    projectedScore,
    scoreGain,
    repairableCount,
    totalPenalty,
    boardGain,
    boardProjectedScore,
    boardPenalty,
    items,
    sopKey: 'audit',
    sopTitle,
    stepsPreview,
  };
}

export function buildAuditRepairTaskInput(
  report: WorkbenchAuditReport,
  opts?: {
    board?: AuditBoard | null | undefined;
    sopTitle?: string | undefined;
    sopSteps?: readonly { title: string; detail: string }[] | undefined;
  },
): {
  title: string;
  input: string;
  project: string;
  priority: Priority;
  horizon: Horizon;
  projection: AuditRepairProjection;
} {
  const targetBoard = opts?.board ?? null;
  const projection = projectAuditRepair(report, opts);
  const scopeLabel = targetBoard ? AUDIT_BOARD_LABEL[targetBoard] : '全工作台四板块';
  const title = targetBoard
    ? `工作台健康修复·${AUDIT_BOARD_LABEL[targetBoard]}（${projection.currentScore}→${projection.projectedScore}分）`
    : `工作台健康修复（预计 ${projection.currentScore}→${projection.projectedScore} 分）`;

  const lines: string[] = [
    `请严格按照工作台默认 SOP《${projection.sopTitle}》处理本次「${scopeLabel}」低分自检问题，形成从诊断到复测提分的完整闭环。`,
    '',
    `【健康度现状与提分目标】`,
    `- 当前健康度：${projection.currentScore} / 100 分（总扣分 ${projection.totalPenalty} 分）`,
    `- 本次目标范围：${scopeLabel}（共 ${projection.repairableCount} 项待处理）`,
    `- 全部修复后预计：${projection.projectedScore} / 100 分（预计提升 +${projection.scoreGain} 分）`,
    '',
    `【按扣分排序的待修类目】`,
    ...projection.items.map(
      (it, idx) =>
        `${idx + 1}. [${AUDIT_BOARD_LABEL[it.board]}] ${it.label}：${it.count} 项（扣 -${it.penaltyPoints} 分，单修预计 +${it.soloGain} 分）— 建议方向：${it.actionHint}`,
    ),
  ];

  const include = (b: AuditBoard) => !targetBoard || targetBoard === b;

  if (include('sop') && report.counts.sop > 0) {
    lines.push('', '【一、业务 SOP 待修复明细】');
    for (const m of report.sop.misroutedTunings.slice(0, 15)) {
      lines.push(`- 误分到 SOP 的偏好 [id:${m.id}]：「${m.rule}」（原挂 ${m.playbookTitle || '未指定'}，理由：${m.reason}）`);
    }
    for (const s of report.sop.singleStepSops.slice(0, 15)) {
      lines.push(`- 单步可转 Skill 的 SOP [id:${s.id}]：「${s.title}」（仅含步骤「${s.stepTitle}」）`);
    }
    for (const s of report.sop.specificNamedSops.slice(0, 15)) {
      lines.push(`- 具体日期/人名 SOP [id:${s.id}]：「${s.title}」→ 建议泛化名：「${s.suggested}」`);
    }
    for (const g of report.sop.duplicateSops.slice(0, 10)) {
      lines.push(`- 疑似重名 SOP：${g.items.map((x) => `「${x.title}」`).join(' / ')}`);
    }
    for (const o of (report.sop.overfragmentedSops ?? []).slice(0, 15)) {
      lines.push(`- 过细伪步骤 SOP [id:${o.id}]：「${o.title}」（${o.reason}；建议：${o.suggestedAction}）`);
    }
  }

  if (include('skill') && report.counts.skill > 0) {
    lines.push('', '【二、Skill 待修复明细】');
    for (const b of report.skill.brokenRefs.slice(0, 15)) {
      lines.push(`- 失效引用：SOP「${b.playbookTitle}」步骤「${b.stepTitle}」引用了不存在的 Skill「${b.skillName}」`);
    }
    for (const g of report.skill.duplicateNames.slice(0, 10)) {
      lines.push(`- 疑似重名 Skill：${g.items.map((x) => `「${x.name}」`).join(' / ')}`);
    }
    for (const u of report.skill.unusedSkills.slice(0, 20)) {
      lines.push(`- 未被任何 SOP 或活跃任务挂载的 Skill [id:${u.id}]：「${u.name}」`);
    }
    for (const r of (report.skill.rigidPipelineSkills ?? []).slice(0, 15)) {
      lines.push(`- 硬编排 Skill [id:${r.id}]：「${r.name}」（${r.reasons.join('；')}；建议：去 Skill 板块补充目标与参考路径声明）`);
    }
  }

  if (include('knowledge') && report.counts.knowledge > 0) {
    lines.push('', '【三、知识库与偏好待修复明细】');
    for (const c of report.knowledge.versionChains.slice(0, 10)) {
      lines.push(
        `- 新旧演进版本链：保留真源《${c.canonical.title}》（${c.canonical.category || '未分类'}）；疑似旧稿 ${c.superseded.length} 份：${c.superseded.slice(0, 4).map((o) => `《${o.title}》(${o.category || '未分类'})`).join('、')}`,
      );
    }
    for (const p of report.knowledge.folderAnomalies.parallelFolders.slice(0, 15)) {
      lines.push(`- 疑似平行重复目录：「${p.duplicate}」（${p.duplicateFileCount} 份）与「${p.primary}」— ${p.reason}`);
    }
    for (const r of report.knowledge.folderAnomalies.rootStrays.slice(0, 15)) {
      lines.push(`- 根目录未归类文档 [id:${r.id}]：《${r.title}》`);
    }
    for (const f of (report.knowledge.folderAnomalies.emptyFolders ?? []).slice(0, 15)) {
      lines.push(`- 零文件冗余空目录：「${f}」（可一键清理）`);
    }
    for (const a of (report.knowledge.ambiguousTitles ?? []).slice(0, 15)) {
      lines.push(`- 缺日期/场次的模糊标题 [id:${a.id}]：《${a.title}》（${a.category || '未分类'}）— ${a.reason}`);
    }
  }

  if (include('tasks') && report.counts.tasks > 0) {
    lines.push('', '【四、任务与执行待修复明细】');
    for (const t of report.tasks.staleWorkingTasks.slice(0, 15)) {
      lines.push(`- 执行锁超时任务 [id:${t.id}]：「${t.title}」（步骤 ${t.working}，锁定自 ${t.workingSince}）`);
    }
    for (const t of report.tasks.staleDraftTasks.slice(0, 15)) {
      lines.push(`- 长期滞留草稿 [id:${t.id}]：「${t.title}」（已停滞 ${t.ageDays} 天）`);
    }
    if (report.tasks.danglingParentTaskIds.length > 0) {
      lines.push(`- 断链父子任务 ${report.tasks.danglingParentTaskIds.length} 条：${report.tasks.danglingParentTaskIds.slice(0, 10).map((d) => `「${d.title}」`).join('、')}`);
    }
    if (report.tasks.orphanTaskMetaIds.length > 0) {
      lines.push(`- 已删任务的残留排期元数据：共 ${report.tasks.orphanTaskMetaIds.length} 条（可一键清理）`);
    }
    for (const g of (report.tasks.duplicateTasks ?? []).slice(0, 10)) {
      lines.push(
        `- 重复任务组 [${g.dateLabel}]：保留最新「${g.keep.title}」（${g.keep.reason}）；建议清理旧卡 ${g.duplicates.length} 条：${g.duplicates.map((d) => `「${d.title}」`).join('、')}`,
      );
    }
    for (const n of (report.tasks.namingIssues ?? []).slice(0, 15)) {
      lines.push(`- 任务标题不规范 [id:${n.id}]：「${n.title}」→ 建议改为「${n.suggestedTitle}」（${n.reasonText}）`);
    }
    for (const c of (report.tasks.coarseSchedules ?? []).slice(0, 15)) {
      lines.push(`- 排期太泛或缺小时 [id:${c.id}]：「${c.title}」（当前 ${c.startAt ?? '未设'} → ${c.dueDate ?? '未设'} · ${c.reasonText}）`);
    }
    for (const ov of (report.tasks.scheduleOverlaps ?? []).slice(0, 10)) {
      lines.push(`- 小时时段撞车 [${ov.dateKey} ${ov.overlapWindow}]：「${ov.a.title}」与「${ov.b.title}」时间重叠`);
    }
    for (const sr of (report.tasks.scheduleRationality ?? []).slice(0, 12)) {
      const tag = sr.severity === 'warn' ? '预警' : '建议';
      lines.push(`- 排期合理性[${tag}·${sr.dateKey}]：${sr.detail} → ${sr.suggestion}`);
    }
  }

  lines.push(
    '',
    '【执行底线】',
    '1. 先甄别是否有合理共存的目录或刻意保留的资产，绝不盲目建议删除。',
    '2. 每条修复意见必须具体到「动哪个对象 + 怎么改 + 修完预计加几分」，最后汇总一份按顺序可勾选执行的统一清单。',
    '3. 所有删除、归档、改名、转 Skill 动作都必须由机主在工作台亲自确认触发，不代确认、不静默改库；全部处理完后回「设置 → 工作台健康自检」或任务顶部闭环条复测最新分数。',
  );

  return {
    title: title.slice(0, 40),
    input: lines.join('\n').slice(0, 18000),
    project: '工作台治理',
    priority: projection.currentScore < 65 ? 'high' : 'medium',
    horizon: 'short',
    projection,
  };
}

function normSkillName(name: string): string {
  return name.replace(/[\s\-_·—–()（）【】[\]]+/g, '').toLowerCase();
}

export function buildWorkbenchAudit(input: WorkbenchAuditInput): WorkbenchAuditReport {
  const nowMs = input.nowMs ?? Date.now();
  const checkedAt = new Date(nowMs).toISOString();

  // 1. SOP 板块体检
  const singleStepSops: SopAuditSummary['singleStepSops'] = [];
  const specificNamedSops: SopAuditSummary['specificNamedSops'] = [];
  const sopGroups = new Map<string, { id: string; title: string }[]>();
  const skillIdSet = new Set(input.skills.map((s) => s.id));
  const referencedSkillIds = new Set<string>();
  const brokenRefs: SkillAuditSummary['brokenRefs'] = [];

  for (const pb of input.playbooks) {
    if (pb.isSystemDefault) continue;
    const normPb = normSkillName(pb.title);
    if (normPb) {
      const list = sopGroups.get(normPb) ?? [];
      list.push({ id: pb.id, title: pb.title });
      sopGroups.set(normPb, list);
    }
    const hasFanOut = pb.steps.some((st) => Boolean(st.fanOut?.enabled));
    if (pb.steps.length === 1 && !hasFanOut) {
      singleStepSops.push({
        id: pb.id,
        title: pb.title,
        stepTitle: pb.steps[0]?.title ?? '',
        reason: '仅含单个执行步骤且无下游扇出，更适合转为可复用 Skill 挂进其他 SOP',
      });
    }
    const nameWarn = detectSpecificSopNameWarning(pb.title);
    if (nameWarn) {
      const gen = generalizeSopName(pb.title);
      specificNamedSops.push({
        id: pb.id,
        title: pb.title,
        suggested: gen.changed ? gen.suggested : pb.title,
        reasons: [nameWarn],
      });
    }
    for (const st of pb.steps) {
      for (const ref of stepSkillsOf(st)) {
        if (isSavedSkill(ref)) {
          if (skillIdSet.has(ref.id)) referencedSkillIds.add(ref.id);
          else {
            brokenRefs.push({
              playbookId: pb.id,
              playbookTitle: pb.title,
              stepTitle: st.title,
              skillId: ref.id,
              skillName: ref.name,
            });
          }
        }
      }
    }
  }
  const duplicateSops = [...sopGroups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([normalized, items]) => ({ normalized, items }));
  const overfragmentedSops = detectOverfragmentedSopChains(input.playbooks);

  for (const t of input.tasks) {
    for (const st of t.state.steps) {
      for (const ref of stepSkillsOf(st)) {
        if (isSavedSkill(ref) && skillIdSet.has(ref.id)) {
          referencedSkillIds.add(ref.id);
        }
      }
    }
  }

  const misroutedTunings: SopAuditSummary['misroutedTunings'] = [];
  for (const m of input.memories) {
    if (m.status !== 'pending' && m.status !== 'confirmed') continue;
    if (tuneTarget(m.target) !== 'sop') continue;
    const check = classifyTuningBoundary({
      rule: m.rule,
      said: m.said ?? '',
      proposedTarget: 'sop',
      stepTitle: m.step_title ?? '',
    });
    if (check.target !== 'sop') {
      misroutedTunings.push({
        id: m.id,
        rule: m.rule,
        playbookTitle: m.playbook_title ?? '',
        reason: check.reason ?? '单句习惯/工具规则更适合归入记忆偏好',
      });
    }
  }

  // 2. Skill 板块体检
  const skillGroups = new Map<string, { id: string; name: string }[]>();
  for (const s of input.skills) {
    const key = normSkillName(s.name);
    if (!key) continue;
    const list = skillGroups.get(key) ?? [];
    list.push({ id: s.id, name: s.name });
    skillGroups.set(key, list);
  }
  const duplicateNames = [...skillGroups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([normalized, items]) => ({ normalized, items }));
  const unusedSkills = input.skills
    .filter((s) => !referencedSkillIds.has(s.id))
    .map((s) => ({ id: s.id, name: s.name }));
  const rigidPipelineSkills = detectRigidSkillIssues(input.skills);

  // 3. 知识库与偏好板块体检
  const versionChains = detectVersionChains(input.materials);
  const folderAnomalies = detectFolderAnomalies(input.materials, input.extraFolders ?? []);
  const ambiguousTitles: { id: string; title: string; category: string; reason: string }[] = [];
  for (const d of input.materials) {
    if (isTestSampleDoc(d)) continue;
    const reason = detectAmbiguousTitleReason({
      title: d.title,
      source: d.source,
      taskId: d.taskId ?? null,
      category: d.category,
    });
    if (reason) {
      ambiguousTitles.push({ id: d.id, title: d.title, category: d.category, reason });
    }
  }
  const testSamples = input.materials
    .filter((d) => isTestSampleDoc(d))
    .map((d) => ({ id: d.id, title: d.title, category: d.category }));

  // 4. 任务与执行健康体检
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const orphanTaskMetaIds: string[] = [];
  const danglingParentTaskIds: TasksAuditSummary['danglingParentTaskIds'] = [];
  for (const [tid, meta] of Object.entries(input.taskMeta)) {
    if (!meta) continue;
    const liveTask = taskById.get(tid);
    if (!liveTask) {
      orphanTaskMetaIds.push(tid);
      continue;
    }
    if (meta.parentId && !taskById.has(meta.parentId)) {
      danglingParentTaskIds.push({
        id: tid,
        title: liveTask.title,
        missingParentId: meta.parentId,
      });
    }
  }

  const staleWorkingTasks = input.tasks
    .filter((t) => !t.state.sample && t.state.working && isTaskLeaseStale(t.state, nowMs))
    .map((t) => ({
      id: t.id,
      title: t.title,
      working: t.state.working ?? '',
      workingSince: t.state.workingSince ?? '',
    }));

  const staleDraftTasks: TasksAuditSummary['staleDraftTasks'] = [];
  for (const t of input.tasks) {
    if (t.state.sample || t.state.working) continue;
    const ws = input.taskMeta[t.id]?.workflowStatus;
    if (ws === 'done' || ws === 'canceled') continue;
    const isStuckDraft = t.state.status === 'confirming' || (t.state.status as string) === 'draft' || (t.state.paused && t.state.status !== 'done');
    if (!isStuckDraft || !t.updatedAt) continue;
    const updatedMs = Date.parse(t.updatedAt);
    if (!Number.isFinite(updatedMs)) continue;
    const ageDays = Math.floor((nowMs - updatedMs) / 86_400_000);
    if (ageDays >= STALE_DRAFT_TASK_DAYS) {
      staleDraftTasks.push({
        id: t.id,
        title: t.title,
        updatedAt: t.updatedAt,
        ageDays,
      });
    }
  }

  const nowDate = new Date(nowMs);
  const auditTaskCandidates = input.tasks.map((t) => {
    const meta = input.taskMeta[t.id];
    return {
      id: t.id,
      title: t.title,
      status: t.state.status,
      workflowStatus: meta?.workflowStatus ?? null,
      parentId: meta?.parentId ?? null,
      startAt: meta?.startAt ?? null,
      dueDate: meta?.dueDate ?? null,
      horizon: t.horizon ?? null,
      updatedAt: t.updatedAt ?? null,
      createdAt: t.createdAt ?? null,
      outputsCount: t.state.outputs.length,
      isSample: t.state.sample,
    };
  });
  const duplicateTasks = detectDuplicateTaskGroups(auditTaskCandidates, nowDate).slice(0, 20);
  const duplicateDropIds = new Set(duplicateTasks.flatMap((g) => g.duplicates.map((d) => d.id)));
  const namingIssues = auditTaskCandidates
    .filter((t) => !duplicateDropIds.has(t.id))
    .map((t) => detectTaskTitleIssues(t, nowDate))
    .filter((x): x is TaskTitleIssue => Boolean(x))
    .slice(0, 50);
  const activeScheduleCandidates = auditTaskCandidates.filter((t) => !duplicateDropIds.has(t.id));
  const coarseSchedules = detectCoarseSchedules(activeScheduleCandidates).slice(0, 40);
  const scheduleOverlaps = detectScheduleOverlaps(activeScheduleCandidates).slice(0, 20);
  const scheduleRationality = detectScheduleRationalityIssues(activeScheduleCandidates, nowMs).slice(0, 20);
  const scheduleRationalityWarnCount = scheduleRationality.filter((x) => x.severity === 'warn').length;

  const cappedAmbiguousTitles = ambiguousTitles.slice(0, 30);
  const counts: Record<AuditBoard, number> = {
    sop:
      singleStepSops.length +
      specificNamedSops.length +
      duplicateSops.length +
      misroutedTunings.length +
      overfragmentedSops.length,
    skill: duplicateNames.length + brokenRefs.length + unusedSkills.length + rigidPipelineSkills.length,
    knowledge:
      versionChains.length +
      folderAnomalies.parallelFolders.length +
      folderAnomalies.rootStrays.length +
      (folderAnomalies.emptyFolders?.length ?? 0) +
      cappedAmbiguousTitles.length,
    tasks:
      orphanTaskMetaIds.length +
      danglingParentTaskIds.length +
      staleWorkingTasks.length +
      staleDraftTasks.length +
      duplicateTasks.length +
      namingIssues.length +
      coarseSchedules.length +
      scheduleOverlaps.length +
      scheduleRationalityWarnCount,
  };
  const totalIssues = counts.sop + counts.skill + counts.knowledge + counts.tasks;

  const sop: SopAuditSummary = { singleStepSops, specificNamedSops, duplicateSops, misroutedTunings, overfragmentedSops };
  const skill: SkillAuditSummary = { duplicateNames, brokenRefs, unusedSkills, rigidPipelineSkills };
  const knowledge: KnowledgeAuditSummary = {
    versionChains,
    folderAnomalies,
    ambiguousTitles: cappedAmbiguousTitles,
    testSampleCount: testSamples.length,
    testSamples: testSamples.slice(0, 20),
  };
  const tasks: TasksAuditSummary = {
    orphanTaskMetaIds,
    danglingParentTaskIds,
    staleWorkingTasks,
    staleDraftTasks,
    namingIssues,
    duplicateTasks,
    coarseSchedules,
    scheduleOverlaps,
    scheduleRationality,
  };

  const repairProjection = projectAuditRepair({ counts, sop, skill, knowledge, tasks });
  const healthScore = repairProjection.currentScore;

  return {
    checkedAt,
    healthScore,
    totalIssues,
    counts,
    repairProjection,
    sop,
    skill,
    knowledge,
    tasks,
  };
}
