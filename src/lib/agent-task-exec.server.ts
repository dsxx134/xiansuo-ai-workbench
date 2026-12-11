// 外部 Agent 参与任务理解与步骤执行的薄适配层（委托 TaskExecution 与 TaskRepo）：
// 认领/交回均与内部 AI 共用同一状态机（workbench-engine）、同一上下文装配（task-execution.server）和同一仓储乐观锁（task-repo.server），
// 绝不替机主确认理解、确认步骤、发布、联系客户或花钱。
import { AgentError, agentFail, validUuid, waitingFor } from './agent-errors';
import type { Caller } from './caller.server';
import {
  classifyBlockerReport,
  effectiveExecutionStyle,
  effectiveStepGoal,
  type BlockerTier,
} from './goal-loop-contract';
import { cleanCategory } from './knowledge';
import { log } from './log.server';
import { recordMetricEvent } from './observability.server';
import { StepOutputValidationError, auditStepOutputQuality, validateAndBuildStepOutput } from './step-output-validator';
import { generalizeSopName, stepSkillsOf } from './sop-skill';
import { DETAIL_SHOWN, checkPick, settleSop, type DraftStep } from './sop-match';
import { type ExternalCall, type SkillRef } from './skills';
import {
  KIND_LABEL,
  PROACTIVE_KB_RETRIEVAL_RULE,
  applyEngineActionWithMeta,
  assembleStepContext,
  assembleUnderstandContext,
  resolveAntigravityEngineLabel,
  selectMaterialsForStep,
  triggerServerTaskProgression,
} from './task-execution.server';
import { getTask, updateTaskSummaryColumns } from './task-repo.server';
import { HORIZONS, PRIORITIES, cleanProject } from './task-tree';
import { STEP_SYSTEM_PROMPT } from './workbench-ai.server';
import {
  MATERIAL_KINDS,
  MAX_MORE_QUESTIONS,
  OUTPUT_KINDS,
  RISKY_KINDS,
  applyAction,
  needsUnderstanding,
  normalizeSteps,
  pendingWork,
  previouslyAskedQuestions,
  resolveAskChecks,
  upgradeState,
  type Settled,
  type TaskState,
  type UnderstoodPayload,
  type WorkflowStep,
} from './workbench-engine';

async function loadTaskForAgent(db: Caller['db'], userId: string, taskId: string, revision: number) {
  let detail;
  try {
    detail = await getTask(db, userId, validUuid(taskId), { includeMeta: false });
  } catch (e) {
    if (e instanceof AgentError) throw e;
    agentFail('读取任务失败');
  }
  if (!detail) agentFail('没找到这件事');
  if (detail.row.revision !== revision) agentFail('这件事已在其他页面变化，请先用 get_task 获取最新 revision');
  const state = upgradeState(detail.state);
  if (state.sample) agentFail('示例任务只供演示，外部 Agent 不能修改');
  return { row: detail.row, state, detail };
}

const withStepIds = (steps: DraftStep[], prefix: string): WorkflowStep[] =>
  normalizeSteps(
    steps.map((s, i) => ({
      ...s,
      title: s.title.slice(0, 120),
      detail: s.detail.slice(0, 2000),
      ask: s.ask.slice(0, 500),
      outputName: s.outputName.slice(0, 120),
      outputPath: cleanCategory(s.outputPath),
      id: `${prefix}${i + 1}`,
    })),
  );

export async function agentClaimUnderstanding({ db, userId }: Caller, input: { taskId: string; revision: number }) {
  const { row, state, detail } = await loadTaskForAgent(db, userId, input.taskId, input.revision);
  if (!needsUnderstanding(state)) agentFail('这件事现在不需要重新理解');

  let claimedRev: number;
  let claimedRow = row;
  let claimedState = state;
  try {
    const claimed = await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      { type: 'claim', target: 'understand' },
      'agent',
      { expectedRevision: row.revision, fileOutputs: false },
    );
    claimedRev = claimed.revision;
    claimedRow = claimed.row;
    claimedState = claimed.state;
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '现在不能认领理解');
  }

  let ctx;
  try {
    ctx = await assembleUnderstandContext(db, userId, row.id, {
      detail: { ...detail, row: claimedRow, state: claimedState },
    });
  } catch (e) {
    const message = (e instanceof Error ? e.message : '').trim() || '读取资料失败';
    await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      { type: 'fail', message: message.slice(0, 500) },
      'agent',
      { expectedRevision: claimedRev, fileOutputs: false },
    ).catch(() => undefined);
    throw new AgentError(message);
  }

  return {
    task_id: row.id,
    revision: claimedRev,
    request: claimedState.input,
    answer: claimedState.answer ?? '',
    already_assigned_steps: ctx.fixed ? claimedState.steps.map((s) => s.title) : null,
    already_assigned_step_asks: ctx.fixed
      ? claimedState.steps.filter((s) => s.kind === 'work' && s.ask.trim()).map((s) => ({ title: s.title, ask: s.ask }))
      : [],
    existing_projects: ctx.existingProjects,
    knowledge_categories: ctx.knowledgeCategories,
    own_sops: ctx.fixed
      ? []
      : ctx.mine.map((c) => ({
          id: c.id,
          title: c.title,
          status: c.type,
          purpose: c.when,
          version: c.version,
          steps: c.steps.map(({ id: _id, ...rest }) => ({ ...rest, detail: rest.detail.slice(0, DETAIL_SHOWN) })),
        })),
    reference_sops: ctx.fixed
      ? []
      : ctx.builtin.map((c) => ({
          id: c.id,
          title: c.title,
          purpose: c.when,
          steps: c.steps.map(({ id: _id, ...rest }) => ({ ...rest, detail: rest.detail.slice(0, DETAIL_SHOWN) })),
        })),
    own_skills: ctx.savedSkills.map((s) => ({ id: s.id, name: s.name, description: s.description.slice(0, 160) })),
    materials: ctx.visibleMaterials.map((m) => ({
      id: m.id,
      kind: m.kind,
      folder: m.category,
      title: m.title,
      opening: m.content.slice(0, 500),
    })),
    next_step: `${PROACTIVE_KB_RETRIEVAL_RULE}分析后调用 submit_task_understanding 提交理解与 SOP 选择（或调用 fail_task_work 释放锁）。提交后仍由机主在工作台确认。`,
  };
}

export interface SubmitUnderstandingInput {
  taskId: string;
  revision: number;
  title: string;
  goal: string;
  known: string[];
  deliverables: string[];
  playbook?: string | null;
  adapt?: boolean;
  execution_mode?: 'sop' | 'skill';
  sop_title?: string;
  sop_why?: string;
  proposed_skills?: { name: string; description?: string; content?: string; step_titles?: string[]; reason?: string }[];
  steps?: (Omit<WorkflowStep, 'id'> & { skill_ids?: string[] | undefined })[];
  material_ids?: string[];
  question?: string | null;
  question_why?: string;
  options?: string[];
  more_questions?: string[];
  project?: string;
  priority?: (typeof PRIORITIES)[number];
  horizon?: (typeof HORIZONS)[number];
  known_basis?: { i: number; from: 'material' | 'said' | 'guess'; material_ids?: string[] }[];
  ask_checks?: { step_title: string; status: 'satisfied' | 'partial' | 'missing'; basis?: string; missing?: string }[];
}

export async function agentSubmitUnderstanding({ db, userId }: Caller, input: SubmitUnderstandingInput) {
  const { row, state, detail } = await loadTaskForAgent(db, userId, input.taskId, input.revision);
  if (state.working !== 'understand' || !needsUnderstanding(state)) {
    agentFail('这件事还没有认领理解，或已经完成理解');
  }

  let ctx;
  let ms;
  try {
    [ctx, ms] = await Promise.all([
      assembleUnderstandContext(db, userId, row.id, { detail }),
      db.from('workbench_materials').select('id,kind,title').is('deleted_at' as never, null).limit(500),
    ]);
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '读取资料失败');
  }
  if (ms.error) agentFail('读取资料失败');

  const savedSkills = ctx.savedSkills;
  const skillById = ctx.skillById;
  const fixed = ctx.fixed;
  const candidates = ctx.candidates;

  const draftSteps: DraftStep[] = (input.steps ?? []).map((s) => {
    const byIds = (s.skill_ids ?? []).map((sid) => skillById.get(sid)).filter((x): x is SkillRef => !!x);
    const mergedSkills = stepSkillsOf({ skill: s.skill, skills: [...(s.skills ?? []), ...byIds] }).slice(0, 6);
    return {
      title: s.title,
      detail: s.detail,
      ...(s.goal !== undefined ? { goal: s.goal } : {}),
      ...(s.acceptance !== undefined ? { acceptance: s.acceptance } : {}),
      ...(s.executionStyle !== undefined ? { executionStyle: s.executionStyle } : {}),
      kind: s.kind,
      requiresConfirmation: s.requiresConfirmation,
      pauseOnQuestion: !!s.pauseOnQuestion,
      needs: s.needs ?? [],
      ask: s.ask ?? '',
      output: s.output ?? '文档',
      outputName: s.outputName ?? '',
      outputPath: cleanCategory(s.outputPath ?? ''),
      skill: mergedSkills[0] ?? null,
      ...(mergedSkills.length ? { skills: mergedSkills } : {}),
      ...(s.executor !== undefined ? { executor: s.executor } : {}),
    };
  });

  const pick = {
    playbook: input.playbook ?? null,
    adapt: !!input.adapt,
    sop_why: input.sop_why ?? '',
    steps: draftSteps,
  };
  if (!fixed) {
    const problem = checkPick(pick, candidates, { keepOwn: true });
    if (problem.hard) agentFail(problem.hard);
  }
  const settled = settleSop(pick, candidates, { keepOwn: true });
  const { chosen, adapted } = settled;
  if (!fixed && !chosen && !draftSteps.length) {
    agentFail('没有选择现有 SOP 时，必须在 steps 里拟出至少 1 个步骤');
  }

  const materialRows = ms.data ?? [];
  const validIds = new Set(materialRows.map((m) => m.id));
  const titleOf = new Map(materialRows.map((m) => [m.id, m.title]));
  const known = input.known.slice(0, 30).map((x) => x.slice(0, 500));
  const basisList = input.known_basis ?? [];
  const refs = Object.fromEntries(
    known.flatMap((line, i) => {
      const b = basisList.find((x) => x.i === i + 1);
      if (!b) return [];
      const sources =
        b.from === 'material'
          ? [...new Set(b.material_ids ?? [])]
              .filter((x) => titleOf.has(x))
              .slice(0, 10)
              .map((x) => ({ id: x, title: (titleOf.get(x) ?? '').slice(0, 200) }))
          : [];
      return [[line, { from: b.from === 'material' && !sources.length ? ('guess' as const) : b.from, sources }]];
    }),
  );

  const finalSteps = fixed
    ? state.steps
    : chosen
      ? adapted
        ? withStepIds(settled.steps.slice(0, 20), 's')
        : chosen.steps
      : withStepIds(draftSteps.slice(0, 6), 't');
  const satisfiedAsks = resolveAskChecks(finalSteps, input.ask_checks ?? []);
  const generalizedNewTitle = generalizeSopName((input.sop_title ?? '').trim() || input.title.trim()).suggested;
  const isDirectSkillMode = !fixed && !chosen && input.execution_mode === 'skill';
  const skillProposals = (input.proposed_skills ?? [])
    .map((psItem, idx) => {
      const cleanName = generalizeSopName(psItem.name).suggested.slice(0, 120);
      if (!cleanName || savedSkills.some((s) => s.name.trim().toLowerCase() === cleanName.toLowerCase())) return null;
      const stepTitles = psItem.step_titles ?? [];
      const stepIds = finalSteps
        .filter(
          (st) =>
            st.kind === 'work' &&
            stepTitles.some((t) => {
              const clean = t.trim();
              return clean.length > 0 && (st.title.includes(clean) || clean.includes(st.title));
            }),
        )
        .map((st) => st.id);
      const firstWork = finalSteps.find((st) => st.kind === 'work');
      return {
        id: `sp-${idx + 1}`,
        name: cleanName,
        description: (psItem.description ?? '').trim().slice(0, 300),
        content: ((psItem.content ?? '').trim() || `# ${cleanName}\n\n${(psItem.description ?? '').trim()}`).slice(0, 12000),
        stepIds: stepIds.length ? stepIds : firstWork ? [firstWork.id] : [],
        reason: (psItem.reason ?? '').trim().slice(0, 400),
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .slice(0, 6);

  const engineLabel = await resolveAntigravityEngineLabel(db);
  const payload: UnderstoodPayload = {
    ...(Object.keys(refs).length ? { refs } : {}),
    engineLabel,
    goal: input.goal.slice(0, 5000),
    materials: known,
    deliverables: input.deliverables.slice(0, 30).map((x) => x.slice(0, 500)),
    question: input.question ? input.question.slice(0, 500) : null,
    questionWhy: (input.question_why ?? '').slice(0, 500),
    options: (input.options ?? []).slice(0, 4).map((x) => x.slice(0, 200)),
    ...(input.question && input.more_questions?.length
      ? { more: input.more_questions.map((x) => x.trim().slice(0, 500)).filter(Boolean).slice(0, MAX_MORE_QUESTIONS) }
      : {}),
    materialIds: [
      ...new Set([
        ...state.materialIds.filter((x) => validIds.has(x)),
        ...materialRows.filter((m) => m.kind === 'business').map((m) => m.id),
        ...(input.material_ids ?? []).filter((x) => validIds.has(x)),
      ]),
    ].slice(0, 100),
    basis: fixed
      ? `用业务 SOP「${state.playbookTitle}」第 ${state.playbookVersion} 版`
      : chosen
        ? `${chosen.basis}${adapted ? '，AI 按这件事增改了步骤，等你核对' : ''}`
        : isDirectSkillMode
          ? '这是一次单点专业任务，可直接按通用 Skill 执行，无需另建业务 SOP'
          : '这件事还没有你审定过的 SOP，这几步是 AI 新拟的，等你核对',
    ...(fixed
      ? {}
      : chosen
        ? {
            steps: finalSteps,
            playbookId: chosen.uuid,
            playbookVersion: chosen.version,
            playbookTitle: chosen.title,
            sopSource: chosen.uuid ? ('own' as const) : ('reference' as const),
            sopDirty: adapted && !!chosen.uuid,
            sopWhy: settled.why.slice(0, 500),
          }
        : {
            steps: finalSteps,
            playbookId: null,
            playbookVersion: 1,
            playbookTitle: generalizedNewTitle,
            sopSource: isDirectSkillMode ? ('skill' as const) : ('new' as const),
            sopDirty: false,
            sopWhy: (input.sop_why ?? '').slice(0, 500),
          }),
    ...(Object.keys(satisfiedAsks).length ? { satisfiedAsks } : {}),
    ...(skillProposals.length ? { skillProposals } : {}),
  };

  let next: TaskState;
  let savedRev: number;
  try {
    const committed = await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      { type: 'understood', payload },
      'agent',
      { expectedRevision: row.revision, fileOutputs: false },
    );
    next = committed.state;
    savedRev = committed.revision;
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '提交理解失败');
  }

  const title = input.title.trim().slice(0, 40) || row.title;
  const placed = row.project
    ? {}
    : {
        project: cleanProject(input.project ?? ''),
        priority: input.priority ?? 'medium',
        horizon: input.horizon ?? 'short',
      };
  await updateTaskSummaryColumns(db, row.id, { title, ...placed }).catch(() => undefined);

  try {
    const { syncBridgeJobOnUnderstandSettled } = await import('./bridge.server');
    await syncBridgeJobOnUnderstandSettled({ db, userId }, { taskId: row.id, outcome: 'done', summary: input.goal || title });
  } catch {
    /* 同步外部会话状态失败不影响理解提交 */
  }

  return {
    task_id: row.id,
    revision: savedRev,
    title,
    status: next.status,
    waiting_for: waitingFor(next),
    sop: next.playbookTitle || '',
    sop_source: next.sopSource,
    steps: next.steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
  };
}

export async function agentClaimStep({ db, userId }: Caller, input: { taskId: string; revision: number }) {
  const { row, state, detail } = await loadTaskForAgent(db, userId, input.taskId, input.revision);
  if (state.status !== 'running') agentFail('这件事还没开始或正在等机主确认，现在不能认领步骤');
  if (state.paused) agentFail('这件事已暂停，等机主在工作台点继续');
  if (state.working !== null) agentFail(`步骤「${state.working}」正在处理中，请不要重复认领`);

  let curState = state;
  let curRev = row.revision;
  let step = pendingWork(curState);

  if (!step) {
    const nextUndone = curState.steps.find((x) => x.status !== 'done');
    if (!nextUndone) {
      const preview = applyAction(curState, { type: 'tick' });
      if (preview.decisions.length > curState.decisions.length) {
        try {
          await applyEngineActionWithMeta(db, userId, row.id, { type: 'tick' }, 'agent', {
            expectedRevision: curRev,
            fileOutputs: true,
          });
        } catch (e) {
          throw new AgentError(e instanceof Error ? e.message : '推进任务收尾失败');
        }
        agentFail('所有步骤已完成，只差机主在工作台确认收尾');
      }
      agentFail('没有需要执行的步骤');
    }
    if (nextUndone.status === 'todo') {
      if ((RISKY_KINDS as readonly string[]).includes(nextUndone.kind)) {
        agentFail('这一步涉及对外发布、联系客户或花钱，只能由机主本人处理');
      }
      const preview = applyAction(curState, { type: 'tick' });
      const previewPending = pendingWork(preview);
      if (!previewPending) {
        if (preview.decisions.some((d) => !d.resolved && d.kind === 'input')) {
          agentFail('这一步开始前需要机主先补充信息，请等待机主在工作台处理');
        }
        if ((RISKY_KINDS as readonly string[]).includes(nextUndone.kind)) {
          agentFail('这一步涉及对外发布、联系客户或花钱，只能由机主本人处理');
        }
        agentFail('现在没有需要外部 Agent 执行的步骤');
      }
      let ticked;
      try {
        ticked = await applyEngineActionWithMeta(db, userId, row.id, { type: 'tick' }, 'agent', {
          expectedRevision: curRev,
          fileOutputs: true,
        });
      } catch (e) {
        throw new AgentError(e instanceof Error ? e.message : '推进任务步骤失败');
      }
      const maybePending = pendingWork(ticked.state);
      if (!maybePending) {
        if (ticked.state.decisions.some((d) => !d.resolved && d.kind === 'input')) {
          agentFail('这一步开始前需要机主先补充信息，请等待机主在工作台处理');
        }
        if ((RISKY_KINDS as readonly string[]).includes(nextUndone.kind)) {
          agentFail('这一步涉及对外发布、联系客户或花钱，只能由机主本人处理');
        }
        agentFail('现在没有需要外部 Agent 执行的步骤');
      }
      curRev = ticked.revision;
      curState = ticked.state;
      step = maybePending;
    } else if ((RISKY_KINDS as readonly string[]).includes(nextUndone.kind)) {
      agentFail('这一步涉及对外发布、联系客户或花钱，只能由机主本人处理');
    } else {
      agentFail('现在没有需要外部 Agent 执行的步骤');
    }
  }

  let claimedRev: number;
  let claimedState: TaskState;
  let claimedRow = row;
  try {
    const claimed = await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      { type: 'claim', target: step.id },
      'agent',
      { expectedRevision: curRev, fileOutputs: false },
    );
    claimedRev = claimed.revision;
    claimedState = claimed.state;
    claimedRow = claimed.row;
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '现在不能认领这一步');
  }

  let ctx;
  try {
    ctx = await assembleStepContext(db, userId, row.id, step.id, {
      detail: { ...detail, row: claimedRow, state: claimedState },
      runTools: false,
      recordPreferenceUse: true,
      onMissingLocalSkill: 'skip',
    });
  } catch (e) {
    const message = (e instanceof Error ? e.message : '').trim() || '读取资料失败';
    await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      { type: 'fail', message: message.slice(0, 500) },
      'agent',
      { expectedRevision: claimedRev, fileOutputs: false },
    ).catch(() => undefined);
    throw new AgentError(message);
  }

  const skillInfo = ctx.loadedSkills[0] ?? null;
  return {
    task_id: row.id,
    revision: claimedRev,
    step: {
      id: step.id,
      title: step.title,
      detail: step.detail,
      goal: effectiveStepGoal(step),
      ...(step.acceptance?.length ? { acceptance: step.acceptance } : {}),
      execution_style: effectiveExecutionStyle(step),
      kind: step.kind,
      output: step.output,
      output_name: step.outputName,
      output_folder: step.outputPath,
      needs_owner_confirmation: step.requiresConfirmation,
      pause_on_question: step.pauseOnQuestion,
      step_tools: step.tools ?? [],
    },
    request: claimedState.input,
    goal: claimedState.understanding.goal,
    deliverables: claimedState.understanding.deliverables,
    supplements: ctx.scopedSupplements,
    steps_overview: claimedState.steps.map((s, i) => ({
      index: i + 1,
      id: s.id,
      title: s.title,
      status: s.id === step!.id ? 'doing' : s.status,
    })),
    ...(skillInfo ? { skill: skillInfo } : {}),
    ...(ctx.loadedSkills.length > 0 ? { skills: ctx.loadedSkills } : {}),
    previous_outputs: ctx.previousOutputs.map((o) => ({
      step_id: o.step_id,
      title: o.title,
      content: o.content,
      ...o.edits,
    })),
    previously_asked_questions: previouslyAskedQuestions(claimedState, step!.id),
    held_questions_to_ask: ctx.heldQuestions,
    past_answers: ctx.answered.map((a) => ({ question: a.asked, answer: a.said })),
    active_preferences: ctx.activePrefs,
    rulings: ctx.rulings,
    materials: ctx.citedMaterials.map((m) => ({
      id: m.id,
      kind: KIND_LABEL[m.kind] ?? m.kind,
      title: m.title,
      content: m.content,
    })),
    missing_material_kinds: ctx.missingMaterialKinds,
    output_contract: {
      system_rules: STEP_SYSTEM_PROMPT,
      proactive_retrieval_rule: PROACTIVE_KB_RETRIEVAL_RULE,
      instructions: `${PROACTIVE_KB_RETRIEVAL_RULE}完成后调用 submit_step_output 交回成果（items 至少 1 条非空正文；materialIds 只能填上方 materials 里出现过的 id；若步骤需要配图/真实截图/脑图，可将压缩后的图片经 items[].images 直接挂卡，每张 data:image/jpeg|webp|png;base64,... 不超 110000 字符、单卡最多 9 张）；无法完成时调用 fail_task_work 释放锁。`,
    },
  };
}

export interface SubmitStepOutputInput {
  taskId: string;
  revision: number;
  stepId: string;
  title: string;
  summary: string;
  items: { title: string; body: string; materialIds?: string[] | undefined; images?: { name: string; dataUrl: string }[] | undefined }[];
  questions?: string[] | undefined;
  agentName?: string | undefined;
  connectorCalls?: { name: string; ok?: boolean | undefined; chars?: number | undefined }[] | undefined;
  bypassedPaths?: readonly string[] | undefined;
  selfCheckRounds?: number | undefined;
}

export async function agentSubmitStepOutput({ db, userId }: Caller, input: SubmitStepOutputInput) {
  const { row, state } = await loadTaskForAgent(db, userId, input.taskId, input.revision);
  const step = state.steps.find((x) => x.id === input.stepId);
  if (!step) agentFail('没找到这一步');
  if (state.working !== input.stepId) {
    agentFail(
      state.working
        ? `当前正在处理的是步骤「${state.working}」，不是「${input.stepId}」`
        : '请先调用 claim_task_step 认领这一步再交回成果',
    );
  }

  const ms = state.materialIds.length
    ? await db
        .from('workbench_materials')
        .select('id,kind,title,content')
        .is('deleted_at' as never, null)
        .in('id', state.materialIds)
    : { data: [], error: null };
  if (ms.error) agentFail('读取资料失败');
  const materialRows = [...(ms.data ?? [])];
  if ((step.needs as string[]).includes('business') && !materialRows.some((m) => m.kind === 'business')) {
    const bizRes = await db
      .from('workbench_materials')
      .select('id,kind,title,content')
      .eq('kind', 'business')
      .is('deleted_at' as never, null)
      .order('updated_at', { ascending: false })
      .limit(10);
    if (!bizRes.error && Array.isArray(bizRes.data)) {
      const seenIds = new Set(materialRows.map((m) => m.id));
      for (const b of bizRes.data) {
        if (b?.id && !seenIds.has(b.id)) {
          seenIds.add(b.id);
          materialRows.push(b);
        }
      }
    }
  }
  const { cited } = selectMaterialsForStep(materialRows, step, state.stepMaterials);

  const asked = previouslyAskedQuestions(state, step.id);
  const totalChars = input.items.reduce((n, it) => n + it.body.length, 0);
  const calls: ExternalCall[] = [
    {
      kind: 'agent',
      name: (input.agentName?.trim() || 'external-agent').slice(0, 120),
      at: new Date().toISOString(),
      ok: true,
      chars: totalChars,
    },
  ];
  for (const ref of stepSkillsOf(step)) {
    calls.push({ kind: 'skill', name: ref.name.slice(0, 120), at: new Date().toISOString(), ok: true, chars: 0 });
  }
  for (const cc of input.connectorCalls ?? []) {
    const cname = cc.name.trim().slice(0, 120);
    if (!cname) continue;
    calls.push({
      kind: 'connector',
      name: cname,
      at: new Date().toISOString(),
      ok: cc.ok ?? true,
      chars: Math.max(0, Math.floor(cc.chars ?? 0)),
    });
  }

  let payload: ReturnType<typeof validateAndBuildStepOutput>;
  try {
    payload = validateAndBuildStepOutput({
      stepId: step.id,
      fallbackTitle: step.title,
      title: input.title,
      summary: input.summary,
      items: input.items,
      questions: input.questions ?? [],
      previouslyAsked: asked,
      allowedMaterials: cited,
      calls,
    });
  } catch (e) {
    if (e instanceof StepOutputValidationError) throw new AgentError(e.message);
    throw e;
  }

  const bypassedPaths = (input.bypassedPaths ?? [])
    .map((p) => p.trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 8);
  const selfCheckRounds =
    typeof input.selfCheckRounds === 'number' && Number.isFinite(input.selfCheckRounds)
      ? Math.min(5, Math.max(0, Math.floor(input.selfCheckRounds)))
      : 0;
  const heldQuestionsCount = state.outputs.filter((o) => o.held).reduce((n, o) => n + o.questions.length, 0);
  const qualityAudit = auditStepOutputQuality(payload.items, payload.questions, {
    outputKind: step.output,
    previouslyAskedCount: asked.length + heldQuestionsCount,
    ...(step.acceptance?.length ? { acceptanceRubric: step.acceptance } : {}),
  });

  const engineLabel = await resolveAntigravityEngineLabel(db);
  let settled: Record<string, Settled> = {};
  if (payload.questions.length) {
    try {
      const { gateQuestions } = await import('./remarks.server');
      settled = await gateQuestions(
        db,
        payload.questions,
        cited.map((m) => ({ id: m.id, title: m.title, content: m.content })),
        userId,
      );
    } catch {
      /* 提问核对失败不影响外部 Agent 产出入库 */
    }
  }

  let next: TaskState;
  let savedRev: number;
  try {
    const committed = await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      {
        type: 'output',
        payload: {
          ...payload,
          engineLabel,
          ...(Object.keys(settled).length ? { settled } : {}),
        },
      },
      'agent',
      { expectedRevision: row.revision, fileOutputs: true },
    );
    next = committed.state;
    savedRev = committed.revision;

    try {
      const { syncBridgeJobOnStepSettled } = await import('./bridge.server');
      await syncBridgeJobOnStepSettled(
        { db, userId },
        { taskId: row.id, stepId: step.id, outcome: 'done', summary: input.summary || input.title },
      );
    } catch {
      /* 同步跨设备状态失败不影响产出入库 */
    }
    const pendingDecision = next.decisions.find((d) => !d.resolved);
    if (next.status === 'waiting' || pendingDecision) {
      const hasUnansweredAsk = pendingDecision?.kind === 'input';
      try {
        const { enqueueOwnerNotification } = await import('./bridge.server');
        await enqueueOwnerNotification(db, userId, {
          kind: hasUnansweredAsk ? 'needs_input' : 'needs_review',
          taskId: row.id,
          stepId: step.id,
          taskTitle: row.title,
          stepTitle: step.title,
          summary: input.summary || input.title || pendingDecision?.title || '',
        });
      } catch {
        /* 主动通知入队失败绝不阻断步骤提交 */
      }
    } else if (next.status === 'done') {
      try {
        const { enqueueOwnerNotification } = await import('./bridge.server');
        await enqueueOwnerNotification(db, userId, {
          kind: 'task_done',
          taskId: row.id,
          stepId: step.id,
          taskTitle: row.title,
          stepTitle: step.title,
          summary: input.summary || input.title || '',
        });
      } catch {
        /* 主动通知入队失败绝不阻断步骤提交 */
      }
    }
    if (next.status === 'running' && !next.paused && !next.working) {
      void triggerServerTaskProgression({ db, userId }, row.id, { allowBuiltinBackground: true });
    }
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '交回步骤产出失败');
  }

  const savedOut = next.outputs.find((o) => o.stepId === step.id);
  if (bypassedPaths.length > 0) {
    recordMetricEvent('ai_path_bypass', { route: 'mcp:submit_step_output' });
  }
  if (selfCheckRounds > 0) {
    recordMetricEvent('ai_self_check_retry', { route: 'mcp:submit_step_output' });
  }
  if (qualityAudit.falseBlockerQuestions.length > 0) {
    recordMetricEvent('ai_false_blocker', { route: 'mcp:submit_step_output' });
    log('warn', 'ai.false_blocker_question', {
      taskId: row.id,
      stepId: step.id,
      count: qualityAudit.falseBlockerQuestions.length,
    });
  }
  return {
    task_id: row.id,
    revision: savedRev,
    step_id: step.id,
    status: next.status,
    waiting_for: waitingFor(next),
    held: !!savedOut?.held,
    needs_owner_confirmation: next.status === 'waiting',
    items_count: savedOut?.items.length ?? 0,
    questions: savedOut?.questions ?? [],
    autonomy: {
      bypassedPaths,
      selfCheckRounds,
      rubricUncovered: qualityAudit.rubricUncovered,
      falseBlockerQuestions: qualityAudit.falseBlockerQuestions,
    },
  };
}

export interface FailTaskWorkInput {
  taskId: string;
  revision: number;
  message: string;
  blockerTier?: BlockerTier | undefined;
  attemptedPaths?: readonly string[] | undefined;
}

export async function agentFailTaskWork(
  { db, userId }: Caller,
  input: FailTaskWorkInput,
) {
  const { row, state } = await loadTaskForAgent(db, userId, input.taskId, input.revision);
  if (state.working === null) agentFail('当前没有进行中的认领步骤或理解，不需要释放');
  const stepId = state.working;

  const attemptedPaths = (input.attemptedPaths ?? [])
    .map((p) => p.trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 8);
  const decision = classifyBlockerReport({
    message: input.message,
    blockerTier: input.blockerTier,
    attemptedPaths,
  });

  if (decision.isFalseBlocker) {
    recordMetricEvent('ai_false_blocker', { route: 'mcp:fail_task_work' });
    log('warn', 'mcp.false_blocker', {
      taskId: row.id,
      stepId: stepId || '',
      tier: decision.tier,
      attemptedCount: attemptedPaths.length,
      allowPause: decision.allowPause,
    });
  }

  if (!decision.allowPause) {
    agentFail(
      `已拦截 ${decision.tier} 假阻塞（任务锁保持认领状态，未暂停）：${decision.reason}。${decision.bypassSuggestion}`,
    );
  }

  let committed;
  try {
    committed = await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      { type: 'fail', message: input.message.trim().slice(0, 500) || '外部 Agent 未完成这一步' },
      'agent',
      { expectedRevision: row.revision, fileOutputs: false },
    );
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '释放任务锁失败');
  }
  const next = committed.state;
  const savedRev = committed.revision;
  if (stepId) {
    try {
      const { syncBridgeJobOnStepSettled, syncBridgeJobOnUnderstandSettled } = await import('./bridge.server');
      if (stepId === 'understand') {
        await syncBridgeJobOnUnderstandSettled({ db, userId }, { taskId: row.id, outcome: 'failed', summary: input.message });
      } else {
        await syncBridgeJobOnStepSettled({ db, userId }, { taskId: row.id, stepId, outcome: 'failed', summary: input.message });
      }
    } catch {
      /* ignore */
    }
  }
  try {
    const { enqueueOwnerNotification } = await import('./bridge.server');
    const failedStep = stepId && stepId !== 'understand' ? next.steps.find((s) => s.id === stepId) : null;
    await enqueueOwnerNotification(db, userId, {
      kind: 'step_failed',
      taskId: row.id,
      stepId: stepId || '',
      taskTitle: row.title,
      stepTitle: stepId === 'understand' ? '对齐理解与挑选 SOP' : (failedStep?.title ?? ''),
      error: input.message.trim().slice(0, 500) || '外部 Agent 未完成这一步',
    });
  } catch {
    /* 主动通知入队失败绝不阻断任务锁释放 */
  }
  return {
    task_id: row.id,
    revision: savedRev,
    status: next.status,
    paused: next.paused,
    waiting_for: waitingFor(next),
    attempted_paths_count: attemptedPaths.length,
    triage: decision,
  };
}

export async function agentUpdateDraftItem(
  { db, userId }: Caller,
  input: {
    taskId: string;
    revision: number;
    stepId: string;
    itemId: string;
    body: string;
    title?: string;
    images?: { name: string; dataUrl: string }[];
  },
) {
  const { row } = await loadTaskForAgent(db, userId, input.taskId, input.revision);
  const engineLabel = await resolveAntigravityEngineLabel(db);
  let next: TaskState;
  let savedRev: number;
  try {
    const committed = await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      {
        type: 'editItem',
        stepId: input.stepId,
        itemId: input.itemId,
        body: input.body.slice(0, 60000),
        engineLabel,
        ...(input.title?.trim() ? { title: input.title.trim().slice(0, 300) } : {}),
        ...(input.images !== undefined ? { images: input.images } : {}),
      },
      'agent',
      { expectedRevision: row.revision, fileOutputs: false },
    );
    next = committed.state;
    savedRev = committed.revision;
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '修改草稿卡片失败');
  }
  try {
    const { syncBridgeJobOnReviseSettled } = await import('./bridge.server');
    await syncBridgeJobOnReviseSettled(
      { db, userId },
      { taskId: row.id, stepId: input.stepId, outcome: 'done', summary: input.body.slice(0, 240) },
    );
  } catch {
    /* 同步外部会话状态失败不影响草稿保存 */
  }
  return {
    task_id: row.id,
    revision: savedRev,
    step_id: input.stepId,
    item_id: input.itemId,
    status: next.status,
  };
}

export async function agentAttachTaskContext(
  { db, userId }: Caller,
  input: { taskId: string; revision: number; materialIds?: string[]; note?: string },
) {
  const { row } = await loadTaskForAgent(db, userId, input.taskId, input.revision);
  const rawIds = [...new Set((input.materialIds ?? []).map(validUuid))];
  let validIds: string[] = [];
  if (rawIds.length) {
    const ms = await db.from('workbench_materials').select('id').is('deleted_at' as never, null).in('id', rawIds);
    if (ms.error) agentFail('核对资料失败');
    validIds = (ms.data ?? []).map((m) => m.id);
    if (!validIds.length) agentFail('提供的资料编号在知识库里不存在或已在回收站');
  }
  const note = (input.note ?? '').trim().slice(0, 2000);
  if (!validIds.length && !note) agentFail('请至少提供要挂载的资料编号或补充说明');

  try {
    const committed = await applyEngineActionWithMeta(
      db,
      userId,
      row.id,
      { type: 'attach', ids: validIds, note },
      'agent',
      { expectedRevision: row.revision, fileOutputs: false },
    );
    if (!committed.changed) {
      return { task_id: row.id, revision: row.revision, attached_materials: 0, note_added: false };
    }
    return {
      task_id: row.id,
      revision: committed.revision,
      attached_materials: validIds.length,
      note_added: !!note,
    };
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '现在不能补充资料');
  }
}

// Re-export type constants for tool definitions
export { MATERIAL_KINDS, OUTPUT_KINDS };
