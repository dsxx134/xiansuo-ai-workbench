// 统一任务执行生命周期与上下文装配深模块（TaskExecution）：
// - 收口 Understand / Step / Revise 三类 AI 上下文装配（Web SSE、MCP、Bridge 共用同一套规则与偏好/SOP/资料加载）；
// - 收口 tickTaskToRest 状态机推平与过期租约回收（轻扫列表 + 全量解锁，绝不丢失配图）；
// - 强制执行先认领后执行（claim-first）、失败即停不自动重试、以及 publish/contact/spend 人工审批红线（agent/ai 永不代确认）。
import type { Caller, Db } from './caller.server';
import { BUILTIN_PLAYBOOKS, builtinId } from './builtin-playbooks';
import {
  allocateContextBudget,
  rankMaterialsForQuery,
  type ContextBudgetStats,
} from './context-budget';
import {
  formatEngineModelLabel,
  isDeviceExecutor,
  isPrimaryDeviceEngine,
} from './device-bridge';
import { serverCapabilities } from './edition';
import { readKb } from './kb-settings.server';
import { PRESET_CATEGORIES } from './knowledge';
import { rulingsFor } from './knowledge-conflict';
import { isTestSampleDoc } from './knowledge-governance';
import { log } from './log.server';
import { activeMemoriesForRun } from './memory-preferences';
import { loadBusinessPlaybooksWithSteps } from './methodology-store.server';
import { recordMetricEvent } from './observability.server';
import { maskClientMaterialsForLlm, type PiiReplacement } from './pii-mask';
import { isDraining, trackInFlight } from './runtime-drain.server';
import { kbShape } from './settings-shape';
import { isSavedSkill, truncateSkill, type ExternalCall, type SkillRef } from './skills';
import { type SopCandidate } from './sop-match';
import { stepSkillsOf } from './sop-skill';
import {
  StepOutputValidationError,
  auditStepOutputQuality,
  validateAndBuildStepOutput,
  type StepOutputCandidateItem,
  type StepOutputQualityAudit,
} from './step-output-validator';
import { recordServerTrajectoryEvent } from './telemetry.server';
import {
  applyTaskState,
  commitTransition,
  getTask,
  listTasksLightweight,
  updateTaskSummaryColumns,
  type CommitTransitionResult,
  type TaskDetail,
  type TaskRow,
} from './task-repo.server';
import { loadActivePreferences, recordPreferencesUsed } from './tuning-store.server';
import {
  RISKY_KINDS,
  applyAction,
  isTaskLeaseStale,
  needsUnderstanding,
  pendingWork,
  previouslyAskedQuestions,
  scopeSupplements,
  upgradeState,
  userActionSchema,
  type Settled,
  type TaskAction,
  type TaskState,
  type UnderstoodPayload,
  type WorkflowStep,
} from './workbench-engine';

const inFlightProgressions = new Set<string>();

export const KIND_LABEL: Record<string, string> = {
  business: '老板自己的业务资料',
  client: '客户资料',
  knowledge: '知识库文件',
};

export const PROACTIVE_KB_RETRIEVAL_RULE =
  '凡涉及缺资料或业务口径的问题，执行前必须先主动调用 search_knowledge / read_knowledge_file 或本机只读工具自行采集核实；只有在全库与本机确实查不到时，才写入 questions 提问。';

async function notifyOwnerOnTaskState(
  db: Db,
  userId: string,
  row: Pick<TaskRow, 'id' | 'title'>,
  state: TaskState,
  step: Pick<WorkflowStep, 'id' | 'title'> | null,
  summary?: string,
): Promise<void> {
  try {
    const pendingDecision = state.decisions.find((d) => !d.resolved);
    if (state.status === 'waiting' || pendingDecision) {
      const kind = pendingDecision?.kind === 'input' ? 'needs_input' : 'needs_review';
      const { enqueueOwnerNotification } = await import('./bridge.server');
      await enqueueOwnerNotification(db, userId, {
        kind,
        taskId: row.id,
        taskTitle: row.title,
        stepId: step?.id ?? '',
        stepTitle: step?.title ?? '',
        summary: summary || pendingDecision?.title || '',
      });
    } else if (state.status === 'done') {
      const { enqueueOwnerNotification } = await import('./bridge.server');
      await enqueueOwnerNotification(db, userId, {
        kind: 'task_done',
        taskId: row.id,
        taskTitle: row.title,
        stepId: step?.id ?? '',
        stepTitle: step?.title ?? '',
        summary: summary || '',
      });
    }
  } catch {
    /* 通知入队失败绝不阻断任务推进 */
  }
}

async function notifyOwnerOnStepFailed(
  db: Db,
  userId: string,
  row: Pick<TaskRow, 'id' | 'title'>,
  stepId: string,
  stepTitle: string,
  error: string,
): Promise<void> {
  try {
    const { enqueueOwnerNotification } = await import('./bridge.server');
    await enqueueOwnerNotification(db, userId, {
      kind: 'step_failed',
      taskId: row.id,
      taskTitle: row.title,
      stepId,
      stepTitle,
      error,
    });
  } catch {
    /* 通知入队失败绝不阻断失败暂停 */
  }
}

export const humanEdits = (o: TaskState['outputs'][number]) => {
  if (o.held) {
    return { 说明: '这份是先占位做出来的，老板还没看过；【待补充】的地方依然没有答案，不要当成已确认的事实' };
  }
  const edits = o.items
    .filter((it) => it.original !== undefined)
    .map((it) => ({
      名称: it.title,
      AI原稿: (it.original ?? '').slice(0, 3000),
      老板改定: it.body.slice(0, 3000),
    }));
  return edits.length
    ? { 老板改动过的地方: edits, 其余各条: '老板看过，没有改动' }
    : { 老板改动过的地方: [], 说明: '老板看过并确认了这份成果，一条都没有改；上面的正文就是最终版本' };
};

export function selectMaterialsForStep<T extends { id: string; title: string; kind: string; content: string }>(
  all: T[],
  step: Pick<WorkflowStep, 'id' | 'needs'>,
  stepMaterials: Record<string, string[]>,
) {
  const picked = stepMaterials[step.id] ?? [];
  const wanted = step.needs.length
    ? all.filter((m) => m.kind === 'knowledge' || picked.includes(m.id) || (step.needs as string[]).includes(m.kind))
    : all;
  let budget = 40000;
  const cited = wanted
    .map((m) => {
      const content = m.content.slice(0, Math.min(10000, Math.max(0, budget)));
      budget -= content.length;
      return { id: m.id, title: m.title, kind: m.kind, content };
    })
    .filter((m) => m.content);
  return { wanted, cited };
}

export function shouldMaskClientPiiOutbound(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env['MASK_CLIENT_PII_OUTBOUND'] === '1';
}

export function normalizeEngineTag(engineLabel?: string | null): string {
  const raw = (engineLabel ?? '').trim();
  if (!raw) return 'unknown';
  if (/antigravity/i.test(raw)) return 'antigravity';
  if (/手动|fallback/i.test(raw)) return 'builtin_fallback';
  if (/deepseek|内置|builtin/i.test(raw)) return 'builtin';
  if (/示例|sample/i.test(raw)) return 'sample';
  const cleaned = raw.replace(/[^a-zA-Z0-9_.:/-]/g, '').slice(0, 48);
  return cleaned || 'external';
}

function hasBudgetTruncation(stats?: ContextBudgetStats): boolean {
  if (!stats) return false;
  return (
    stats.truncatedSkills > 0 ||
    stats.droppedSkills > 0 ||
    stats.truncatedMaterials > 0 ||
    stats.droppedMaterials > 0 ||
    stats.truncatedPreviousOutputs > 0 ||
    stats.droppedPreviousOutputs > 0 ||
    stats.truncatedHumanEdits > 0 ||
    stats.droppedHumanEdits > 0 ||
    stats.truncatedToolBlocks > 0 ||
    stats.droppedToolBlocks > 0
  );
}

export function recordStepQualityTelemetry(input: {
  engineLabel?: string | null | undefined;
  itemsCount: number;
  qualityAudit: StepOutputQualityAudit;
  prefsCount: number;
  skillsCount: number;
  budgetStats?: ContextBudgetStats | undefined;
  ms: number;
  route?: string | undefined;
}): void {
  const engine = normalizeEngineTag(input.engineLabel);
  const placeholders = input.qualityAudit.placeholderCount;
  const maxPlaceholders = input.qualityAudit.maxPlaceholdersPerCard;
  const excessive = input.qualityAudit.excessivePlaceholders.length;
  const bannedMd = input.qualityAudit.bannedMarkdownCards.length;
  const unmatched = input.qualityAudit.unmatchedPlaceholders.mismatch;
  const truncated = hasBudgetTruncation(input.budgetStats);
  const ms = Math.max(0, Math.round(input.ms));

  recordMetricEvent('ai_quality_step', {
    excessivePlaceholders: excessive > 0,
    bannedMarkdown: bannedMd > 0,
    budgetTruncated: truncated,
  });

  void recordServerTrajectoryEvent(
    {
      event: 'ai.quality.step',
      ...(input.route ? { route: input.route } : {}),
      ok: true,
      ms,
      meta: {
        engine,
        placeholders,
        excessive,
        bannedMd,
        prefs: input.prefsCount,
        skills: input.skillsCount,
        truncated,
      },
    },
    {
      extraLogFields: {
        items: input.itemsCount,
        maxPlaceholders,
        unmatched,
      },
    },
  );
}

export function recordUnderstandQualityTelemetry(input: {
  engineLabel?: string | null | undefined;
  materialsRanked: number;
  totalCandidates: number;
  ms?: number | undefined;
  route?: string | undefined;
}): void {
  const engine = normalizeEngineTag(input.engineLabel);
  void recordServerTrajectoryEvent(
    {
      event: 'ai.quality.understand',
      ...(input.route ? { route: input.route } : {}),
      ok: true,
      ...(input.ms !== undefined ? { ms: Math.max(0, Math.round(input.ms)) } : {}),
      meta: {
        engine,
        count: input.materialsRanked,
      },
    },
    {
      extraLogFields: {
        materialsRanked: input.materialsRanked,
        totalCandidates: input.totalCandidates,
      },
    },
  );
}

export interface SopCandidateDetailed extends SopCandidate {
  when: string;
  type: '已固化' | '试跑中' | '参考草稿';
}

export interface UnderstandContext {
  detail: TaskDetail;
  row: TaskRow;
  state: TaskState;
  fixed: boolean;
  mine: SopCandidateDetailed[];
  builtin: SopCandidateDetailed[];
  candidates: SopCandidateDetailed[];
  visibleMaterials: {
    id: string;
    kind: string;
    category: string;
    title: string;
    content: string;
    source: string;
    path: string;
  }[];
  existingProjects: string[];
  knowledgeCategories: string[];
  savedSkills: { id: string; name: string; description: string }[];
  skillById: Map<string, SkillRef>;
  totalMaterialCandidates?: number | undefined;
  piiReplacements?: PiiReplacement[] | undefined;
}

type UnderstandMaterialRow = {
  id: string;
  kind: string;
  category: string;
  title: string;
  content: string;
  source: string;
  path: string;
  updated_at?: string | null | undefined;
  created_at?: string | null | undefined;
  real_name?: string | null | undefined;
  alias?: string | null | undefined;
};

export async function assembleUnderstandContext(
  db: Db,
  userId: string,
  taskId: string,
  opts?: { detail?: TaskDetail },
): Promise<UnderstandContext> {
  const detail = opts?.detail ?? (await getTask(db, userId, taskId, { includeMeta: false }));
  if (!detail) throw new Error('没找到这件事');

  const [loadedPbs, ms, ps, sk] = await Promise.all([
    loadBusinessPlaybooksWithSteps(db, userId),
    db
      .from('workbench_materials')
      .select('id,kind,category,title,content,source,path,updated_at,created_at,real_name,alias')
      .is('deleted_at', null)
      .order('updated_at', { ascending: false })
      .limit(600),
    db.from('workbench_tasks').select('project').neq('project', '').limit(500),
    db.from('workbench_skills').select('id,name,description').order('updated_at', { ascending: false }).limit(80),
  ]);
  for (const r of [ms, ps, sk]) {
    if (r.error) throw new Error('读取你的资料失败，请稍后再试');
  }

  const state = detail.state;
  const pinnedIds = new Set(state.materialIds);
  const rawMats = (ms.data ?? []) as UnderstandMaterialRow[];
  const filteredMats = rawMats.filter((m) => pinnedIds.has(m.id) || !isTestSampleDoc(m));
  const maskOutbound = shouldMaskClientPiiOutbound();
  const masked = maskClientMaterialsForLlm(filteredMats, { enabled: maskOutbound });
  const understandQuery = [detail.row.title, state.input, state.answer ?? ''].filter(Boolean).join('\n');
  const rankedMats = rankMaterialsForQuery(masked.maskedMaterials, understandQuery, { pinnedIds });
  const visibleMaterials = rankedMats.slice(0, 200).map((m) => ({
    id: m.id,
    kind: m.kind,
    category: m.category,
    title: m.title,
    content: m.content,
    source: m.source,
    path: m.path,
  }));
  const rawSkills = (sk.data ?? []) as { id: string; name: string; description: string }[];
  const savedSkills = rawSkills.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description ?? '',
  }));
  const skillById = new Map<string, SkillRef>(savedSkills.map((s) => [s.id, { id: s.id, name: s.name }]));

  const mine: SopCandidateDetailed[] = loadedPbs.playbooks.flatMap((p) => {
    const ver = loadedPbs.versionMap.get(p.id);
    if (!ver || !ver.steps.length) return [];
    const statusLabel = p.status === 'fixed' ? ('已固化' as const) : ('试跑中' as const);
    return [
      {
        id: p.id,
        uuid: p.id,
        title: p.title,
        version: ver.version || p.current_version,
        when: p.purpose,
        type: statusLabel,
        steps: ver.steps,
        basis: `用你的业务 SOP「${p.title}」第 ${ver.version || p.current_version} 版（${statusLabel}）`,
      },
    ];
  });

  const builtin: SopCandidateDetailed[] = BUILTIN_PLAYBOOKS.map((p) => ({
    id: builtinId(p.key),
    uuid: null,
    title: p.title,
    version: 1,
    when: p.when,
    type: '参考草稿' as const,
    steps: p.steps,
    basis: `参考草稿「${p.title}」（还没经你审定，这次先照它试做）`,
  }));

  const rawProjects = (ps.data ?? []) as { project: string }[];
  const existingProjects: string[] = [...new Set(rawProjects.map((x) => x.project))].slice(0, 40);
  const knowledgeCategories: string[] = [
    ...new Set([...PRESET_CATEGORIES, ...masked.maskedMaterials.map((m) => m.category).filter(Boolean)]),
  ].slice(0, 80);

  return {
    detail,
    row: detail.row,
    state,
    fixed: state.steps.length > 0,
    mine,
    builtin,
    candidates: [...mine, ...builtin],
    visibleMaterials,
    existingProjects,
    knowledgeCategories,
    savedSkills,
    skillById,
    totalMaterialCandidates: filteredMats.length,
    ...(masked.replacements.length ? { piiReplacements: masked.replacements } : {}),
  };
}

export interface StepContext {
  detail: TaskDetail;
  row: TaskRow;
  state: TaskState;
  step: TaskState['steps'][number];
  allMaterials: { id: string; kind: string; category: string; title: string; content: string }[];
  wantedMaterials: { id: string; kind: string; category: string; title: string; content: string }[];
  citedMaterials: { id: string; title: string; kind: string; content: string }[];
  rulings: { settled: string[]; open: string[] };
  activePrefs: ReturnType<typeof activeMemoriesForRun>;
  loadedSkills: { title: string; text: string }[];
  toolBlocks: { title: string; content: string }[];
  calls: ExternalCall[];
  answered: { id: string; asked: string; said: string; taskId: string }[];
  asked: string[];
  heldQuestions: string[];
  scopedSupplements: { current: string[]; background: string[] };
  missingMaterialKinds: string[];
  previousOutputs: { step_id: string; title: string; content: string; edits: ReturnType<typeof humanEdits> }[];
  budgetStats?: ContextBudgetStats | undefined;
  piiReplacements?: PiiReplacement[] | undefined;
}

type StepMaterialRow = {
  id: string;
  kind: string;
  category: string;
  title: string;
  content: string;
  source?: string | null | undefined;
  path?: string | null | undefined;
  updated_at?: string | null | undefined;
  created_at?: string | null | undefined;
  real_name?: string | null | undefined;
  alias?: string | null | undefined;
};

export async function assembleStepContext(
  db: Db,
  userId: string,
  taskId: string,
  stepId: string,
  opts?: {
    detail?: TaskDetail;
    runTools?: boolean;
    recordPreferenceUse?: boolean;
    onMissingLocalSkill?: 'throw' | 'skip';
  },
): Promise<StepContext> {
  const detail = opts?.detail ?? (await getTask(db, userId, taskId, { includeMeta: false }));
  if (!detail) throw new Error('没找到这件事');
  const state = detail.state;
  const step = state.steps.find((s) => s.id === stepId);
  if (!step) throw new Error('没找到这一步');

  const ms = state.materialIds.length
    ? await db
        .from('workbench_materials')
        .select('id,kind,category,title,content,source,path,updated_at,created_at,real_name,alias')
        .is('deleted_at', null)
        .in('id', state.materialIds)
    : { data: [], error: null };
  if (ms.error) throw new Error('读取资料失败，请稍后再试');

  const rawAllMaterials = [...((ms.data ?? []) as StepMaterialRow[])];
  // 步骤明确需要「老板自己的业务资料（business）」但任务尚未手动勾选时，自动从机主库读取，不反问老板手动关联。
  if ((step.needs as string[]).includes('business') && !rawAllMaterials.some((m) => m.kind === 'business')) {
    const bizRes = await db
      .from('workbench_materials')
      .select('id,kind,category,title,content,source,path,updated_at,created_at,real_name,alias')
      .eq('kind', 'business')
      .is('deleted_at', null)
      .order('updated_at', { ascending: false })
      .limit(10);
    if (!bizRes.error && Array.isArray(bizRes.data)) {
      const seenIds = new Set(rawAllMaterials.map((m) => m.id));
      for (const rowItem of bizRes.data as StepMaterialRow[]) {
        if (rowItem?.id && !seenIds.has(rowItem.id)) {
          seenIds.add(rowItem.id);
          rawAllMaterials.push(rowItem);
        }
      }
    }
  }
  const maskOutbound = shouldMaskClientPiiOutbound();
  const maskedAll = maskClientMaterialsForLlm(rawAllMaterials, { enabled: maskOutbound });
  const allMaterialsFull = maskedAll.maskedMaterials;
  const allMaterials = allMaterialsFull.map((m) => ({
    id: m.id,
    kind: m.kind,
    category: m.category,
    title: m.title,
    content: m.content,
  }));

  const scopedSupplements = scopeSupplements(state, step);
  const pickedIds = state.stepMaterials[step.id] ?? [];
  const wantedRaw = step.needs.length
    ? allMaterialsFull.filter(
        (m) => m.kind === 'knowledge' || pickedIds.includes(m.id) || (step.needs as string[]).includes(m.kind),
      )
    : allMaterialsFull;
  const stepQuery = [
    detail.row.title,
    state.understanding.goal,
    step.title,
    step.detail,
    ...scopedSupplements.current,
  ]
    .filter(Boolean)
    .join('\n');
  const rankedWanted = rankMaterialsForQuery(wantedRaw, stepQuery, { pinnedIds: pickedIds });
  const wantedMaterials = rankedWanted.map((m) => ({
    id: m.id,
    kind: m.kind,
    category: m.category,
    title: m.title,
    content: m.content,
  }));

  const kbRow = wantedMaterials.length
    ? await db.from('workbench_settings').select('kb').maybeSingle()
    : { data: null };
  const rulings = rulingsFor(
    kbShape.parse(kbRow.data?.kb ?? {}).conflicts,
    wantedMaterials.map((m) => m.id),
  );

  const memRows = await loadActivePreferences(db, userId, 40);
  const activePrefs = activeMemoriesForRun(memRows, state.playbookId);

  if (opts?.recordPreferenceUse !== false) {
    const usedRows = memRows
      .filter(
        (m) =>
          (!m.target || m.target === 'preference') &&
          (m.playbook_id === null || (state.playbookId !== null && m.playbook_id === state.playbookId)),
      )
      .slice(0, 20);
    if (usedRows.length) {
      void recordPreferencesUsed(db, usedRows, {
        taskId: detail.row.id,
        taskTitle: detail.row.title,
        stepId: step.id,
        stepTitle: step.title,
        at: new Date().toISOString(),
      });
    }
  }

  const rawLoadedSkills: { title: string; text: string }[] = [];
  const calls: ExternalCall[] = [];
  const attachedSkills = stepSkillsOf(step);
  if (attachedSkills.length > 0) {
    let localDirs: string[] | null = null;
    for (const ref of attachedSkills) {
      let loaded: { title: string; text: string } | null = null;
      if (isSavedSkill(ref)) {
        const sRow = await db.from('workbench_skills').select('name,content').eq('id', ref.id).maybeSingle();
        if (!sRow.data) {
          log('warn', 'skill.read', { ok: false, source: 'saved' });
          throw new Error(
            `这一步引用的 Skill「${ref.name}」已经不在了，请到「Skill」板块重新添加，或在 SOP 里改掉这一步的引用`,
          );
        }
        const cut = truncateSkill(sRow.data.content);
        log('info', 'skill.read', { ok: true, source: 'saved', chars: cut.text.length, truncated: cut.truncated });
        loaded = { title: sRow.data.name, text: cut.text };
      } else if (serverCapabilities().localSkillsEnabled) {
        if (localDirs === null) {
          const st = await db.from('workbench_settings').select('kb').maybeSingle();
          localDirs = kbShape.parse(st.data?.kb ?? {}).skillDirs;
        }
        const { readSkill } = await import('./skills.server');
        loaded = await readSkill(ref, localDirs);
      } else if (opts?.onMissingLocalSkill !== 'skip') {
        throw new Error(
          `这一步引用了电脑文件夹里的 Skill「${ref.name}」，只能在本机版里运行；网页版请到「Skill」板块上传后重新选择`,
        );
      }
      if (loaded) {
        rawLoadedSkills.push(loaded);
        calls.push({
          kind: 'skill',
          name: ref.name,
          at: new Date().toISOString(),
          ok: true,
          chars: loaded.text.length,
        });
      }
    }
  }

  const rawToolBlocks: { title: string; content: string }[] = [];
  if (opts?.runTools !== false && step.kind === 'work' && step.tools?.length) {
    const { runBeforeStepTools } = await import('./connectors/step-tools.server');
    const tr = await runBeforeStepTools({
      db,
      userId,
      step,
      taskTitle: detail.row.title,
      taskInput: state.input,
    }).catch(() => ({ blocks: [], calls: [] }));
    calls.push(...tr.calls);
    rawToolBlocks.push(...tr.blocks);
  }

  const { pastAnswers } = await import('./remarks.server');
  const answered = await pastAnswers(db, 20).catch(() => []);
  const asked = previouslyAskedQuestions(state, step.id);
  const heldQuestions = state.outputs.filter((o) => o.held && !o.asked).flatMap((o) => o.questions);
  const missingMaterialKinds = step.needs
    .filter((k) => !allMaterials.some((m) => m.kind === k))
    .map((k) => KIND_LABEL[k] ?? k)
    .filter((label) => !asked.some((q) => q.includes(label)));

  const rawPreviousOutputs = state.outputs
    .filter((o) => o.stepId !== step.id)
    .map((o) => ({
      step_id: o.stepId,
      title: o.title,
      content: o.content,
      edits: humanEdits(o),
    }));

  const positiveExemplars = activePrefs
    .filter((p) => p.信号 === '正向保留' && p.标杆样张)
    .map((p) => ({ 类别: p.类别, 标杆样张: p.标杆样张 }));

  const budgeted = allocateContextBudget({
    activePrefs,
    rulings,
    exemplars: positiveExemplars,
    skills: rawLoadedSkills,
    materials: wantedMaterials.map((m) => ({
      id: m.id,
      title: m.title,
      kind: m.kind,
      content: m.content,
    })),
    previousOutputs: rawPreviousOutputs,
    toolBlocks: rawToolBlocks,
  });

  const citedMaterials = budgeted.materials.filter((m) => m.content);

  return {
    detail,
    row: detail.row,
    state,
    step,
    allMaterials,
    wantedMaterials,
    citedMaterials,
    rulings: budgeted.rulings,
    activePrefs: budgeted.activePrefs,
    loadedSkills: budgeted.skills,
    toolBlocks: budgeted.toolBlocks,
    calls,
    answered,
    asked,
    heldQuestions,
    scopedSupplements,
    missingMaterialKinds,
    previousOutputs: budgeted.previousOutputs,
    budgetStats: budgeted.stats,
    ...(maskedAll.replacements.length ? { piiReplacements: maskedAll.replacements } : {}),
  };
}

export interface ReviseContext {
  detail: TaskDetail | null;
  state: TaskState | null;
  playbookId: string | null;
  step: TaskState['steps'][number] | null;
  item: TaskState['outputs'][number]['items'][number] | null;
  citedRefs: { 标题: string; 内容: string }[];
  loadedSkills: { 名称: string; 规范: string }[];
  activePrefs: ReturnType<typeof activeMemoriesForRun>;
  piiReplacements?: PiiReplacement[] | undefined;
}

export async function assembleReviseContext(
  db: Db,
  userId: string,
  taskId: string | undefined,
  stepId: string | undefined,
  itemId: string | number | undefined,
  opts?: { materialIds?: string[] },
): Promise<ReviseContext> {
  const mids = (opts?.materialIds ?? []).slice(0, 10);
  let citedRefs: { 标题: string; 内容: string }[] = [];
  let piiReplacements: PiiReplacement[] = [];
  if (mids.length) {
    const ms = await db
      .from('workbench_materials')
      .select('id,kind,title,content,real_name,alias')
      .is('deleted_at', null)
      .in('id', mids);
    if (ms.error) throw new Error('读取引用的知识库资料失败，请稍后再试');
    const masked = maskClientMaterialsForLlm(
      (ms.data ?? []) as { id?: string; kind?: string; title: string; content: string; real_name?: string | null; alias?: string | null }[],
      { enabled: shouldMaskClientPiiOutbound() },
    );
    piiReplacements = masked.replacements;
    let budget = 20000;
    citedRefs = masked.maskedMaterials
      .map((m) => {
        const content = m.content.slice(0, Math.min(6000, Math.max(0, budget)));
        budget -= content.length;
        return { 标题: m.title, 内容: content };
      })
      .filter((m) => m.内容);
  }

  let detail: TaskDetail | null = null;
  let state: TaskState | null = null;
  let playbookId: string | null = null;
  let step: TaskState['steps'][number] | null = null;
  let item: TaskState['outputs'][number]['items'][number] | null = null;
  const rawSkills: { title: string; text: string }[] = [];

  if (taskId) {
    detail = await getTask(db, userId, taskId, { includeMeta: false });
    if (detail) {
      state = detail.state;
      playbookId = state.playbookId ?? null;
      step = stepId
        ? (state.steps.find((s) => s.id === stepId) ?? null)
        : (state.steps.find((s) => s.status === 'doing') ?? null);
      if (step) {
        const out = state.outputs.find((o) => o.stepId === step!.id);
        if (out && itemId !== undefined) {
          item =
            typeof itemId === 'number'
              ? (out.items[itemId] ?? null)
              : (out.items.find((it) => it.id === itemId) ?? null);
        }
        for (const ref of stepSkillsOf(step)) {
          if (isSavedSkill(ref)) {
            const sRow = await db.from('workbench_skills').select('name,content').eq('id', ref.id).maybeSingle();
            if (sRow.data) {
              rawSkills.push({
                title: sRow.data.name,
                text: truncateSkill(sRow.data.content).text,
              });
            }
          }
        }
      }
    }
  }

  const prefRows = await loadActivePreferences(db, userId, 40);
  const activePrefs = activeMemoriesForRun(prefRows, playbookId);
  const budgetedSkills = allocateContextBudget(
    { activePrefs, skills: rawSkills },
    { maxTotalSkillChars: 18_000, maxSingleSkillChars: 6_000 },
  ).skills;
  const loadedSkills = budgetedSkills.map((sk) => ({ 名称: sk.title, 规范: sk.text }));

  return {
    detail,
    state,
    playbookId,
    step,
    item,
    citedRefs,
    loadedSkills,
    activePrefs,
    ...(piiReplacements.length ? { piiReplacements } : {}),
  };
}

export async function resolveAntigravityEngineLabel(
  db: Db,
  fallback = 'Antigravity · Gemini 4 Neon',
): Promise<string> {
  try {
    const kb = await readKb(db);
    if (kb.bridge.primaryEngine.mode === 'device') {
      return `Antigravity · ${formatEngineModelLabel(kb.bridge.primaryEngine.model)}`;
    }
  } catch {
    /* fallback */
  }
  return fallback;
}

// 回收超时失去心跳的任务 working 锁与过期 Bridge 任务，防止异常断电/发版导致任务永久卡死。
// 自托管/本机模式走 SQL 精准筛选 state->>'working' 非空行（不搬运 state/配图且无前 50 条盲区）；
// 云端模式分页轻量化扫描（剥离 base64 配图，突破前 50 条盲区）；发现真实过期锁再按全量状态提交释放，确保不丢失配图。
export async function reapStaleWorkAndJobs(
  caller: Caller,
  nowMs = Date.now(),
): Promise<{ reapedTasks: number; reapedJobs: number }> {
  let reapedJobs = 0;
  try {
    const { reapStaleBridgeJobs } = await import('./bridge.server');
    reapedJobs = await reapStaleBridgeJobs(caller, nowMs);
  } catch {
    /* best-effort */
  }

  let reapedTasks = 0;
  try {
    const candidates: { id: string; revision: number; working: string }[] = [];
    const { listWorkingTasksSelfhost, selfDbUserId } = await import('./selfhost-db.server');
    const selfUid = selfDbUserId(caller.db);
    if (selfUid) {
      const workingRows = await listWorkingTasksSelfhost(selfUid, 500);
      for (const row of workingRows) {
        if (isTaskLeaseStale({ working: row.working, workingSince: row.workingSince }, nowMs)) {
          candidates.push({ id: row.id, revision: row.revision, working: row.working });
        }
      }
    } else {
      const pageSize = 500;
      const maxScan = 2000;
      const seen = new Set<string>();
      for (let offset = 0; offset < maxScan; offset += pageSize) {
        const { tasks } = await listTasksLightweight(caller.db, caller.userId, { offset, limit: pageSize });
        for (const row of tasks) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          if (row.state.working && isTaskLeaseStale(row.state, nowMs)) {
            candidates.push({ id: row.id, revision: row.revision, working: row.state.working });
          }
        }
        if (tasks.length < pageSize) break;
      }
    }

    for (const row of candidates) {
      try {
        const res = await commitTransition(
          caller.db,
          caller.userId,
          row.id,
          row.revision,
          (fullState) => {
            if (!fullState.working || !isTaskLeaseStale(fullState, nowMs)) return fullState;
            return applyAction(fullState, {
              type: 'fail',
              message: '后台执行超过 12 分钟未完成（可能因服务重启或断线中断），已自动释放锁，可点击继续重跑',
            });
          },
          { action: 'fail', fileOutputs: false },
        );
        if (res.changed) {
          reapedTasks += 1;
          log('warn', 'task.lease_reaped', { taskId: row.id, target: row.working });
        }
      } catch {
        /* ignore race */
      }
    }
  } catch {
    /* best-effort */
  }

  return { reapedTasks, reapedJobs };
}

export interface TickToRestResult {
  state: TaskState | null;
  revision: number;
  tickedCount: number;
  restingAt:
    | 'not_found'
    | 'sample'
    | 'paused'
    | 'error'
    | 'working'
    | 'confirming'
    | 'waiting'
    | 'done'
    | 'pending_work'
    | 'dispatched_device'
    | 'started_builtin';
  pendingStep: WorkflowStep | null;
}

// 统一将任务推进到静止态（等待人确认 / 暂停 / 完结 / 可执行步骤 / 已向设备或后台派发）：
export async function tickTaskToRest(
  caller: Caller,
  taskId: string,
  opts?: { maxTicks?: number | undefined; allowBuiltinBackground?: boolean | undefined; dispatchDevice?: boolean | undefined },
): Promise<TickToRestResult> {
  const detail = await getTask(caller.db, caller.userId, taskId, { includeMeta: false });
  if (!detail) {
    return { state: null, revision: 0, tickedCount: 0, restingAt: 'not_found', pendingStep: null };
  }
  let rev = detail.row.revision;
  let state = detail.state;
  if (state.sample) return { state, revision: rev, tickedCount: 0, restingAt: 'sample', pendingStep: null };
  if (state.paused) return { state, revision: rev, tickedCount: 0, restingAt: 'paused', pendingStep: null };
  if (state.error) return { state, revision: rev, tickedCount: 0, restingAt: 'error', pendingStep: null };
  if (state.working) return { state, revision: rev, tickedCount: 0, restingAt: 'working', pendingStep: null };

  const dispatchDevice = opts?.dispatchDevice !== false;
  const kb = dispatchDevice ? await readKb(caller.db) : null;
  const primary = kb?.bridge.primaryEngine;

  if (state.status === 'confirming' && needsUnderstanding(state)) {
    if (dispatchDevice && primary && isPrimaryDeviceEngine(primary)) {
      const { dispatchTaskUnderstandToDevice } = await import('./bridge.server');
      await dispatchTaskUnderstandToDevice(caller, { taskId, revision: rev }).catch((e) => {
        log('warn', 'task.auto_dispatch_understand_failed', {
          taskId,
          error: e instanceof Error ? e.message.slice(0, 160) : 'unknown',
        });
      });
      return { state, revision: rev, tickedCount: 0, restingAt: 'dispatched_device', pendingStep: null };
    }
    if (opts?.allowBuiltinBackground) {
      void runBuiltinUnderstandBackground(caller, taskId, rev);
      return { state, revision: rev, tickedCount: 0, restingAt: 'started_builtin', pendingStep: null };
    }
    return { state, revision: rev, tickedCount: 0, restingAt: 'confirming', pendingStep: null };
  }

  if (state.status !== 'running') {
    const restingAt =
      state.status === 'done'
        ? 'done'
        : state.status === 'waiting'
          ? 'waiting'
          : 'confirming';
    return { state, revision: rev, tickedCount: 0, restingAt, pendingStep: null };
  }

  let tickedCount = 0;
  const maxTicks = Math.max(1, Math.min(opts?.maxTicks ?? 5, 20));
  for (let guard = 0; guard < maxTicks; guard += 1) {
    if (state.status !== 'running' || state.paused || state.working || pendingWork(state)) break;
    const next = applyAction(state, { type: 'tick' });
    if (next === state) break;
    try {
      const committed = await applyTaskState(caller.db, caller.userId, taskId, rev, 'tick', next, state, {
        fileOutputs: true,
        row: detail.row,
      });
      rev = committed.revision;
      state = committed.state;
      tickedCount += 1;
    } catch {
      break;
    }
  }

  const workStep = pendingWork(state);
  if (!workStep) {
    if (tickedCount > 0 && (state.status === 'waiting' || state.status === 'done')) {
      const activeStep = state.steps.find((s) => s.status === 'doing') ?? null;
      await notifyOwnerOnTaskState(caller.db, caller.userId, detail.row, state, activeStep);
    }
    const restingAt =
      state.status === 'done'
        ? 'done'
        : state.status === 'waiting'
          ? 'waiting'
          : state.paused
            ? 'paused'
            : 'confirming';
    return { state, revision: rev, tickedCount, restingAt, pendingStep: null };
  }

  if (dispatchDevice && isDeviceExecutor(workStep.executor)) {
    const { dispatchTaskStepToDevice } = await import('./bridge.server');
    await dispatchTaskStepToDevice(caller, {
      taskId,
      revision: rev,
      deviceId: workStep.executor.deviceId,
      agentId: workStep.executor.agentId,
      agentLabel: workStep.executor.agentLabel,
      cwd: workStep.executor.cwd,
      cwdMode: workStep.executor.cwdMode,
      allowOfflineQueue: true,
    }).catch((e) => {
      log('warn', 'task.auto_dispatch_step_failed', {
        taskId,
        stepId: workStep.id,
        error: e instanceof Error ? e.message.slice(0, 160) : 'unknown',
      });
    });
    return { state, revision: rev, tickedCount, restingAt: 'dispatched_device', pendingStep: workStep };
  }

  if (dispatchDevice && kb && primary && isPrimaryDeviceEngine(primary)) {
    const activeDevs = kb.bridge.devices.filter((d) => !d.revokedAt);
    const matched =
      (primary.deviceId && activeDevs.find((d) => d.id === primary.deviceId)) ||
      (primary.deviceHostname &&
        activeDevs.find((d) => d.hostname.toLowerCase() === primary.deviceHostname.toLowerCase())) ||
      activeDevs.find((d) => d.sidecarMode || d.agents.some((a) => a.id === 'agy-app'));
    if (matched) {
      const { dispatchTaskStepToDevice } = await import('./bridge.server');
      await dispatchTaskStepToDevice(caller, {
        taskId,
        revision: rev,
        deviceId: matched.id,
        agentId: primary.agentId || 'agy-app',
        model: primary.model,
        allowOfflineQueue: true,
      }).catch((e) => {
        log('warn', 'task.auto_dispatch_step_failed', {
          taskId,
          stepId: workStep.id,
          error: e instanceof Error ? e.message.slice(0, 160) : 'unknown',
        });
      });
      return { state, revision: rev, tickedCount, restingAt: 'dispatched_device', pendingStep: workStep };
    }
    return { state, revision: rev, tickedCount, restingAt: 'pending_work', pendingStep: workStep };
  }

  if (opts?.allowBuiltinBackground) {
    void runBuiltinStepBackground(caller, taskId, rev);
    return { state, revision: rev, tickedCount, restingAt: 'started_builtin', pendingStep: workStep };
  }

  return { state, revision: rev, tickedCount, restingAt: 'pending_work', pendingStep: workStep };
}

// 推进单个任务直到停在人审节点、已完成、或已派发/启动后台执行：
// - 主引擎为 Antigravity 或步骤指定远程设备：直接向 Bridge 入队（离线也入队，不偷切 DeepSeek）。
// - 主引擎为内置模型：仅对可执行步骤/理解触发受控后台跑（不依赖浏览器停留在该页）。
export async function advanceTaskOnServer(
  caller: Caller,
  taskId: string,
  opts?: { allowBuiltinBackground?: boolean },
): Promise<{ action: 'noop' | 'ticked' | 'dispatched_device' | 'started_builtin' }> {
  if (isDraining()) return { action: 'noop' };
  const key = `${caller.userId}:${taskId}`;
  if (inFlightProgressions.has(key)) return { action: 'noop' };
  inFlightProgressions.add(key);

  try {
    const res = await tickTaskToRest(caller, taskId, {
      allowBuiltinBackground: opts?.allowBuiltinBackground,
      dispatchDevice: true,
    });
    if (res.restingAt === 'dispatched_device') return { action: 'dispatched_device' };
    if (res.restingAt === 'started_builtin') return { action: 'started_builtin' };
    if (res.tickedCount > 0) return { action: 'ticked' };
    return { action: 'noop' };
  } finally {
    inFlightProgressions.delete(key);
  }
}

export function triggerServerTaskProgression(
  caller: Caller,
  taskId: string,
  opts?: { allowBuiltinBackground?: boolean },
): void {
  if (isDraining()) return;
  void advanceTaskOnServer(caller, taskId, opts).catch((e) => {
    log('warn', 'task.progression_failed', {
      taskId,
      error: e instanceof Error ? e.message.slice(0, 160) : 'unknown',
    });
  });
}

async function runBuiltinUnderstandBackground(caller: Caller, taskId: string, revision: number): Promise<void> {
  await trackInFlight(`bg-understand:${taskId}`, async () => {
    const { executeUnderstandDirect } = await import('./workbench-ai.server');
    await executeUnderstandDirect(caller, taskId, revision).catch((e: unknown) => {
      log('warn', 'task.bg_understand_failed', {
        taskId,
        error: e instanceof Error ? e.message.slice(0, 160) : 'unknown',
      });
    });
  });
}

async function runBuiltinStepBackground(caller: Caller, taskId: string, revision: number): Promise<void> {
  await trackInFlight(`bg-step:${taskId}`, async () => {
    const { executeStepDirect } = await import('./workbench-ai.server');
    const done = await executeStepDirect(caller, taskId, revision).catch((e: unknown) => {
      log('warn', 'task.bg_step_failed', {
        taskId,
        error: e instanceof Error ? e.message.slice(0, 160) : 'unknown',
      });
      return false;
    });
    if (done) {
      triggerServerTaskProgression(caller, taskId, { allowBuiltinBackground: true });
    }
  });
}

export type ExecutionOutcome<T = unknown> =
  | { ok: true; revision: number; state: TaskState; row: TaskRow; data?: T }
  | { ok: false; reason: 'not_found' | 'conflict' | 'not_ready' | 'deleted' | 'failed'; message: string };

export type UnderstandRunner<T = unknown> = (ctx: UnderstandContext) => Promise<{
  payload: UnderstoodPayload;
  summaryPatch?: { title?: string; project?: string; priority?: string; horizon?: string };
  data?: T;
}>;

// 先认领理解锁（claim-first），再装配上下文并执行 runner；失败立即停下并释放锁，绝不自动重试。
export async function claimAndExecuteUnderstand<T = unknown>(
  db: Db,
  userId: string,
  taskId: string,
  runner: UnderstandRunner<T>,
  opts?: { expectedRevision?: number; allowSample?: boolean; formatError?: (err: unknown) => string },
): Promise<ExecutionOutcome<T>> {
  const detail = await getTask(db, userId, taskId, { includeMeta: false });
  if (!detail) return { ok: false, reason: 'not_found', message: '没找到这件事' };
  if (opts?.expectedRevision !== undefined && detail.row.revision !== opts.expectedRevision) {
    return { ok: false, reason: 'conflict', message: '这件事已在其他页面变化，请刷新后再试' };
  }
  if ((detail.state.sample && !opts?.allowSample) || !needsUnderstanding(detail.state)) {
    return { ok: false, reason: 'not_ready', message: '这件事现在不需要重新理解' };
  }

  let claimedCommit: CommitTransitionResult;
  try {
    claimedCommit = await commitTransition(
      db,
      userId,
      taskId,
      detail.row.revision,
      (s) => applyAction(s, { type: 'claim', target: 'understand' }),
      { action: 'claim', fileOutputs: false, currentRow: detail.row },
    );
  } catch (e) {
    return { ok: false, reason: 'conflict', message: e instanceof Error ? e.message : '现在不能开始' };
  }

  try {
    const startedAt = Date.now();
    const ctx = await assembleUnderstandContext(db, userId, taskId, {
      detail: { ...detail, row: claimedCommit.row, state: claimedCommit.state },
    });
    const out = await runner(ctx);
    const committed = await commitTransition(
      db,
      userId,
      taskId,
      claimedCommit.revision,
      (s) => applyAction(s, { type: 'understood', payload: out.payload }),
      { action: 'understood', fileOutputs: false, currentRow: claimedCommit.row },
    );
    if (out.summaryPatch) {
      await updateTaskSummaryColumns(db, taskId, out.summaryPatch);
    }
    recordUnderstandQualityTelemetry({
      engineLabel: out.payload.engineLabel,
      materialsRanked: ctx.visibleMaterials.length,
      totalCandidates: ctx.totalMaterialCandidates ?? ctx.visibleMaterials.length,
      ms: Date.now() - startedAt,
    });
    return {
      ok: true,
      revision: committed.revision,
      state: committed.state,
      row: committed.row,
      ...(out.data !== undefined ? { data: out.data } : {}),
    };
  } catch (err) {
    const stillExists = await getTask(db, userId, taskId, { includeMeta: false }).catch(() => null);
    if (!stillExists) {
      return { ok: false, reason: 'deleted', message: '这件事已被删除，这次的结果没有保存' };
    }
    const message = opts?.formatError
      ? opts.formatError(err)
      : err instanceof Error
        ? err.message.slice(0, 500)
        : 'AI 这次没有完成';
    await commitTransition(
      db,
      userId,
      taskId,
      claimedCommit.revision,
      (s) => applyAction(s, { type: 'fail', message }),
      { action: 'fail', fileOutputs: false, currentRow: claimedCommit.row },
    ).catch(() => undefined);
    return { ok: false, reason: 'failed', message };
  }
}

export type StepRunnerOutput<T = unknown> = {
  title: string;
  summary: string;
  items: StepOutputCandidateItem[];
  questions: string[];
  engineLabel?: string;
  calls?: ExternalCall[];
  settled?: Record<string, Settled>;
  data?: T;
};

export type StepRunner<T = unknown> = (ctx: StepContext) => Promise<StepRunnerOutput<T>>;

// 先认领步骤锁（claim-first），拒绝发布/联系/花钱步骤，再装配上下文并执行；失败即停，绝不自动重试。
export async function claimAndExecuteStep<T = unknown>(
  db: Db,
  userId: string,
  taskId: string,
  stepId: string,
  runner: StepRunner<T>,
  opts?: {
    expectedRevision?: number;
    runTools?: boolean;
    formatError?: (err: unknown) => string;
  },
): Promise<ExecutionOutcome<T>> {
  const detail = await getTask(db, userId, taskId, { includeMeta: false });
  if (!detail) return { ok: false, reason: 'not_found', message: '没找到这件事' };
  if (opts?.expectedRevision !== undefined && detail.row.revision !== opts.expectedRevision) {
    return { ok: false, reason: 'conflict', message: '这件事已在其他页面变化，请刷新后再试' };
  }
  const pending = detail.state.sample ? null : pendingWork(detail.state);
  if (!pending || pending.id !== stepId || (RISKY_KINDS as readonly string[]).includes(pending.kind)) {
    return { ok: false, reason: 'not_ready', message: '现在没有需要 AI 处理的步骤' };
  }

  let claimedCommit: CommitTransitionResult;
  try {
    claimedCommit = await commitTransition(
      db,
      userId,
      taskId,
      detail.row.revision,
      (s) => applyAction(s, { type: 'claim', target: stepId }),
      { action: 'claim', fileOutputs: false, currentRow: detail.row },
    );
  } catch (e) {
    return { ok: false, reason: 'conflict', message: e instanceof Error ? e.message : '现在不能开始' };
  }

  try {
    const startedAt = Date.now();
    const ctx = await assembleStepContext(db, userId, taskId, stepId, {
      detail: { ...detail, row: claimedCommit.row, state: claimedCommit.state },
      ...(opts?.runTools !== undefined ? { runTools: opts.runTools } : {}),
    });
    const out = await runner(ctx);
    const mergedCalls = [...ctx.calls, ...(out.calls ?? [])];
    const validated = validateAndBuildStepOutput({
      stepId: ctx.step.id,
      fallbackTitle: ctx.step.title,
      title: out.title,
      summary: out.summary,
      items: out.items,
      questions: out.questions,
      previouslyAsked: ctx.asked,
      allowedMaterials: ctx.citedMaterials,
      ...(mergedCalls.length ? { calls: mergedCalls } : {}),
    });
    const qualityAudit = auditStepOutputQuality(validated.items, validated.questions, {
      outputKind: ctx.step.output,
      previouslyAskedCount: ctx.asked.length + ctx.heldQuestions.length,
      ...(ctx.step.acceptance?.length ? { acceptanceRubric: ctx.step.acceptance } : {}),
    });
    if (qualityAudit.falseBlockerQuestions.length > 0) {
      recordMetricEvent('ai_false_blocker', { route: 'bg:run-step' });
      log('warn', 'ai.false_blocker_question', {
        taskId,
        stepId: ctx.step.id,
        count: qualityAudit.falseBlockerQuestions.length,
      });
    }
    if (qualityAudit.warnings.length) {
      log('warn', 'step.output_quality_warning', {
        taskId,
        stepId: ctx.step.id,
        placeholderCount: qualityAudit.placeholderCount,
        excessiveCount: qualityAudit.excessivePlaceholders.length,
        bannedMarkdownCount: qualityAudit.bannedMarkdownCards.length,
        mismatch: qualityAudit.unmatchedPlaceholders.mismatch,
        falseBlockerCount: qualityAudit.falseBlockerQuestions.length,
        rubricUncoveredCount: qualityAudit.rubricUncovered.length,
      });
    }
    recordStepQualityTelemetry({
      engineLabel: out.engineLabel,
      itemsCount: validated.items.length,
      qualityAudit,
      prefsCount: ctx.activePrefs.length,
      skillsCount: ctx.loadedSkills.length,
      budgetStats: ctx.budgetStats,
      ms: Date.now() - startedAt,
    });
    let settled = out.settled;
    if (!settled && validated.questions.length) {
      const { gateQuestions } = await import('./remarks.server');
      settled = await gateQuestions(
        db,
        validated.questions,
        ctx.wantedMaterials.map((m) => ({ id: m.id, title: m.title, content: m.content })),
        userId,
      ).catch(() => ({}));
    }
    const committed = await commitTransition(
      db,
      userId,
      taskId,
      claimedCommit.revision,
      (s) =>
        applyAction(s, {
          type: 'output',
          payload: {
            ...validated,
            ...(out.engineLabel ? { engineLabel: out.engineLabel } : {}),
            ...(settled && Object.keys(settled).length ? { settled } : {}),
          },
        }),
      { action: 'output', fileOutputs: true, currentRow: claimedCommit.row },
    );
    await notifyOwnerOnTaskState(
      db,
      userId,
      committed.row,
      committed.state,
      ctx.step,
      validated.summary || validated.title,
    );
    return {
      ok: true,
      revision: committed.revision,
      state: committed.state,
      row: committed.row,
      ...(out.data !== undefined ? { data: out.data } : {}),
    };
  } catch (err) {
    if (err instanceof StepOutputValidationError) {
      const stillExists = await getTask(db, userId, taskId, { includeMeta: false }).catch(() => null);
      if (stillExists) {
        await commitTransition(
          db,
          userId,
          taskId,
          claimedCommit.revision,
          (s) => applyAction(s, { type: 'fail', message: err.message.slice(0, 500) }),
          { action: 'fail', fileOutputs: false, currentRow: claimedCommit.row },
        ).catch(() => undefined);
        await notifyOwnerOnStepFailed(db, userId, stillExists.row, stepId, pending.title, err.message.slice(0, 500));
      }
      return { ok: false, reason: 'failed', message: err.message };
    }
    const stillExists = await getTask(db, userId, taskId, { includeMeta: false }).catch(() => null);
    if (!stillExists) {
      return { ok: false, reason: 'deleted', message: '这件事已被删除，这次的结果没有保存' };
    }
    const message = opts?.formatError
      ? opts.formatError(err)
      : err instanceof Error
        ? err.message.slice(0, 500)
        : 'AI 这次没有完成';
    await commitTransition(
      db,
      userId,
      taskId,
      claimedCommit.revision,
      (s) => applyAction(s, { type: 'fail', message }),
      { action: 'fail', fileOutputs: false, currentRow: claimedCommit.row },
    ).catch(() => undefined);
    await notifyOwnerOnStepFailed(db, userId, stillExists.row, stepId, pending.title, message);
    return { ok: false, reason: 'failed', message };
  }
}

export type EngineActor = 'human' | 'ai' | 'agent';

// 非人类执行者（ai / agent）严禁替代机主确认任务、定 SOP、确认步骤或执行 publish/contact/spend 确认。
const NON_HUMAN_ALLOWED_ACTIONS = new Set<TaskAction['type']>([
  'claim',
  'understood',
  'output',
  'fail',
  'attach',
  'editItem',
  'tick',
]);

export async function applyEngineActionWithMeta(
  db: Db,
  userId: string,
  taskId: string,
  action: TaskAction,
  actor: EngineActor,
  opts?: { expectedRevision?: number; fileOutputs?: boolean },
): Promise<CommitTransitionResult> {
  let validatedAction: TaskAction = action;
  if (actor === 'human') {
    validatedAction = userActionSchema.parse(action);
  } else if (!NON_HUMAN_ALLOWED_ACTIONS.has(action.type)) {
    throw new Error('外部 Agent 或 AI 不能替机主确认任务、定 SOP、发布、联系客户或花钱');
  }

  const detail = await getTask(db, userId, taskId, { includeMeta: false });
  if (!detail) throw new Error('没找到这件事');
  const expectedRevision = opts?.expectedRevision ?? detail.row.revision;
  if (detail.row.revision !== expectedRevision) {
    throw new Error('这件事已在其他页面变化，请刷新后重试');
  }

  if (actor !== 'human' && validatedAction.type === 'tick') {
    const nextUndone = detail.state.steps.find((s) => s.status !== 'done');
    if (nextUndone && (RISKY_KINDS as readonly string[]).includes(nextUndone.kind)) {
      throw new Error('涉及对外发布、联系客户或花钱的步骤只能由机主本人确认');
    }
  }

  return commitTransition(
    db,
    userId,
    taskId,
    expectedRevision,
    (s) => applyAction(s, validatedAction),
    {
      action: validatedAction.type,
      ...(opts?.fileOutputs !== undefined ? { fileOutputs: opts.fileOutputs } : {}),
      currentRow: detail.row,
    },
  );
}

export async function applyEngineAction(
  db: Db,
  userId: string,
  taskId: string,
  action: TaskAction,
  actor: EngineActor,
  opts?: { expectedRevision?: number; fileOutputs?: boolean },
): Promise<TaskState> {
  const res = await applyEngineActionWithMeta(db, userId, taskId, action, actor, opts);
  return res.state;
}
