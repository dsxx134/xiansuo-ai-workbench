// 外部 Agent 参与任务理解与步骤执行的后端逻辑（AX 第二版）：
// 认领/交回均与内部 AI 共用同一状态机（workbench-engine）和共用产出校验器（step-output-validator），
// 绝不替机主确认理解、确认步骤、发布、联系客户或花钱。
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database } from '@/integrations/supabase/types';
import { AgentError, agentFail, asJson, validUuid, waitingFor } from './agent-errors';
import { BUILTIN_PLAYBOOKS, builtinId } from './builtin-playbooks';
import type { Caller } from './caller.server';
import { serverAuthMode } from './hosting';
import { rulingsFor } from './knowledge-conflict';
import { PRESET_CATEGORIES, cleanCategory } from './knowledge';
import { log } from './log.server';
import { activeMemoriesForRun } from './memory-preferences';
import { kbShape } from './settings-shape';
import { isSavedSkill, truncateSkill, type ExternalCall, type SkillRef } from './skills';
import { generalizeSopName, stepSkillsOf } from './sop-skill';
import { DETAIL_SHOWN, checkPick, settleSop, type DraftStep } from './sop-match';
import { StepOutputValidationError, validateAndBuildStepOutput } from './step-output-validator';
import { HORIZONS, PRIORITIES, cleanProject } from './task-tree';
import { recordUse } from './tuning';
import { STEP_SYSTEM_PROMPT, fileOutputs, withClient } from './workbench-ai.server';
import {
  MATERIAL_KINDS,
  MAX_MORE_QUESTIONS,
  OUTPUT_KINDS,
  RISKY_KINDS,
  applyAction,
  needsUnderstanding,
  normalizeSteps,
  pendingWork,
  resolveAskChecks,
  resultsFor,
  scopeSupplements,
  stepSchema,
  upgradeState,
  type TaskAction,
  type TaskState,
  type UnderstoodPayload,
  type WorkflowStep,
} from './workbench-engine';

type Db = SupabaseClient<Database>;

const KIND_LABEL: Record<string, string> = { business: '老板自己的业务资料', client: '客户资料', knowledge: '知识库文件' };

const humanEdits = (o: TaskState['outputs'][number]) => {
  if (o.held) return { 说明: '这份是先占位做出来的，老板还没看过；【待补充】的地方依然没有答案，不要当成已确认的事实' };
  const edits = o.items
    .filter((it) => it.original !== undefined)
    .map((it) => ({ 名称: it.title, AI原稿: (it.original ?? '').slice(0, 3000), 老板改定: it.body.slice(0, 3000) }));
  return edits.length
    ? { 老板改动过的地方: edits, 其余各条: '老板看过，没有改动' }
    : { 老板改动过的地方: [], 说明: '老板看过并确认了这份成果，一条都没有改；上面的正文就是最终版本' };
};

async function loadTask(db: Db, taskId: string, revision: number) {
  const r = await db.from('workbench_tasks').select('*').eq('id', validUuid(taskId)).maybeSingle();
  if (r.error) agentFail('读取任务失败');
  if (!r.data) agentFail('没找到这件事');
  if (r.data.revision !== revision) agentFail('这件事已在其他页面变化，请先用 get_task 获取最新 revision');
  const state = upgradeState(r.data.state);
  if (state.sample) agentFail('示例任务只供演示，外部 Agent 不能修改');
  return { row: r.data, state };
}

async function saveState(db: Db, id: string, revision: number, state: TaskState, action: TaskAction['type'], results: unknown[] = []): Promise<number> {
  const r = await db.rpc('apply_workbench_task', {
    p_id: id,
    p_revision: revision,
    p_state: asJson(state),
    p_action: action,
    p_results: asJson(results),
  });
  if (r.error) throw new AgentError(r.error.message || '保存任务状态失败，请先刷新任务');
  return r.data;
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

async function loadSopCandidates(db: Db) {
  const [pb, vs] = await Promise.all([
    db.from('workbench_playbooks').select('id,title,current_version,status,purpose').order('created_at', { ascending: false }).limit(50),
    db.from('workbench_versions').select('playbook_id,version,steps').order('version', { ascending: false }).limit(200),
  ]);
  if (pb.error || vs.error) agentFail('读取 SOP 失败');
  const mine = (pb.data ?? []).flatMap((p) => {
    const v = (vs.data ?? []).find((x) => x.playbook_id === p.id && x.version === p.current_version);
    const steps = stepSchema.array().safeParse(v?.steps);
    return steps.success && steps.data.length
      ? [{
          id: p.id,
          uuid: p.id as string | null,
          title: p.title,
          version: p.current_version,
          when: p.purpose,
          type: p.status === 'fixed' ? '已固化' : '试跑中',
          steps: steps.data,
          basis: `用你的业务 SOP「${p.title}」第 ${p.current_version} 版（${p.status === 'fixed' ? '已固化' : '试跑中'}）`,
        }]
      : [];
  });
  const builtin = BUILTIN_PLAYBOOKS.map((p) => ({
    id: builtinId(p.key),
    uuid: null as string | null,
    title: p.title,
    version: 1,
    when: p.when,
    type: '参考草稿',
    steps: p.steps,
    basis: `参考草稿「${p.title}」（还没经你审定，这次先照它试做）`,
  }));
  return { mine, builtin, candidates: [...mine, ...builtin] };
}

export async function agentClaimUnderstanding({ db }: Caller, input: { taskId: string; revision: number }) {
  const { row, state } = await loadTask(db, input.taskId, input.revision);
  if (!needsUnderstanding(state)) agentFail('这件事现在不需要重新理解');
  let claimed: TaskState;
  let newRev: number;
  try {
    claimed = applyAction(state, { type: 'claim', target: 'understand' });
    newRev = await saveState(db, row.id, row.revision, claimed, 'claim');
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '现在不能认领理解');
  }

  const [{ mine, builtin }, ms, ps, sk] = await Promise.all([
    loadSopCandidates(db),
    db.from('workbench_materials').select('id,kind,category,title,content').is('deleted_at' as never, null).order('created_at', { ascending: false }).limit(200),
    db.from('workbench_tasks').select('project').neq('project', '').limit(500),
    db.from('workbench_skills').select('id,name,description').order('updated_at', { ascending: false }).limit(80),
  ]);
  if (ms.error || ps.error || sk.error) agentFail('读取资料失败');

  const fixed = state.steps.length > 0;
  return {
    task_id: row.id,
    revision: newRev,
    request: state.input,
    answer: state.answer ?? '',
    already_assigned_steps: fixed ? state.steps.map((s) => s.title) : null,
    already_assigned_step_asks: fixed ? state.steps.filter((s) => s.kind === 'work' && s.ask.trim()).map((s) => ({ title: s.title, ask: s.ask })) : [],
    existing_projects: [...new Set((ps.data ?? []).map((x) => x.project))].slice(0, 40),
    knowledge_categories: [...new Set([...PRESET_CATEGORIES, ...(ms.data ?? []).map((m) => m.category).filter(Boolean)])].slice(0, 80),
    own_sops: fixed ? [] : mine.map((c) => ({ id: c.id, title: c.title, status: c.type, purpose: c.when, version: c.version, steps: c.steps.map(({ id: _id, ...rest }) => ({ ...rest, detail: rest.detail.slice(0, DETAIL_SHOWN) })) })),
    reference_sops: fixed ? [] : builtin.map((c) => ({ id: c.id, title: c.title, purpose: c.when, steps: c.steps.map(({ id: _id, ...rest }) => ({ ...rest, detail: rest.detail.slice(0, DETAIL_SHOWN) })) })),
    own_skills: (sk.data ?? []).map((s) => ({ id: s.id, name: s.name, description: (s.description ?? '').slice(0, 160) })),
    materials: (ms.data ?? []).map((m) => ({
      id: m.id,
      kind: m.kind,
      folder: m.category,
      title: m.title,
      opening: m.content.slice(0, 500),
    })),
    next_step: '分析后调用 submit_task_understanding 提交理解与 SOP 选择（或调用 fail_task_work 释放锁）。提交后仍由机主在工作台确认。',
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
  const { row, state } = await loadTask(db, input.taskId, input.revision);
  if (state.working !== 'understand' || !needsUnderstanding(state)) {
    agentFail('这件事还没有认领理解，或已经完成理解');
  }
  const [{ candidates }, ms, sk] = await Promise.all([
    loadSopCandidates(db),
    db.from('workbench_materials').select('id,kind,title').is('deleted_at' as never, null).limit(500),
    db.from('workbench_skills').select('id,name').limit(200),
  ]);
  if (ms.error || sk.error) agentFail('读取资料失败');
  const savedSkills = sk.data ?? [];
  const skillById = new Map<string, SkillRef>(savedSkills.map((s) => [s.id, { id: s.id, name: s.name }]));

  const fixed = state.steps.length > 0;
  const draftSteps: DraftStep[] = (input.steps ?? []).map((s) => {
    const byIds = (s.skill_ids ?? []).map((sid) => skillById.get(sid)).filter((x): x is SkillRef => !!x);
    const mergedSkills = stepSkillsOf({ skill: s.skill, skills: [...(s.skills ?? []), ...byIds] }).slice(0, 6);
    return {
      title: s.title,
      detail: s.detail,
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
      const sources = b.from === 'material'
        ? [...new Set(b.material_ids ?? [])].filter((x) => titleOf.has(x)).slice(0, 10).map((x) => ({ id: x, title: (titleOf.get(x) ?? '').slice(0, 200) }))
        : [];
      return [[line, { from: b.from === 'material' && !sources.length ? ('guess' as const) : b.from, sources }]];
    }),
  );

  const finalSteps = fixed
    ? state.steps
    : chosen
      ? (adapted ? withStepIds(settled.steps.slice(0, 20), 's') : chosen.steps)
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
        .filter((st) => st.kind === 'work' && stepTitles.some((t) => {
          const clean = t.trim();
          return clean.length > 0 && (st.title.includes(clean) || clean.includes(st.title));
        }))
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

  const payload: UnderstoodPayload = {
    ...(Object.keys(refs).length ? { refs } : {}),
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
    next = applyAction(state, { type: 'understood', payload });
    savedRev = await saveState(db, row.id, row.revision, next, 'understood');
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
  await db.from('workbench_tasks').update({ title, ...placed }).eq('id', row.id);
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

function selectMaterialsForStep(
  all: { id: string; title: string; kind: string; content: string }[],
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

export async function agentClaimStep({ db }: Caller, input: { taskId: string; revision: number }) {
  const { row, state } = await loadTask(db, input.taskId, input.revision);
  if (state.status !== 'running') agentFail('这件事还没开始或正在等机主确认，现在不能认领步骤');
  if (state.paused) agentFail('这件事已暂停，等机主在工作台点继续');
  if (state.working !== null) agentFail(`步骤「${state.working}」正在处理中，请不要重复认领`);

  let curState = state;
  let curRev = row.revision;
  let step = pendingWork(curState);

  if (!step) {
    const nextUndone = curState.steps.find((x) => x.status !== 'done');
    if (!nextUndone) {
      const ticked = applyAction(curState, { type: 'tick' });
      if (ticked.decisions.length > curState.decisions.length) {
        await saveState(db, row.id, curRev, ticked, 'tick');
        agentFail('所有步骤已完成，只差机主在工作台确认收尾');
      }
      agentFail('没有需要执行的步骤');
    }
    if (nextUndone.status === 'todo') {
      const ticked = applyAction(curState, { type: 'tick' });
      const maybePending = pendingWork(ticked);
      if (!maybePending) {
        if (ticked.decisions.some((d) => !d.resolved && d.kind === 'input')) {
          agentFail('这一步开始前需要机主先补充信息，请等待机主在工作台处理');
        }
        if ((RISKY_KINDS as readonly string[]).includes(nextUndone.kind)) {
          agentFail('这一步涉及对外发布、联系客户或花钱，只能由机主本人处理');
        }
        agentFail('现在没有需要外部 Agent 执行的步骤');
      }
      curRev = await saveState(db, row.id, curRev, ticked, 'tick');
      curState = ticked;
      step = maybePending;
    } else if ((RISKY_KINDS as readonly string[]).includes(nextUndone.kind)) {
      agentFail('这一步涉及对外发布、联系客户或花钱，只能由机主本人处理');
    } else {
      agentFail('现在没有需要外部 Agent 执行的步骤');
    }
  }

  let claimed: TaskState;
  let claimedRev: number;
  try {
    claimed = applyAction(curState, { type: 'claim', target: step.id });
    claimedRev = await saveState(db, row.id, curRev, claimed, 'claim');
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '现在不能认领这一步');
  }

  const ms = curState.materialIds.length
    ? await db.from('workbench_materials').select('id,kind,category,title,content').is('deleted_at' as never, null).in('id', curState.materialIds)
    : { data: [], error: null };
  if (ms.error) agentFail('读取资料失败');
  const all = ms.data ?? [];
  const { cited } = selectMaterialsForStep(all, step, curState.stepMaterials);

  const kbRow = cited.length ? await db.from('workbench_settings').select('kb').maybeSingle() : { data: null };
  const rulings = rulingsFor(kbShape.parse(kbRow.data?.kb ?? {}).conflicts, cited.map((m) => m.id));
  const memRows = await db.from('workbench_memories').select('id,playbook_id,category,rule,status,enabled,used_in,evidence').in('status', ['confirmed', 'adopted']).eq('enabled', true).limit(40);
  const activePrefs = activeMemoriesForRun(memRows.data ?? [], curState.playbookId);

  const usedRows = (memRows.data ?? []).filter((m) => m.playbook_id === null || (curState.playbookId !== null && m.playbook_id === curState.playbookId)).slice(0, 20);
  if (usedRows.length) {
    const use = { taskId: row.id, taskTitle: row.title, stepId: step.id, stepTitle: step.title, at: new Date().toISOString() };
    void Promise.all(usedRows.map((m) => db.from('workbench_memories').update({ used_in: recordUse(m.used_in, use) } as never).eq('id', m.id)))
      .catch(() => log('warn', 'agent.memory_used_failed', { count: usedRows.length }));
  }

  const loadedSkills: { title: string; text: string }[] = [];
  const attachedSkills = stepSkillsOf(step);
  if (attachedSkills.length > 0) {
    let localDirs: string[] | null = null;
    for (const ref of attachedSkills) {
      if (isSavedSkill(ref)) {
        const sRow = await db.from('workbench_skills').select('name,content').eq('id', ref.id).maybeSingle();
        if (!sRow.data) agentFail(`这一步引用的 Skill「${ref.name}」已经不在了，请提醒机主在工作台更新`);
        loadedSkills.push({ title: sRow.data.name, text: truncateSkill(sRow.data.content).text });
      } else if (serverAuthMode() === 'local') {
        if (localDirs === null) {
          const st = await db.from('workbench_settings').select('kb').maybeSingle();
          localDirs = kbShape.parse(st.data?.kb ?? {}).skillDirs;
        }
        const { readSkill } = await import('./skills.server');
        loadedSkills.push(await readSkill(ref, localDirs));
      }
    }
  }
  const skillInfo = loadedSkills[0] ?? null;

  const { pastAnswers } = await import('./remarks.server');
  const answered = await pastAnswers(db, 20).catch(() => []);
  const asked = curState.outputs.filter((o) => o.stepId !== step.id).flatMap((o) => o.questions);
  const scoped = scopeSupplements(curState, step);

  return {
    task_id: row.id,
    revision: claimedRev,
    step: {
      id: step.id,
      title: step.title,
      detail: step.detail,
      kind: step.kind,
      output: step.output,
      output_name: step.outputName,
      output_folder: step.outputPath,
      needs_owner_confirmation: step.requiresConfirmation,
      pause_on_question: step.pauseOnQuestion,
      step_tools: step.tools ?? [],
    },
    request: curState.input,
    goal: curState.understanding.goal,
    deliverables: curState.understanding.deliverables,
    supplements: scoped,
    steps_overview: curState.steps.map((s, i) => ({ index: i + 1, id: s.id, title: s.title, status: s.id === step.id ? 'doing' : s.status })),
    ...(skillInfo ? { skill: skillInfo } : {}),
    ...(loadedSkills.length > 0 ? { skills: loadedSkills } : {}),
    previous_outputs: curState.outputs
      .filter((o) => o.stepId !== step.id)
      .map((o) => ({ step_id: o.stepId, title: o.title, content: o.content.slice(0, 8000), ...humanEdits(o) })),
    previously_asked_questions: curState.outputs.filter((o) => o.stepId !== step.id && !(o.held && !o.asked)).flatMap((o) => o.questions),
    held_questions_to_ask: curState.outputs.filter((o) => o.held && !o.asked).flatMap((o) => o.questions),
    past_answers: answered.map((a) => ({ question: a.asked, answer: a.said })),
    active_preferences: activePrefs,
    rulings,
    materials: cited.map((m) => ({ id: m.id, kind: KIND_LABEL[m.kind] ?? m.kind, title: m.title, content: m.content })),
    missing_material_kinds: step.needs
      .filter((k) => !all.some((m) => m.kind === k))
      .map((k) => KIND_LABEL[k] ?? k)
      .filter((label) => !asked.some((q) => q.includes(label))),
    output_contract: {
      system_rules: STEP_SYSTEM_PROMPT,
      instructions: '完成后调用 submit_step_output 交回成果（items 至少 1 条非空正文；materialIds 只能填上方 materials 里出现过的 id）；无法完成时调用 fail_task_work 释放锁。',
    },
  };
}

export interface SubmitStepOutputInput {
  taskId: string;
  revision: number;
  stepId: string;
  title: string;
  summary: string;
  items: { title: string; body: string; materialIds?: string[] | undefined }[];
  questions?: string[] | undefined;
  agentName?: string | undefined;
  connectorCalls?: { name: string; ok?: boolean | undefined; chars?: number | undefined }[] | undefined;
}

export async function agentSubmitStepOutput({ db, userId }: Caller, input: SubmitStepOutputInput) {
  const { row, state } = await loadTask(db, input.taskId, input.revision);
  const step = state.steps.find((x) => x.id === input.stepId);
  if (!step) agentFail('没找到这一步');
  if (state.working !== input.stepId) {
    agentFail(state.working ? `当前正在处理的是步骤「${state.working}」，不是「${input.stepId}」` : '请先调用 claim_task_step 认领这一步再交回成果');
  }

  const ms = state.materialIds.length
    ? await db.from('workbench_materials').select('id,kind,title,content').is('deleted_at' as never, null).in('id', state.materialIds)
    : { data: [], error: null };
  if (ms.error) agentFail('读取资料失败');
  const { cited } = selectMaterialsForStep(ms.data ?? [], step, state.stepMaterials);

  const asked = state.outputs.filter((o) => o.stepId !== step.id).flatMap((o) => o.questions);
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

  let next: TaskState;
  let savedRev: number;
  try {
    next = applyAction(state, { type: 'output', payload });
    const made = resultsFor(state, next);
    savedRev = await saveState(db, row.id, row.revision, next, 'output', await withClient(db, next, made));
    await fileOutputs(db, made, row.id);
    try {
      const { syncBridgeJobOnStepSettled } = await import('./bridge.server');
      await syncBridgeJobOnStepSettled({ db, userId }, { taskId: row.id, stepId: step.id, outcome: 'done', summary: input.summary || input.title });
    } catch {
      /* 同步跨设备状态失败不影响产出入库 */
    }
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '交回步骤产出失败');
  }

  const savedOut = next.outputs.find((o) => o.stepId === step.id);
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
  };
}

export async function agentFailTaskWork({ db, userId }: Caller, input: { taskId: string; revision: number; message: string }) {
  const { row, state } = await loadTask(db, input.taskId, input.revision);
  if (state.working === null) agentFail('当前没有进行中的认领步骤或理解，不需要释放');
  const stepId = state.working;
  const next = applyAction(state, { type: 'fail', message: input.message.trim().slice(0, 500) || '外部 Agent 未完成这一步' });
  const savedRev = await saveState(db, row.id, row.revision, next, 'fail');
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
  return {
    task_id: row.id,
    revision: savedRev,
    status: next.status,
    paused: next.paused,
    waiting_for: waitingFor(next),
  };
}

export async function agentUpdateDraftItem(
  { db, userId }: Caller,
  input: { taskId: string; revision: number; stepId: string; itemId: string; body: string; title?: string },
) {
  const { row, state } = await loadTask(db, input.taskId, input.revision);
  let next: TaskState;
  try {
    next = applyAction(state, {
      type: 'editItem',
      stepId: input.stepId,
      itemId: input.itemId,
      body: input.body.slice(0, 60000),
      ...(input.title?.trim() ? { title: input.title.trim().slice(0, 300) } : {}),
    });
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '修改草稿卡片失败');
  }
  const savedRev = await saveState(db, row.id, row.revision, next, 'editItem');
  try {
    const { syncBridgeJobOnReviseSettled } = await import('./bridge.server');
    await syncBridgeJobOnReviseSettled({ db, userId }, { taskId: row.id, stepId: input.stepId, outcome: 'done', summary: input.body.slice(0, 240) });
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
  { db }: Caller,
  input: { taskId: string; revision: number; materialIds?: string[]; note?: string },
) {
  const { row, state } = await loadTask(db, input.taskId, input.revision);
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

  let next: TaskState;
  try {
    next = applyAction(state, { type: 'attach', ids: validIds, note });
  } catch (e) {
    throw new AgentError(e instanceof Error ? e.message : '现在不能补充资料');
  }
  if (next === state) return { task_id: row.id, revision: row.revision, attached_materials: 0, note_added: false };
  const savedRev = await saveState(db, row.id, row.revision, next, 'attach');
  return {
    task_id: row.id,
    revision: savedRev,
    attached_materials: validIds.length,
    note_added: !!note,
  };
}

// Re-export type constants for tool definitions
export { MATERIAL_KINDS, OUTPUT_KINDS };
