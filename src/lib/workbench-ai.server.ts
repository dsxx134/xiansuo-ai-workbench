import { openConflicts } from './knowledge-conflict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { GatewayError, ModelError, askJson } from './model.server';
import { FormatError } from './model-harness';
import { errorInfo, log } from './log.server';
import { z } from 'zod';
import type { Database, Json } from '@/integrations/supabase/types';
import { BUILTIN_PLAYBOOKS } from './builtin-playbooks';
import { partialString, partialStrings } from './partial-json';
import { DETAIL_SHOWN, checkPick, describeDiff, diffSteps, hasDiff, restoreSteps, settleSop } from './sop-match';
import { PRESET_CATEGORIES, UNSORTED, cleanCategory } from './knowledge';
import { KnowledgeRepository, upsertTaskOutputMaterials } from './knowledge-store.server';
import { MEMORY_CATEGORIES, PAIR_LIMIT, collectPreferenceEvidence, editPairSchema, usablePairs, type MemoryEvidenceItem } from './memory-preferences';
import { HORIZONS, PRIORITIES, STAGE_LABEL, UNGROUPED, cleanProject, settleTaskProposal, stageOf, type LayoutChange } from './task-tree';
import { MATERIAL_KINDS, MAX_MORE_QUESTIONS, OUTPUT_KINDS, applyAction, imageRefSchema, needsUnderstanding, normalizeSteps, pendingWork, previouslyAskedQuestions, resolveAskChecks, resultsFor, stepSchema, upgradeState, type TaskAction, type TaskState, type UnderstoodPayload, type WorkflowStep } from './workbench-engine';
import { auditStepOutputQuality, validateAndBuildStepOutput } from './step-output-validator';
import {
  GUARD,
  PLACING,
  SKILL_REFERENCE_PATH_DECLARATION,
  STEP_QUESTION_PRECHECK_NOTE,
  STEP_RULES,
  STEP_SYSTEM_PROMPT,
  TUNE_RULES,
  buildUnderstandSystemPrompt,
} from './ai-prompt-contracts';
import { formatCapabilitiesForPrompt, resolveAvailableCapabilities } from './atomic-capabilities';
import { effectiveExecutionStyle, effectiveStepGoal } from './goal-loop-contract';

export { STEP_SYSTEM_PROMPT };
import { kbShape } from './settings-shape';
import { mutateKb } from './kb-settings.server';
import { checkBuiltinExecutionGate } from './engine-gate.server';
import {
  PayloadTooLargeError,
  checkRateLimit,
  drainResponse,
  rateLimitResponse,
  readBoundedJson,
} from './rate-limit.server';
import { isDraining, trackInFlight } from './runtime-drain.server';
import { runL3Json } from './cognitive-l3.server';
import { recordMetricEvent } from './observability.server';
import { recordServerTrajectoryEvent } from './telemetry.server';
import { diffTextBlocks, joinBodyAndMeta, splitBodyAndMeta } from './text-diff';
import { TARGET_LABEL, TUNE_ITEM_LIMIT, TUNE_TARGETS, fallbackItem, tuneItemSchema, tuneOutputSchema } from './tuning';
import { KIND_LABEL as REMARK_KIND_LABEL, threadsOfTask } from './remark-graph';
import { type SkillRef } from './skills';
import { generalizeSopName, stepSkillsOf } from './sop-skill';
import { makeSessionTitle, recordSessionMessages, taskScope, type ChatSessionRecord } from './chat-sessions';
import type { Caller } from './caller.server';
import { loadBusinessPlaybooksWithSteps } from './methodology-store.server';
import {
  applyTaskState,
  getTask,
  listTasksLightweight,
  updateTaskSummaryColumns,
  withClientResults,
  type TaskDetail,
  type TaskRow,
} from './task-repo.server';
import {
  KIND_LABEL,
  assembleReviseContext,
  assembleStepContext,
  assembleUnderstandContext,
  claimAndExecuteStep,
  claimAndExecuteUnderstand,
  normalizeEngineTag,
  recordStepQualityTelemetry,
  recordUnderstandQualityTelemetry,
  type StepContext,
  type UnderstandContext,
} from './task-execution.server';
import {
  collectPreferenceEvidence as collectServerPreferenceEvidence,
  proposeTuningBatch,
  type ProposeTuningInput,
} from './tuning-store.server';

type Db = SupabaseClient<Database>;
type Send = (event: string, data: unknown) => void;
const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const fail = (error: string, status: number) => Response.json({ error }, { status });

const MAX_AI_BODY_BYTES = 8 * 1024 * 1024;

async function caller(request: Request): Promise<{ db: Db; userId: string } | Response> {
  if (isDraining()) return drainResponse(5);
  const { resolveCaller } = await import('./caller.server');
  const resolved = await resolveCaller(request);
  if (!resolved) return fail('请先登录', 401);
  const rl = checkRateLimit('llm', resolved.userId);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterSec, 'AI 请求过于频繁，请稍后再试');
  return resolved;
}

async function parseAiJson(
  request: Request,
  invalidFallback: unknown = null,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  try {
    return { ok: true, data: await readBoundedJson(request, MAX_AI_BODY_BYTES) };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return { ok: false, response: fail(err.message, 413) };
    }
    return { ok: true, data: invalidFallback };
  }
}

function sse(run: (send: Send) => Promise<void>, label = 'sse'): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send: Send = (event, data) => { if (!open) return; try { controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { open = false; } };
      try {
        await trackInFlight(label, () => run(send));
      } finally {
        if (open) controller.close();
      }
    },
    cancel() { /* 继续生成并保存：断开连接不代表生成已停止或不计费。 */ },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
}

// 旁路把本轮对话的消息 id 记进 settings.kb.chatSessions，支持多会话切换与新开会话（不改表结构）。
async function saveChatSession(db: Db, userId: string, input: { sessionId: string; scope: string; title: string; messageIds: string[] }): Promise<ChatSessionRecord[] | null> {
  if (!input.sessionId || !input.messageIds.length) return null;
  try {
    return await mutateKb(db, userId, (kb) => {
      const chatSessions = recordSessionMessages(kb.chatSessions, { ...input, at: new Date().toISOString() });
      return { patch: { chatSessions }, result: chatSessions };
    });
  } catch {
    return null;
  }
}

function explain(error: unknown): string {
  log('error', 'ai.step_failed', error instanceof GatewayError ? { errorCode: error.code, status: error.httpStatus, outcome: error.outcome } : errorInfo(error));
  if (error instanceof GatewayError) {
    if (error.code === 'payment_required') return 'AI 使用额度不足，请补充额度后再继续。';
    if (error.code === 'permission_denied') return '当前 AI 使用受到限制，请检查工作区设置。';
    if (error.outcome === 'unknown') return '生成可能已经开始但没有返回结果，请稍后刷新查看，避免重复消耗额度。';
    return 'AI 这次没有完成，已有内容都保留着。';
  }
  if (error instanceof ModelError || error instanceof FormatError) return error.message;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 'AI 返回的内容不完整，请再试一次。';
  return error instanceof Error ? error.message : 'AI 这次没有完成。';
}

async function save(db: Db, id: string, revision: number, state: TaskState, action: TaskAction['type'], results: unknown[] = []): Promise<number> {
  const r = await db.rpc('apply_workbench_task', { p_id: id, p_revision: revision, p_state: json(state), p_action: action, p_results: json(results) });
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

// AI 还在做的时候任务被删掉了：这次的结果作废，不当成故障。
async function deleted(db: Db, id: string) {
  const r = await db.from('workbench_tasks').select('id').eq('id', id).maybeSingle();
  if (r.error || r.data) return false;
  log('info', 'ai.discarded', { reason: 'task_deleted' });
  return true;
}

// 成果只在任务恰好围绕一位客户时挂到这位客户名下。
export const withClient = withClientResults;

// 每份确认过的产出物，同时存进知识库里它指定的位置（同任务同步骤重做原地更新，不再生成重稿）。存不进去不影响成果本身。
export async function fileOutputs(db: Db, results: ReturnType<typeof resultsFor>, taskId: string, userId?: string) {
  let ownerId = userId ?? '';
  if (!ownerId) {
    const t = await db.from('workbench_tasks').select('owner_id').eq('id', taskId).maybeSingle();
    ownerId = t.data?.owner_id ?? '';
  }
  if (!ownerId) return;
  await upsertTaskOutputMaterials(db, ownerId, taskId, results);
}

async function loadTask(request: Request) {
  const c = await caller(request);
  if (c instanceof Response) return c;
  const rawBody = await parseAiJson(request, null);
  if (!rawBody.ok) return rawBody.response;
  const body = z.object({ id: z.string().uuid(), revision: z.number().int().nonnegative(), allowBuiltinFallback: z.boolean().optional() }).safeParse(rawBody.data);
  if (!body.success) return fail('请求不完整', 400);
  const detail = await getTask(c.db, c.userId, body.data.id, { includeMeta: false });
  if (!detail) return fail('没找到这件事', 404);
  if (detail.row.revision !== body.data.revision) return fail('这件事已在其他页面变化，请刷新后再试', 409);
  return { ...c, detail, row: detail.row, state: detail.state, allowBuiltinFallback: !!body.data.allowBuiltinFallback };
}

const stepJson = {
  type: 'object',
  properties: {
    title: { type: 'string' }, detail: { type: 'string' }, goal: { type: 'string' }, acceptance: { type: 'array', items: { type: 'string' } }, kind: { type: 'string', enum: ['work', 'publish', 'contact', 'spend'] },
    requiresConfirmation: { type: 'boolean' }, pauseOnQuestion: { type: 'boolean' }, needs: { type: 'array', items: { type: 'string', enum: [...MATERIAL_KINDS] } }, output: { type: 'string', enum: [...OUTPUT_KINDS] }, ask: { type: 'string' }, outputName: { type: 'string' }, outputPath: { type: 'string' },
    skill_ids: { type: 'array', items: { type: 'string' } },
  },
  required: ['title', 'detail', 'goal', 'acceptance', 'kind', 'requiresConfirmation', 'pauseOnQuestion', 'needs', 'output', 'ask', 'outputName', 'outputPath', 'skill_ids'], additionalProperties: false,
};
const aiStep = stepSchema.omit({ id: true }).extend({
  goal: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().slice(0, 400) || undefined : undefined),
    z.string().max(400).optional(),
  ),
  acceptance: z.preprocess(
    (v) => {
      if (!Array.isArray(v)) return undefined;
      const clean = [...new Set(v.map((x) => (typeof x === 'string' ? x.trim().slice(0, 200) : '')).filter(Boolean))].slice(0, 8);
      return clean.length ? clean : undefined;
    },
    z.array(z.string().min(1).max(200)).max(8).optional(),
  ),
  skill_ids: z.array(z.string()).catch([]).default([]),
});
const withIds = (steps: (Omit<WorkflowStep, 'id'> & { skill_ids?: string[] | undefined })[], prefix: string, skillById: ReadonlyMap<string, SkillRef> = new Map()): WorkflowStep[] =>
  normalizeSteps(steps.map((s, i) => {
    const { skill_ids, ...rest } = s;
    const matchedSkills = [...new Set(skill_ids ?? [])].map((sid) => skillById.get(sid)).filter((x): x is SkillRef => !!x).slice(0, 6);
    const mergedSkills = stepSkillsOf({ skill: rest.skill, skills: [...(rest.skills ?? []), ...matchedSkills] }).slice(0, 6);
    const cleanGoal = typeof rest.goal === 'string' ? rest.goal.trim().slice(0, 400) : '';
    const cleanAcceptance = Array.isArray(rest.acceptance)
      ? [...new Set(rest.acceptance.map((x) => x.trim().slice(0, 200)).filter(Boolean))].slice(0, 8)
      : [];
    return {
      ...rest,
      title: rest.title.slice(0, 120),
      detail: rest.detail.slice(0, 2000),
      ...(cleanGoal ? { goal: cleanGoal } : {}),
      ...(cleanAcceptance.length ? { acceptance: cleanAcceptance } : {}),
      ask: rest.ask.slice(0, 500),
      outputName: rest.outputName.slice(0, 120),
      outputPath: cleanCategory(rest.outputPath),
      skill: mergedSkills[0] ?? null,
      ...(mergedSkills.length ? { skills: mergedSkills } : {}),
      id: `${prefix}${i + 1}`,
    };
  }));
const proposedSkillJson = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    description: { type: 'string' },
    content: { type: 'string' },
    step_titles: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string' },
  },
  required: ['name', 'description', 'content', 'step_titles', 'reason'],
  additionalProperties: false,
};
const understandOutput = z.object({
  title: z.string(), goal: z.string(), known: z.array(z.string()), deliverables: z.array(z.string()), playbook: z.string().nullable(), adapt: z.boolean(), sop_why: z.string(),
  execution_mode: z.enum(['sop', 'skill']).catch('sop').default('sop'),
  sop_title: z.string().catch('').default(''),
  proposed_skills: z.array(z.object({
    name: z.string(),
    description: z.string().catch('').default(''),
    content: z.string().catch('').default(''),
    step_titles: z.array(z.string()).catch([]).default([]),
    reason: z.string().catch('').default(''),
  })).catch([]).default([]),
  steps: z.array(aiStep), material_ids: z.array(z.string()), question: z.string().nullable(), question_why: z.string(), options: z.array(z.string()), more_questions: z.array(z.string()).catch([]).default([]),
  project: z.string(), priority: z.enum(PRIORITIES), horizon: z.enum(HORIZONS),
  known_basis: z.array(z.object({ i: z.number().int(), from: z.enum(['material', 'said', 'guess']).catch('guess'), material_ids: z.array(z.string()).default([]) })).default([]),
  ask_checks: z.array(z.object({ step_title: z.string(), status: z.enum(['satisfied', 'partial', 'missing']).catch('missing'), basis: z.string().default(''), missing: z.string().default('') })).catch([]).default([]),
});
const understandJson = {
  type: 'object',
  properties: {
    title: { type: 'string' }, goal: { type: 'string' }, known: { type: 'array', items: { type: 'string' } }, deliverables: { type: 'array', items: { type: 'string' } },
    playbook: { type: ['string', 'null'] }, adapt: { type: 'boolean' }, sop_why: { type: 'string' },
    execution_mode: { type: 'string', enum: ['sop', 'skill'] },
    sop_title: { type: 'string' },
    proposed_skills: { type: 'array', items: proposedSkillJson },
    steps: { type: 'array', items: stepJson }, material_ids: { type: 'array', items: { type: 'string' } },
    question: { type: ['string', 'null'] }, question_why: { type: 'string' }, options: { type: 'array', items: { type: 'string' } }, more_questions: { type: 'array', items: { type: 'string' } },
    project: { type: 'string' }, priority: { type: 'string', enum: [...PRIORITIES] }, horizon: { type: 'string', enum: [...HORIZONS] },
    known_basis: { type: 'array', items: { type: 'object', properties: { i: { type: 'integer' }, from: { type: 'string', enum: ['material', 'said', 'guess'] }, material_ids: { type: 'array', items: { type: 'string' } } }, required: ['i', 'from', 'material_ids'], additionalProperties: false } },
    ask_checks: { type: 'array', items: { type: 'object', properties: { step_title: { type: 'string' }, status: { type: 'string', enum: ['satisfied', 'partial', 'missing'] }, basis: { type: 'string' }, missing: { type: 'string' } }, required: ['step_title', 'status', 'basis', 'missing'], additionalProperties: false } },
  },
  required: ['known_basis', 'ask_checks', 'title', 'goal', 'known', 'deliverables', 'playbook', 'adapt', 'sop_why', 'execution_mode', 'sop_title', 'proposed_skills', 'steps', 'material_ids', 'question', 'question_why', 'options', 'more_questions', 'project', 'priority', 'horizon'], additionalProperties: false,
};

export async function executeUnderstandDirect(callerObj: Caller, taskId: string, revision: number, opts?: { allowBuiltinFallback?: boolean }): Promise<boolean> {
  const detail = await getTask(callerObj.db, callerObj.userId, taskId, { includeMeta: false });
  if (!detail || detail.row.revision !== revision) return false;
  if (detail.state.sample || !needsUnderstanding(detail.state)) return false;
  const gate = await checkBuiltinExecutionGate(callerObj.db, { allowBuiltinFallback: opts?.allowBuiltinFallback, isSample: detail.state.sample, route: 'bg:understand' });
  if (!gate.allowed) return false;
  const res = await claimAndExecuteUnderstand(
    callerObj.db,
    callerObj.userId,
    taskId,
    async (ctx) => generateUnderstandPayload(ctx, gate.engineLabel, () => undefined, callerObj.userId),
    { expectedRevision: revision, formatError: explain },
  );
  return res.ok;
}

export async function understandResponse(request: Request): Promise<Response> {
  const t = await loadTask(request);
  if (t instanceof Response) return t;
  const { db, userId, detail, row, state, allowBuiltinFallback } = t;
  if (state.sample || !needsUnderstanding(state)) return fail('这件事现在不需要重新理解', 409);
  const gate = await checkBuiltinExecutionGate(db, { allowBuiltinFallback, isSample: state.sample, route: '/api/understand' });
  if (!gate.allowed) return fail(gate.message, gate.status);
  if (allowBuiltinFallback && !state.sample) {
    recordMetricEvent('ux_fallback', { route: '/api/understand' });
    void recordServerTrajectoryEvent(
      { event: 'ux.fallback.builtin', route: '/api/understand', ok: true, meta: { fallback: true, action: 'understand' } },
      { extraLogFields: { call: 'understand' } },
    );
  }
  let claimed: TaskState; let revision: number;
  try {
    claimed = applyAction(state, { type: 'claim', target: 'understand' });
    const committed = await applyTaskState(db, userId, row.id, row.revision, 'claim', claimed, state, { fileOutputs: false, row });
    revision = committed.revision;
  }
  catch (e) { return fail(e instanceof Error ? e.message : '现在不能开始', 409); }
  return sse(async (send) => {
    const startedAt = Date.now();
    try {
      send('status', { message: `正在用 ${gate.engineLabel} 读你的说明和业务资料…` });
      const ctx = await assembleUnderstandContext(db, userId, row.id, {
        detail: { ...detail, row: { ...row, revision, state: claimed }, state: claimed },
      });
      const out = await generateUnderstandPayload(ctx, gate.engineLabel, send, userId);
      const next = applyAction(claimed, { type: 'understood', payload: out.payload });
      const committed = await applyTaskState(db, userId, row.id, revision, 'understood', next, claimed, { fileOutputs: false, row });
      await updateTaskSummaryColumns(db, row.id, out.summaryPatch);
      recordUnderstandQualityTelemetry({
        engineLabel: out.payload.engineLabel ?? gate.engineLabel,
        materialsRanked: ctx.visibleMaterials.length,
        totalCandidates: ctx.totalMaterialCandidates ?? ctx.visibleMaterials.length,
        ms: Date.now() - startedAt,
        route: '/api/understand',
      });
      send('done', { row: { ...row, ...out.summaryPatch, state: json(next), revision: committed.revision } });
    } catch (error) {
      if (await deleted(db, row.id)) { send('error', { message: '这件事已被删除，这次的结果没有保存' }); return; }
      const message = explain(error);
      await save(db, row.id, revision, applyAction(claimed, { type: 'fail', message }), 'fail').catch(() => undefined);
      send('error', { message });
    }
  }, `understand:${row.id}`);
}

async function generateUnderstandPayload(
  ctx: UnderstandContext,
  engineLabel: string,
  send: Send,
  ownerId: string,
): Promise<{
  payload: UnderstoodPayload;
  summaryPatch: { title: string; project?: string; priority?: string; horizon?: string };
}> {
  const { row, state, fixed, candidates, visibleMaterials, existingProjects, knowledgeCategories, savedSkills, skillById } = ctx;
  send('status', { message: `${engineLabel} 正在整理理解…` });
  let attempt = 0;
  const out = await askJson({
    name: 'task_understanding', ownerId, schema: understandJson,
    // 说法和步骤对不上：带着原因让它改一次；仍对不上的由 settleSop 以步骤为准。
    parse: (v) => {
      const o = understandOutput.parse(v); attempt += 1;
      if (fixed) return o;
      const problem = checkPick(o, candidates, { keepOwn: true });
      const reason = problem.hard ?? (attempt === 1 ? problem.soft : undefined);
      if (reason) throw new Error(reason);
      return o;
    },
    system: buildUnderstandSystemPrompt({ fixed }),
    user: {
      已有项目: existingProjects,
      老板交代的事: state.input, 老板的补充说明: state.answer ?? '', 已指定的做法: fixed ? { 名称: state.playbookTitle, 步骤: state.steps.map((s) => ({ 名称: s.title, 开始前需要补充: s.ask })) } : null,
      可用做法: fixed ? [] : candidates.map((c) => ({ id: c.id, 名称: c.title, 类型: c.type, 适用情况: c.when, 步骤: c.steps.map(({ id: _id, ...rest }) => ({ ...rest, detail: rest.detail.slice(0, DETAIL_SHOWN) })) })),
      已有的Skill: savedSkills.map((s) => ({ id: s.id, 名称: s.name, 说明: s.description.slice(0, 160) })),
      知识库已有分类: knowledgeCategories,
      ...(state.images.length ? { 附带图片: state.images.map((x) => x.name) } : {}),
      资料库: visibleMaterials.map((m) => ({ id: m.id, 类别: m.kind === 'client' ? '客户资料' : `${m.kind === 'knowledge' ? '知识库' : '我的业务'}${m.category ? `·${m.category}` : ''}`, 标题: m.title, 摘要: m.content.slice(0, 500) })),
    },
    ...(state.images.length ? { images: state.images } : {}),
  });
  const settled = settleSop(out, candidates, { keepOwn: true });
  const { chosen, adapted } = settled;
  if (!fixed && settled.mismatch) log('info', 'ai.sop_claim_dropped', { playbook: chosen?.uuid ? 'own' : 'reference' });
  const ids = new Set(visibleMaterials.map((m) => m.id));
  const titleOf = new Map(visibleMaterials.map((m) => [m.id, m.title]));
  // 每一条“已掌握的资料”的依据：只认真的在资料库里的资料；说有资料依据却一份都对不上的，按推测算。
  const refs = Object.fromEntries(out.known.slice(0, 30).flatMap((line, i) => {
    const b = out.known_basis.find((x) => x.i === i + 1);
    if (!b) return [];
    const sources = b.from === 'material' ? [...new Set(b.material_ids)].filter((x) => titleOf.has(x)).slice(0, 10).map((x) => ({ id: x, title: (titleOf.get(x) ?? '').slice(0, 200) })) : [];
    return [[line.slice(0, 500), { from: b.from === 'material' && !sources.length ? 'guess' as const : b.from, sources }]];
  }));
  const settledSteps = fixed ? state.steps : chosen ? (adapted ? withIds(settled.steps.slice(0, 20), 's', skillById) : chosen.steps) : (out.steps.length ? withIds(out.steps.slice(0, 6), 't', skillById) : []);
  const satisfiedAsks = resolveAskChecks(settledSteps, out.ask_checks);
  const generalizedNewTitle = generalizeSopName(out.sop_title.trim() || out.title.trim()).suggested;
  const skillProposals = (out.proposed_skills ?? [])
    .map((psItem, idx) => {
      const cleanName = generalizeSopName(psItem.name).suggested.slice(0, 120);
      if (!cleanName) return null;
      if (savedSkills.some((s) => s.name.trim().toLowerCase() === cleanName.toLowerCase())) return null;
      const stepIds = settledSteps
        .filter((st) => st.kind === 'work' && psItem.step_titles.some((t) => {
          const clean = t.trim();
          return clean.length > 0 && (st.title.includes(clean) || clean.includes(st.title));
        }))
        .map((st) => st.id);
      const firstWork = settledSteps.find((st) => st.kind === 'work');
      return {
        id: `sp-${idx + 1}`,
        name: cleanName,
        description: psItem.description.trim().slice(0, 300),
        content: (psItem.content.trim() || `# ${cleanName}\n\n${psItem.description.trim()}`).slice(0, 12000),
        stepIds: stepIds.length ? stepIds : firstWork ? [firstWork.id] : [],
        reason: psItem.reason.trim().slice(0, 400),
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .slice(0, 6);
  const isDirectSkillMode = !fixed && !chosen && out.execution_mode === 'skill';
  const payload: UnderstoodPayload = {
    ...(Object.keys(refs).length ? { refs } : {}),
    engineLabel,
    goal: out.goal.slice(0, 5000), materials: out.known.slice(0, 30).map((x) => x.slice(0, 500)), deliverables: out.deliverables.slice(0, 30).map((x) => x.slice(0, 500)),
    question: out.question ? out.question.slice(0, 500) : null, questionWhy: out.question_why.slice(0, 500), options: out.options.slice(0, 4).map((x) => x.slice(0, 200)), ...(out.question && out.more_questions.length ? { more: out.more_questions.map((x) => x.trim().slice(0, 500)).filter(Boolean).slice(0, MAX_MORE_QUESTIONS) } : {}),
    materialIds: [...new Set([...state.materialIds.filter((x) => ids.has(x)), ...visibleMaterials.filter((m) => m.kind === 'business').map((m) => m.id), ...out.material_ids.filter((x) => ids.has(x))])].slice(0, 100),
    basis: fixed
      ? `用业务 SOP「${state.playbookTitle}」第 ${state.playbookVersion} 版`
      : chosen
        ? `${chosen.basis}${adapted ? '，AI 按这件事增改了步骤，等你核对' : ''}`
        : isDirectSkillMode
          ? '这是一次单点专业任务，可直接按通用 Skill 执行，无需另建业务 SOP'
          : '这件事还没有你审定过的 SOP，这几步是 AI 新拟的，等你核对',
    ...(fixed ? {} : chosen
      ? { steps: settledSteps, playbookId: chosen.uuid, playbookVersion: chosen.version, playbookTitle: chosen.title, sopSource: chosen.uuid ? 'own' as const : 'reference' as const, sopDirty: adapted && !!chosen.uuid, sopWhy: settled.why.slice(0, 500) }
      : isDirectSkillMode
        ? { steps: settledSteps, playbookId: null, playbookVersion: 1, playbookTitle: generalizedNewTitle, sopSource: 'skill' as const, sopDirty: false, sopWhy: out.sop_why.slice(0, 500) }
        : { steps: settledSteps, playbookId: null, playbookVersion: 1, playbookTitle: generalizedNewTitle, sopSource: 'new' as const, sopDirty: false, sopWhy: out.sop_why.slice(0, 500) }),
    ...(Object.keys(satisfiedAsks).length ? { satisfiedAsks } : {}),
    ...(skillProposals.length ? { skillProposals } : {}),
  };
  if (!fixed && !payload.steps?.length) throw new Error('AI 没能拟出步骤，请把想要的结果说得更具体一点再试。');
  const title = out.title.trim().slice(0, 40) || row.title;
  const placed = row.project ? {} : { project: cleanProject(out.project), priority: out.priority, horizon: out.horizon };
  return { payload, summaryPatch: { title, ...placed } };
}

const stepOutput = z.object({ title: z.string(), summary: z.string(), items: z.array(z.object({ title: z.string(), body: z.string(), sources: z.array(z.number().int()).catch([]).default([]) })), questions: z.array(z.string()) });
const stepOutputJson = {
  type: 'object',
  properties: { title: { type: 'string' }, summary: { type: 'string' }, items: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' }, sources: { type: 'array', items: { type: 'integer' } } }, required: ['title', 'body', 'sources'], additionalProperties: false } }, questions: { type: 'array', items: { type: 'string' } } },
  required: ['title', 'summary', 'items', 'questions'], additionalProperties: false,
};

export async function executeStepDirect(callerObj: Caller, taskId: string, revision: number, opts?: { allowBuiltinFallback?: boolean }): Promise<boolean> {
  const detail = await getTask(callerObj.db, callerObj.userId, taskId, { includeMeta: false });
  if (!detail || detail.row.revision !== revision) return false;
  const step = detail.state.sample ? null : pendingWork(detail.state);
  if (!step) return false;
  const gate = await checkBuiltinExecutionGate(callerObj.db, { allowBuiltinFallback: opts?.allowBuiltinFallback, isSample: detail.state.sample, route: 'bg:run-step' });
  if (!gate.allowed) return false;
  const res = await claimAndExecuteStep(
    callerObj.db,
    callerObj.userId,
    taskId,
    step.id,
    async (ctx) => generateStepOutput(ctx, gate.engineLabel, () => undefined, callerObj.userId),
    { expectedRevision: revision, runTools: true, formatError: explain },
  );
  return res.ok;
}

export async function runStepResponse(request: Request): Promise<Response> {
  const t = await loadTask(request);
  if (t instanceof Response) return t;
  const { db, userId, detail, row, state, allowBuiltinFallback } = t;
  const step = state.sample ? null : pendingWork(state);
  if (!step) return fail('现在没有需要 AI 处理的步骤', 409);
  const gate = await checkBuiltinExecutionGate(db, { allowBuiltinFallback, isSample: state.sample, route: '/api/run-step' });
  if (!gate.allowed) return fail(gate.message, gate.status);
  if (allowBuiltinFallback && !state.sample) {
    recordMetricEvent('ux_fallback', { route: '/api/run-step' });
    void recordServerTrajectoryEvent(
      { event: 'ux.fallback.builtin', route: '/api/run-step', ok: true, meta: { fallback: true, action: 'run_step' } },
      { extraLogFields: { call: 'run_step' } },
    );
  }
  let claimed: TaskState; let revision: number;
  try {
    claimed = applyAction(state, { type: 'claim', target: step.id });
    const committed = await applyTaskState(db, userId, row.id, row.revision, 'claim', claimed, state, { fileOutputs: false, row });
    revision = committed.revision;
  }
  catch (e) { return fail(e instanceof Error ? e.message : '现在不能开始', 409); }
  return sse(async (send) => {
    const startedAt = Date.now();
    try {
      send('status', { message: `[${gate.engineLabel}] 正在读取这一步要用的资料…` });
      const ctx = await assembleStepContext(db, userId, row.id, step.id, {
        detail: { ...detail, row: { ...row, revision, state: claimed }, state: claimed },
        runTools: true,
        recordPreferenceUse: true,
      });
      const generated = await generateStepOutput(ctx, gate.engineLabel, send, userId);
      const preliminaryPayload = validateAndBuildStepOutput({
        stepId: ctx.step.id,
        fallbackTitle: ctx.step.title,
        title: generated.title,
        summary: generated.summary,
        items: generated.items,
        questions: generated.questions,
        previouslyAsked: ctx.asked,
        allowedMaterials: ctx.citedMaterials,
        ...(ctx.calls.length ? { calls: ctx.calls } : {}),
      });
      const qualityAudit = auditStepOutputQuality(preliminaryPayload.items, preliminaryPayload.questions, {
        outputKind: ctx.step.output,
        previouslyAskedCount: ctx.asked.length + ctx.heldQuestions.length,
        ...(ctx.step.acceptance?.length ? { acceptanceRubric: ctx.step.acceptance } : {}),
      });
      if (qualityAudit.falseBlockerQuestions.length > 0) {
        recordMetricEvent('ai_false_blocker', { route: '/api/run-step' });
        log('warn', 'ai.false_blocker_question', {
          taskId: row.id,
          stepId: ctx.step.id,
          count: qualityAudit.falseBlockerQuestions.length,
        });
      }
      if (qualityAudit.warnings.length) {
        log('warn', 'step.output_quality_warning', {
          taskId: row.id,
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
        engineLabel: gate.engineLabel,
        itemsCount: preliminaryPayload.items.length,
        qualityAudit,
        prefsCount: ctx.activePrefs.length,
        skillsCount: ctx.loadedSkills.length,
        budgetStats: ctx.budgetStats,
        ms: Date.now() - startedAt,
        route: '/api/run-step',
      });
      let settled = {};
      if (preliminaryPayload.questions.length) {
        send('status', { message: '正在核对这些问题是不是已经有答案…' });
        const { gateQuestions } = await import('./remarks.server');
        settled = await gateQuestions(db, preliminaryPayload.questions, ctx.wantedMaterials.map((m) => ({ id: m.id, title: m.title, content: m.content })), userId);
      }
      const next = applyAction(claimed, {
        type: 'output',
        payload: {
          ...preliminaryPayload,
          engineLabel: gate.engineLabel,
          ...(Object.keys(settled).length ? { settled } : {}),
        },
      });
      const committed = await applyTaskState(db, userId, row.id, revision, 'output', next, claimed, { fileOutputs: true, row });
      send('done', { row: { ...row, state: json(next), revision: committed.revision } });
    } catch (error) {
      if (await deleted(db, row.id)) { send('error', { message: '这件事已被删除，这次的结果没有保存' }); return; }
      const message = explain(error);
      await save(db, row.id, revision, applyAction(claimed, { type: 'fail', message }), 'fail').catch(() => undefined);
      send('error', { message });
    }
  }, `step:${row.id}:${step.id}`);
}

async function generateStepOutput(
  ctx: StepContext,
  engineLabel: string,
  send: Send,
  ownerId: string,
) {
  const { state, step, citedMaterials, rulings, activePrefs, loadedSkills, toolBlocks, answered, scopedSupplements, missingMaterialKinds, previousOutputs } = ctx;
  const materials = citedMaterials.map((m, i) => ({ 编号: i + 1, 类别: KIND_LABEL[m.kind] ?? m.kind, 标题: m.title, 内容: m.content }));
  send('status', { message: citedMaterials.length ? `已读取 ${citedMaterials.length} 份资料（${citedMaterials.slice(0, 3).map((m) => m.title).join('、')}${citedMaterials.length > 3 ? ' 等' : ''}）` : '没有挂载资料，将直接依据你的要求和前序成果执行' });
  if (activePrefs.length || rulings.settled.length) {
    send('status', { message: `已载入 ${activePrefs.length} 条已确认偏好${rulings.settled.length ? `、${rulings.settled.length} 条对齐口径` : ''}` });
  }
  if (loadedSkills.length > 0) {
    send('status', { message: `正在按 Skill「${loadedSkills.map((x) => x.title).join(' + ')}」${step.title}…` });
  }
  for (const blk of toolBlocks) {
    materials.push({ 编号: materials.length + 1, 类别: '外部只读工具召回', 标题: blk.title, 内容: blk.content });
  }
  send('status', { message: `[${engineLabel}] 正在按步骤要求生成「${step.title}」…` });
  let shown = 0;
  const out = await askJson({
    name: 'step_result', ownerId, schema: stepOutputJson, parse: (v) => stepOutput.parse(v),
    onText: (full) => { const text = partialStrings(full, 'body').join('\n\n'); if (text.length - shown >= 24) { shown = text.length; send('delta', { text }); } },
    system: `${STEP_SYSTEM_PROMPT}\n${STEP_QUESTION_PRECHECK_NOTE}`,
    user: {
      老板交代的事: state.input, 已确认的理解: { 目标: state.understanding.goal, 最后要交的成果: state.understanding.deliverables },
      本步最新补充: scopedSupplements.current,
      全局与前序补充: scopedSupplements.background,
      整件事的步骤: state.steps.map((s, i) => `${i + 1}. ${s.title}${s.id === step.id ? '（现在做这一步）' : s.status === 'done' ? '（已完成）' : ''}`),
      现在要做的这一步: {
        名称: step.title,
        目标: effectiveStepGoal(step),
        执行风格:
          effectiveExecutionStyle(step) === 'strict_checklist'
            ? '严格清单核对'
            : '目标优先自主循环（步骤与Skill仅供参考路径，遇阻自主绕路）',
        要求: step.detail,
        ...(step.acceptance?.length ? { 验收标准: step.acceptance } : {}),
        成果类型: step.output,
      },
      ...(loadedSkills.length === 1
        ? {
            '这一步可参考的 Skill（目标、验收标准、红线与可选参考路径）': {
              参考路径声明: SKILL_REFERENCE_PATH_DECLARATION,
              名称: loadedSkills[0]!.title,
              说明: loadedSkills[0]!.text,
            },
          }
        : loadedSkills.length > 1
          ? {
              '这一步可参考的 Skill（目标、验收标准、红线与可选参考路径）': {
                参考路径声明: SKILL_REFERENCE_PATH_DECLARATION,
                清单: loadedSkills.map((skItem) => ({ 名称: skItem.title, 说明: skItem.text })),
              },
            }
          : {}),
      可用只读原子能力目录: formatCapabilitiesForPrompt(
        resolveAvailableCapabilities({ hasMcp: false, hasLocalBridge: false, connectedConnectors: [] }),
      ),
      前面已确认的成果: previousOutputs.map((o) => ({ 名称: o.title, 正文: o.content, ...o.edits })),
      前面已经问过老板的问题: previouslyAskedQuestions(state, step.id),
      ...(answered.length ? { 老板以前回答过的问题: answered.map((a) => ({ 问题: a.asked, 回答: a.said })) } : {}),
      '已经记下、稍后一起问老板的问题': ctx.heldQuestions,
      ...(state.images.length ? { 附带图片: state.images.map((x) => x.name) } : {}),
      ...(activePrefs.length ? { 老板已确认的表达与改稿偏好: activePrefs } : {}),
      ...(rulings.settled.length ? { 老板已经对齐的口径: rulings.settled } : {}),
      ...(rulings.open.length ? { 资料之间还没对齐的冲突: rulings.open } : {}),
      资料: materials,
      缺少的资料类别: missingMaterialKinds,
    },
    ...(state.images.length ? { images: state.images } : {}),
  });
  return {
    title: out.title,
    summary: out.summary,
    items: out.items.map((it) => ({ title: it.title, body: it.body, sourceIndexes: it.sources })),
    questions: out.questions,
    engineLabel,
  };
}

export async function draftPlaybookResponse(request: Request): Promise<Response> {
  const c = await caller(request);
  if (c instanceof Response) return c;
  const rawBody = await parseAiJson(request, null);
  if (!rawBody.ok) return rawBody.response;
  const body = z.object({
    text: z.string().min(10).max(20000),
    allowBuiltinFallback: z.boolean().optional(),
  }).safeParse(rawBody.data);
  if (!body.success) return fail('请先粘贴一段流程说明（至少 10 个字）', 400);
  return sse(async (send) => {
    try {
      send('status', { message: 'AI 正在把这段流程拆成步骤…' });
      const skRes = await c.db.from('workbench_skills').select('id,name,description').order('created_at', { ascending: false }).limit(80);
      const savedSkills = skRes.data ?? [];
      const skillById = new Map<string, SkillRef>(savedSkills.map((s) => [s.id, { id: s.id, name: s.name }]));
      const l3 = await runL3Json(c, {
        name: 'playbook_draft',
        ownerId: c.userId,
        allowBuiltinFallback: body.data.allowBuiltinFallback,
        parse: (v) => z.object({ title: z.string(), steps: z.array(aiStep) }).parse(v),
        schema: { type: 'object', properties: { title: { type: 'string' }, steps: { type: 'array', items: stepJson } }, required: ['title', 'steps'], additionalProperties: false },
        system: `你是一人公司老板的业务助理。老板贴了一段自己平时做某件事的流程说明，请把它整理成一套可以重复使用的标准流程：给一个 20 字以内的通用名称 title（去掉具体日期、人名和场次），并拆成 2–12 个步骤。忠实于老板写的流程，不要添加他没提到的环节；他写得含糊的地方，在 detail 里保留原意，不要自行发挥。${STEP_RULES} ${GUARD}`,
        user: { 老板贴的流程: body.data.text, 已有的Skill: savedSkills.map((s) => ({ id: s.id, 名称: s.name, 说明: s.description.slice(0, 160) })) },
      });
      if (!l3.ok) throw new Error(l3.reason);
      const out = l3.data;
      if (!out.steps.length) throw new Error('没能从这段文字里拆出步骤，请写得更具体一些。');
      send('done', {
        title: generalizeSopName(out.title.trim()).suggested.slice(0, 120) || '新的 SOP',
        steps: withIds(out.steps.slice(0, 12), `p${Date.now().toString(36)}-`, skillById),
        engineLabel: l3.engineLabel,
      });
    } catch (error) { send('error', { message: explain(error) }); }
  }, 'draft_playbook');
}

export function computeReviseDiffPct(before: string, after: string): number {
  const a = before.trim();
  const b = after.trim();
  const totalLen = a.length + b.length;
  if (totalLen === 0) return 0;
  const diff = diffTextBlocks(a, b);
  return Math.min(100, Math.max(0, Math.round((diff.changedChars / totalLen) * 100)));
}

export async function reviseResponse(request: Request): Promise<Response> {
  const c = await caller(request);
  if (c instanceof Response) return c;
  const rawBody = await parseAiJson(request, null);
  if (!rawBody.ok) return rawBody.response;
  const body = z.object({
    content: z.string().min(1).max(60000),
    instruction: z.string().max(2000).default(''),
    materialIds: z.array(z.string().uuid()).max(10).optional(),
    images: z.array(imageRefSchema).max(3).optional(),
    taskId: z.string().uuid().optional(),
    stepId: z.string().max(120).optional(),
    mode: z.enum(['polish', 'rewrite']).default('rewrite'),
    allowBuiltinFallback: z.boolean().optional(),
  }).safeParse(rawBody.data);
  if (!body.success || (!body.data.instruction.trim() && !body.data.materialIds?.length && !body.data.images?.length)) return fail('请先写下想怎么改，或引用资料/附上图片', 400);
  const gate = await checkBuiltinExecutionGate(c.db, {
    allowBuiltinFallback: body.data.allowBuiltinFallback,
    route: '/api/revise',
  });
  if (!gate.allowed) return fail(gate.message, gate.status);
  if (body.data.allowBuiltinFallback) {
    recordMetricEvent('ux_fallback', { route: '/api/revise' });
    void recordServerTrajectoryEvent(
      { event: 'ux.fallback.builtin', route: '/api/revise', ok: true, meta: { fallback: true, action: 'revise' } },
      { extraLogFields: { call: 'revise' } },
    );
  }
  return sse(async (send) => {
    const startedAt = Date.now();
    try {
      send('status', { message: `[${gate.engineLabel}] AI 正在按你的要求修改…` });
      const imgs = body.data.images ?? [];
      const revCtx = await assembleReviseContext(
        c.db,
        c.userId,
        body.data.taskId,
        body.data.stepId,
        undefined,
        body.data.materialIds ? { materialIds: body.data.materialIds } : undefined,
      );
      const { citedRefs: refs, loadedSkills, activePrefs } = revCtx;

      // 拆出正文主体与底部发布元信息（建议发布时间/配图/口径核对），避免 AI 重复改写或污染元信息块
      const instructionText = body.data.instruction.trim();
      const wantsMetaChange = /(发布时间|时间|配图|海报|二维码|口径|写法|备注)/.test(instructionText);
      const parts = splitBodyAndMeta(body.data.content);
      const targetBody = !wantsMetaChange && parts.meta ? parts.main : body.data.content;
      const modeGuidance =
        body.data.mode === 'polish'
          ? '本次为「轻度润色」：只修正病句、冗余和局部节奏，保留原有立意与大部分句式。'
          : '本次为「实质重写」：严禁只做换几个近义词的假修改，也禁止写成平铺直叙的流水账！必须围绕修改要求明显重构切入角度、开头抓手、段落推进与收尾力度，让老板一眼看出这版和上一版的实质差异。';

      let shown = 0;
      const out = await askJson({
        name: 'revision',
        ownerId: c.userId,
        parse: (v) => z.object({ content: z.string(), note: z.string() }).parse(v),
        schema: { type: 'object', properties: { content: { type: 'string' }, note: { type: 'string' } }, required: ['content', 'note'], additionalProperties: false },
        onText: (full) => { const text = partialString(full, 'content'); if (text.length - shown >= 24) { shown = text.length; send('delta', { text }); } },
        system: `你是老板的文字助理。按“修改要求”（以及提供的“参考资料”、“老板已确认的表达与改稿偏好”和“本步可参考的 Skill（目标、验收标准、红线与可选参考路径）”）改写“原文”。\n${modeGuidance}\ncontent 返回改好的完整正文（纯文本，保持清晰分段，不使用 Markdown 符号，且不要额外拼上发布时间/配图建议等底栏备注）；note 用一句话直接说清这次改了哪 1–2 个具体点（不要说空话）。只能依据原文、修改要求、参考资料和附带图片，不编造事实、数字、案例或承诺。${GUARD}`,
        user: {
          修改要求: instructionText || '结合附带的参考资料和图片补全或修改原文。',
          修改强度: body.data.mode === 'polish' ? '轻度润色' : '实质重写（拒绝微调式流水账）',
          ...(activePrefs.length ? { 老板已确认的表达与改稿偏好: activePrefs } : {}),
          ...(loadedSkills.length === 1
            ? {
                '本步可参考的 Skill（目标、验收标准、红线与可选参考路径）': {
                  参考路径声明: SKILL_REFERENCE_PATH_DECLARATION,
                  名称: loadedSkills[0]!.名称,
                  说明: loadedSkills[0]!.规范,
                },
              }
            : loadedSkills.length > 1
              ? {
                  '本步可参考的 Skill（目标、验收标准、红线与可选参考路径）': {
                    参考路径声明: SKILL_REFERENCE_PATH_DECLARATION,
                    清单: loadedSkills.map((sk) => ({ 名称: sk.名称, 说明: sk.规范 })),
                  },
                }
              : {}),
          ...(refs.length ? { 参考资料: refs } : {}),
          ...(imgs.length ? { 附带图片: imgs.map((x) => x.name) } : {}),
          原文: targetBody,
        },
        ...(imgs.length ? { images: imgs } : {}),
      });
      const finalContent =
        !wantsMetaChange && parts.meta
          ? joinBodyAndMeta(out.content.trim(), parts.meta, parts.separator || '\n\n---\n')
          : out.content.trim();
      const diffPct = computeReviseDiffPct(targetBody, out.content);
      const lazy = body.data.mode === 'rewrite' && diffPct < 25;
      const metaPreserved = !parts.meta
        ? true
        : !wantsMetaChange
          ? finalContent.includes(parts.meta)
          : splitBodyAndMeta(finalContent).meta.length > 0;
      const ms = Math.max(0, Date.now() - startedAt);
      recordMetricEvent('ai_quality_revise', { lazyRewrite: lazy });
      void recordServerTrajectoryEvent(
        {
          event: 'ai.quality.revise',
          route: '/api/revise',
          ok: true,
          ms,
          meta: {
            mode: body.data.mode,
            diffPct,
            lazy,
            engine: normalizeEngineTag(gate.engineLabel),
          },
        },
        { extraLogFields: { metaPreserved } },
      );
      send('done', {
        content: finalContent.slice(0, 60000),
        note: out.note.trim().slice(0, 500),
        engineLabel: gate.engineLabel,
      });
    } catch (error) { send('error', { message: explain(error) }); }
  }, 'revise');
}

// 四个板块共用的对话助手：只回答和提方案。方案由老板在页面上点头后才生效；知识库的分类方案写进“待确认”。
const SURFACES = ['home', 'tasks', 'sop', 'knowledge'] as const;
const SURFACE_LABEL: Record<(typeof SURFACES)[number], string> = { home: '首页', tasks: '任务清单', sop: '业务 SOP', knowledge: '知识库' };
const assistantOutput = z.object({
  reply: z.string(), suggestions: z.array(z.string()),
  task_changes: z.array(z.object({ n: z.number().int(), project: z.string(), priority: z.enum(PRIORITIES), horizon: z.enum(HORIZONS) })),
  kb_changes: z.array(z.object({ n: z.number().int(), category: z.string() })),
  task_new: z.array(z.string()).catch([]).default([]), task_delete: z.array(z.number()).catch([]).default([]),
  sop_action: z.enum(['none', 'create', 'update']).default('none'),
  sop_title: z.string().default(''),
  sop_purpose: z.string().default(''),
  sop_steps: z.array(aiStep), sop_note: z.string(),
});
const assistantJson = {
  type: 'object',
  properties: {
    reply: { type: 'string' }, suggestions: { type: 'array', items: { type: 'string' } },
    task_changes: { type: 'array', items: { type: 'object', properties: { n: { type: 'integer' }, project: { type: 'string' }, priority: { type: 'string', enum: [...PRIORITIES] }, horizon: { type: 'string', enum: [...HORIZONS] } }, required: ['n', 'project', 'priority', 'horizon'], additionalProperties: false } },
    kb_changes: { type: 'array', items: { type: 'object', properties: { n: { type: 'integer' }, category: { type: 'string' } }, required: ['n', 'category'], additionalProperties: false } },
    task_new: { type: 'array', items: { type: 'string' } }, task_delete: { type: 'array', items: { type: 'integer' } },
    sop_action: { type: 'string', enum: ['none', 'create', 'update'] },
    sop_title: { type: 'string' },
    sop_purpose: { type: 'string' },
    sop_steps: { type: 'array', items: stepJson }, sop_note: { type: 'string' },
  },
  required: ['reply', 'suggestions', 'task_changes', 'kb_changes', 'task_new', 'task_delete', 'sop_action', 'sop_title', 'sop_purpose', 'sop_steps', 'sop_note'], additionalProperties: false,
};
const SURFACE_RULES: Record<(typeof SURFACES)[number], string> = {
  home: `老板现在在首页。你可以依据“任务”告诉他现在有哪些事在等他、建议先处理哪件，并说明理由。如果老板明确要求你帮他起草或新建一套业务 SOP，可以直接提新建 SOP 方案：把 sop_action 设为 "create"，填好 sop_title（简短业务名）、sop_purpose（什么情况下用它）、sop_steps（完整步骤，参考 ${STEP_RULES}）和 sop_note（一句话说明这套流程怎么起草的，结合“参考草稿”和“知识库文件”但只用已有事实）；否则 sop_action 填 "none"、sop_title/sop_purpose/sop_note 填空字符串、sop_steps 填空数组。task_changes、kb_changes 都填空数组。老板想交代一件具体的事去跑时，请他写进页面中间的输入框。`,
  tasks: `老板现在在任务清单。你可以帮他整理任务的结构：归到哪个项目（project）、优先级（priority：high/medium/low）、长期还是短期（horizon：short/long）。要调整时，把有变化的任务写进 task_changes（n 是任务编号，三项都要填，不想改的项照抄原值）；只是回答问题时 task_changes 填空数组。项目名用 12 字以内的业务词，尽量沿用已有项目；project 填空字符串表示“${UNGROUPED}”。老板明确说要新建一件事时，把每件事写成一句完整的交代放进 task_new（最多 3 件，写清要做什么、给谁用，沿用老板的原话，不要自己加要求）；老板明确说要删掉某几件任务时，把它们的任务编号放进 task_delete（只填老板点名或按他给的条件能确定的，拿不准就不填，在 reply 里问清楚）。老板没提就把 task_new、task_delete 填空数组。你不能合并任务，也不能改任务的进度和成果；新建和删除你都只是列出来，老板在页面上逐项点了才会做，删除还会再让他核对一次。如果老板明确要求帮他起草一套新 SOP，也可以把 sop_action 设为 "create" 并填好 sop_title、sop_purpose、sop_steps 和 sop_note（规则同业务 SOP）；否则 sop_action 填 "none"、sop_title/sop_purpose/sop_note 填空字符串、sop_steps 填空数组。kb_changes 填空数组。reply 里说清这次打算怎么调、动了几件；方案要老板点“就这么定”才生效。`,
  sop: `老板现在在业务 SOP。你可以做两件事：
1）新建一套 SOP：当老板说要新建/起草一套 SOP、或者当前“正在调整的 SOP”为空而老板描述了一套想做的流程时，把 sop_action 设为 "create"，填好 sop_title（简短业务名称，15 字以内）、sop_purpose（什么情况下用它，一句话）、sop_steps（完整、可执行、贴合“参考草稿”和“知识库文件”的步骤列表，通常 3–6 步）和 sop_note（一句话说明起草依据和建议老板重点核对哪一步）。新建前先看“我的SOP”，如果已有同类 SOP 且老板没说要另建一套，优先提醒复用或改旧版。
2）修改已有 SOP：当“正在调整的 SOP”不为空且老板要求改步骤时，把 sop_action 设为 "update"，在 sop_steps 里返回改好后的完整步骤列表（没被提到的步骤原样保留，顺序不变），sop_title 照抄原名，sop_purpose 可填修改后的适用情况或留空，sop_note 用一句话写这次改了什么。
${STEP_RULES}
只是回答问题或逐条评审建议、还不产出步骤方案时，sop_action 填 "none"、sop_steps 填空数组、sop_title/sop_purpose/sop_note 填空字符串。新建和改动都只提方案，要老板在页面上点确认才会保存为“试跑中”，不会直接固化。task_changes、kb_changes 填空数组。`,
  knowledge: `老板现在在知识库。你可以给知识库文件提分类方案，老板确认之前不会生效。规则：按“这份资料在业务里拿来干什么”分，不按文件格式分；分类写成“一级/二级”或“一级/二级/三级”，最多三层；一级分类优先用预置分类：${PRESET_CATEGORIES.join('、')}；这些都装不下时才新增一级分类，并在 reply 里说明为什么要加、请老板确认；每份文件只放一个分类，判断不了的放“${UNSORTED}”。“当前方案”是你上一轮提出、老板还在审的方案：老板只提局部意见时只改他提到的部分，kb_changes 里只返回有变化的文件；第一次整理或要求重来时返回全部文件。如果老板明确要求根据知识库文件帮他起草一套新 SOP，也可以把 sop_action 设为 "create" 并填好 sop_title、sop_purpose、sop_steps 和 sop_note（规则同业务 SOP），同时 kb_changes 填空数组。只是回答问题时 kb_changes 和 sop_steps 都填空数组、sop_action 填 "none"、sop_title/sop_purpose/sop_note 填空字符串。task_changes 填空数组。“资料之间还没对齐的冲突”是系统查出来、等老板定的：老板问起时用大白话讲清两份资料各怎么说、你建议以哪份为准和理由；以哪份为准只能他在页面上方的冲突卡片里点，你不能替他定，也不要自己编出清单之外的冲突。没有这一项就说明目前没查到冲突。`,
};

export async function assistantResponse(request: Request): Promise<Response> {
  const c = await caller(request);
  if (c instanceof Response) return c;
  const rawBody = await parseAiJson(request, null);
  if (!rawBody.ok) return rawBody.response;
  const body = z.object({
    surface: z.enum(SURFACES),
    message: z.string().max(2000).default(''),
    taskId: z.string().uuid().nullable().default(null),
    playbookId: z.string().uuid().nullable().default(null),
    sessionId: z.string().max(40).nullable().optional(),
    sessionTitle: z.string().max(80).optional(),
    materialIds: z.array(z.string().uuid()).max(10).default([]),
    images: z.array(imageRefSchema).max(3).default([]),
    allowBuiltinFallback: z.boolean().optional(),
  }).safeParse(rawBody.data);
  if (!body.success || (!body.data.message.trim() && !body.data.materialIds.length && !body.data.images.length)) return fail('请先写下想说的话，或引用资料/附上图片', 400);
  const gate = await checkBuiltinExecutionGate(c.db, {
    allowBuiltinFallback: body.data.allowBuiltinFallback,
    route: '/api/assistant',
  });
  if (!gate.allowed) return fail(gate.message, gate.status);
  const { db, userId } = c; const { surface, materialIds, images } = body.data;
  const message = body.data.message.trim() || (materialIds.length ? '请结合我引用的资料帮我看一下' : '请结合我附上的图片帮我看一下');
  return sse(async (send) => {
    try {
      send('status', { message: `[${gate.engineLabel}] AI 正在看这个板块里的内容…` });
      const [chat, lightTasks, loadedPbs, stRes, skRes] = await Promise.all([
        db.from('workbench_chat_messages').select('id,surface,role,content').is('task_id', null).order('created_at', { ascending: false }).limit(80),
        listTasksLightweight(db, userId, { limit: 200 }),
        loadBusinessPlaybooksWithSteps(db, userId, { includeSystemVersions: true }),
        db.from('workbench_settings').select('kb').maybeSingle(),
        db.from('workbench_skills').select('id,name,description').order('created_at', { ascending: false }).limit(80),
      ]);
      if (chat.error) throw new Error('读取内容失败，请稍后再试');
      const assistantSkills = skRes.data ?? [];
      const assistantSkillById = new Map<string, SkillRef>(assistantSkills.map((s) => [s.id, { id: s.id, name: s.name }]));
      const kbData = kbShape.parse(stRes.data?.kb ?? {});
      const rawChat = chat.data ?? [];
      const sessionRec = body.data.sessionId ? kbData.chatSessions.find((s) => s.scope === surface && s.id === body.data.sessionId) : null;
      const history = body.data.sessionId
        ? (sessionRec ? rawChat.filter((m) => sessionRec.messageIds.includes(m.id)).slice(0, 12) : [])
        : rawChat.slice(0, 12);
      const rows = lightTasks.tasks.map((t) => ({ ...t, st: t.state }));
      const taskList = rows.map((t, i) => ({
        n: i + 1, 名称: t.st.sample ? `${t.title}（示例演示）` : t.title, 状态: STAGE_LABEL[stageOf(t.st)], 项目: t.project || UNGROUPED, priority: t.priority, horizon: t.horizon,
        进度: `${t.st.steps.filter((s) => s.status === 'done').length}/${t.st.steps.length}`, 等老板决定: t.st.decisions.filter((d) => !d.resolved).map((d) => d.title), 最近变动: t.updated_at.slice(0, 10),
      }));
      const context: Record<string, unknown> = { 我的SOP: loadedPbs.playbooks.map((p) => ({ 名称: p.title, 状态: p.status === 'fixed' ? '已固化' : '试跑中', 适用情况: p.purpose })) };
      if (materialIds.length) {
        const citedRes = await db.from('workbench_materials').select('title,category,content').is('deleted_at' as never, null).in('id', materialIds);
        if (!citedRes.error && citedRes.data?.length) {
          let budget = 20000;
          const refs = citedRes.data.map((m) => { const content = m.content.slice(0, Math.min(6000, Math.max(0, budget))); budget -= content.length; return { 标题: m.title, 分类: m.category || UNSORTED, 内容: content }; }).filter((m) => m.内容);
          if (refs.length) context['老板本次引用的资料'] = refs;
        }
      }
      if (images.length) context['老板本次附带的图片'] = images.map((im) => im.name);
      const focus = rows.find((t) => t.id === body.data.taskId);
      if (focus) context['老板正在看的任务'] = { 名称: focus.title, 目标: focus.st.understanding.goal, 步骤: focus.st.steps.map((s) => `${s.title}（${s.status === 'done' ? '已完成' : s.status === 'doing' ? '进行中' : '还没开始'}）`), 已有成果: focus.st.outputs.map((o) => o.title) };
      let files: { id: string; proposed_category: string | null; category: string }[] = [];
      let playbook: { id: string; title: string; purpose: string; steps: WorkflowStep[] } | undefined;
      if (surface === 'home' || surface === 'tasks') { context['任务'] = surface === 'home' ? taskList.slice(0, 60) : taskList; context['已有项目'] = [...new Set(rows.map((t) => t.project).filter(Boolean))]; }
      if (surface === 'sop' || surface === 'home') {
        const p = surface === 'sop' ? loadedPbs.allPlaybooks.find((x) => x.id === body.data.playbookId) : undefined;
        if (p) {
          const ver = loadedPbs.versionMap.get(p.id);
          const steps = ver?.steps ?? [];
          if (steps.length) { playbook = { id: p.id, title: p.title, purpose: p.purpose, steps }; context['正在调整的 SOP'] = { 名称: p.title, 版本: ver?.version ?? p.current_version, 适用情况: p.purpose, 步骤: steps.map(({ id: _id, ...rest }) => rest) }; }
        }
        if (surface === 'sop' && !playbook) context['正在调整的 SOP'] = null;
        context['参考草稿'] = BUILTIN_PLAYBOOKS.map((b) => ({ 名称: b.title, 适用情况: b.when, 步骤: b.steps.map((x) => ({ 名称: x.title, 要求: x.detail.slice(0, 120), 需先补充: x.ask || null, 类型: x.kind, 需确认: x.requiresConfirmation, 有疑问当场停: x.pauseOnQuestion, 产出物: x.outputName || x.output, 归档路径: x.outputPath })) }));
        const kbRef = await db.from('workbench_materials').select('kind,title,category,content').is('deleted_at' as never, null).order('updated_at', { ascending: false }).limit(40);
        if (!kbRef.error && kbRef.data?.length) {
          const kbCats = [...new Set(kbRef.data.map((m) => m.category).filter(Boolean))];
          if (kbCats.length) context['知识库已有分类'] = kbCats.slice(0, 30);
          context['知识库文件'] = kbRef.data.filter((m) => m.kind === 'knowledge').slice(0, 25).map((m) => ({ 标题: m.title, 分类: m.category || UNSORTED, 开头: m.content.slice(0, 120) }));
          const biz = kbRef.data.filter((m) => m.kind === 'business').slice(0, 10).map((m) => ({ 标题: m.title, 内容: m.content.slice(0, 160) }));
          if (biz.length) context['我的业务'] = biz;
        }
      }
      if (surface === 'knowledge') {
        const ms = await db.from('workbench_materials').select('id,kind,path,title,category,proposed_category,content').is('deleted_at' as never, null).order('path').limit(400);
        if (ms.error) throw new Error('读取知识库失败，请稍后再试');
        const all = ms.data ?? [];
        const kb = all.filter((m) => m.kind === 'knowledge').slice(0, 300); files = kb;
        context['知识库文件'] = kb.map((f, i) => ({ n: i + 1, 本地路径: f.path || '（任务中上传）', 标题: f.title, 已固化的分类: f.category || null, 当前方案: f.proposed_category, 开头: f.content.slice(0, 160) }));
        const st = await db.from('workbench_settings').select('kb').maybeSingle();
        const clashes = openConflicts(kbShape.parse(st.data?.kb ?? {}).conflicts);
        if (clashes.length) context['资料之间还没对齐的冲突'] = clashes.slice(0, 20).map((c) => ({ 关于: c.topic, 甲: `《${c.a.title}》写「${c.a.quote}」`, 乙: `《${c.b.title}》写「${c.b.quote}」`, 哪里对不上: c.why }));
        context['已填写的资料'] = { 我的业务: all.filter((m) => m.kind === 'business').map((m) => m.title).slice(0, 40), 客户资料份数: all.filter((m) => m.kind === 'client').length };
      }
      if (surface === 'knowledge' || surface === 'sop' || surface === 'tasks') {
        const [{ formatSystemSopPromptBlock }, { loadActiveSystemSopForSurface }] = await Promise.all([
          import('./system-default-sops'),
          import('./system-default-sops.server'),
        ]);
        const sysSop = await loadActiveSystemSopForSurface(db, surface).catch(() => null);
        if (sysSop) {
          context['当前板块整理参考 SOP'] = formatSystemSopPromptBlock(sysSop.def, sysSop.title, sysSop.version, sysSop.steps);
        }
      }
      send('status', { message: 'AI 正在想…' });
      let shown = 0; let turn = 0;
      const out = await askJson({
        name: 'assistant_turn', ownerId: userId, schema: assistantJson,
        // 说“改了步骤”却没交出改过的步骤：带着原因让它改一次；仍没有就不出方案。
        parse: (v) => {
          const o = assistantOutput.parse(v); turn += 1;
          if (turn === 1 && o.sop_action === 'create' && (!o.sop_title.trim() || !o.sop_steps.length)) {
            throw new Error('sop_action 是 create，必须同时填写 sop_title 和至少 1 步 sop_steps；如果不新建 SOP，就把 sop_action 设为 none，reply 里也不要说已经起草好方案');
          }
          if (turn === 1 && playbook && (o.sop_action === 'update' || (o.sop_action !== 'create' && o.sop_note.trim())) && !(o.sop_steps.length && hasDiff(diffSteps(playbook.steps, o.sop_steps)))) {
            throw new Error('sop_note 说改了步骤，但 sop_steps 里没有体现。要改就在 sop_steps 里写出改好之后的完整步骤；不改就把 sop_action 设为 none、sop_note 填空字符串、sop_steps 填空数组，reply 里也不要说已经改了');
          }
          return o;
        },
        onText: (full) => { const text = partialString(full, 'reply'); if (text.length - shown >= 16) { shown = text.length; send('delta', { text }); } },
        system: `你是一人公司老板的工作台业务助手。老板用大白话和你说话，你帮他调整当前板块里已有的东西。\n通用规则：\n0. 不在任务清单板块时，task_new、task_delete 一律填空数组。\n1. reply 用口语回答，三五句以内，先说结论；不使用 Markdown 符号，不使用 Agent、节点、Schema、Prompt 等技术词。\n2. 你只提方案，不替老板做决定：任何调整都要他在页面上点头才生效；对外发布、联系客户、花钱永远只能他本人确认。\n3. suggestions 给 2–4 条老板接下来最可能想说的话，每条 16 个字以内，写成他的口吻，可以直接点了发给你；要具体到当前内容，不要泛泛的“还有别的吗”。不要给“就这么定”“确认”“不采用”这类表态的话：确认方案只能点页面上的按钮。\n4. 只依据给你的内容回答，没有的不要猜。“之前的对话”是当前会话里的记录，可以用来理解上下文。\n5. 若上下文包含「当前板块整理参考 SOP」，提出分类、命名、拆分、SOP 调整或任务整理建议时，严格遵循该 SOP 当前生效版本的步骤与约定。\n6. ${SURFACE_RULES[surface]}\n7. ${GUARD}`,
        user: { 老板这次说的: message, 之前的对话: [...history].reverse().map((m) => ({ 板块: SURFACE_LABEL[m.surface as (typeof SURFACES)[number]] ?? m.surface, 谁: m.role === 'user' ? '老板' : '你', 内容: m.content.slice(0, 600) })), 已有的Skill: assistantSkills.map((s) => ({ id: s.id, 名称: s.name, 说明: s.description.slice(0, 140) })), ...context },
        ...(images.length ? { images } : {}),
      });
      const reply = out.reply.trim().slice(0, 4000) || '我看过了，暂时没有要调整的。';
      const suggestions = out.suggestions.map((x) => x.trim().slice(0, 40)).filter(Boolean).slice(0, 4);
      // 任务清单：只返回方案，不在这里改动任何任务。
      const layout: LayoutChange[] = surface !== 'tasks' ? [] : out.task_changes.flatMap((ch) => {
        const t = rows[ch.n - 1]; if (!t) return [];
        const project = cleanProject(ch.project);
        return project === t.project && ch.priority === t.priority && ch.horizon === t.horizon ? [] : [{ id: t.id, project, priority: ch.priority, horizon: ch.horizon }];
      });
      let kbChanged = 0;
      if (surface === 'knowledge' && out.kb_changes.length) {
        const next = new Map<string, string>();
        for (const ch of out.kb_changes) {
          const f = files[ch.n - 1]; if (!f) continue;
          const category = cleanCategory(ch.category) || UNSORTED;
          if (category !== f.proposed_category) { next.set(f.id, category); kbChanged += 1; }
        }
        if (kbChanged) {
          // 方案一旦开始，其余文件也进入“待确认”，保持它们原来的位置。
          const untouched = files.filter((f) => f.proposed_category === null && !next.has(f.id));
          for (const f of untouched) { next.set(f.id, f.category || UNSORTED); }
          try {
            await KnowledgeRepository.moveOrRenamePath(db, userId, {
              kind: 'propose_categories',
              items: [...next.entries()].map(([id, category]) => ({ id, category })),
            });
          } catch {
            throw new Error('方案没有保存成功，请再试一次');
          }
        }
      }
      // 以步骤为准：新建 SOP 必须有名称和步骤；修改已有 SOP 必须和当前步骤有实质差异。每个板块的对话都能起草 SOP。
      const canCreateSop = (surface === 'sop' || surface === 'home' || surface === 'knowledge' || surface === 'tasks') && out.sop_action === 'create' && out.sop_steps.length > 0 && !!out.sop_title.trim();
      const stepDiff = !canCreateSop && surface === 'sop' && playbook && out.sop_steps.length ? diffSteps(playbook.steps, out.sop_steps) : null;
      const sop = canCreateSop
        ? {
            mode: 'create' as const,
            playbookId: null,
            title: out.sop_title.trim().slice(0, 120),
            purpose: out.sop_purpose.trim().slice(0, 500),
            note: (out.sop_note.trim() || '按对话起草的新 SOP，待审定试跑').slice(0, 500),
            steps: withIds(out.sop_steps.slice(0, 20), `c${Date.now().toString(36)}-`, assistantSkillById),
          }
        : playbook && stepDiff && hasDiff(stepDiff)
          ? {
              mode: 'update' as const,
              playbookId: playbook.id,
              title: playbook.title,
              purpose: out.sop_purpose.trim().slice(0, 500) || playbook.purpose,
              note: `${out.sop_note.trim() || '按对话调整了步骤'}（${describeDiff(stepDiff)}）`.slice(0, 500),
              steps: withIds(restoreSteps(playbook.steps, out.sop_steps).slice(0, 20), `a${Date.now().toString(36)}-`, assistantSkillById),
            }
          : null;
      const now = Date.now();
      const saved = await db.from('workbench_chat_messages').insert([
        { owner_id: userId, surface, role: 'user', content: message, suggestions: json([]), created_at: new Date(now).toISOString() },
        { owner_id: userId, surface, role: 'ai', content: reply, suggestions: json(suggestions), created_at: new Date(now + 1).toISOString() },
      ]).select('id,surface,role,content,suggestions,created_at');
      if (saved.error) { log('error', 'chat.save_failed', { error: saved.error.message.slice(0, 300) }); throw new Error('对话没有保存成功，请再试一次'); }
      const sessionId = body.data.sessionId?.trim() || crypto.randomUUID().slice(0, 12);
      const savedIds = (saved.data ?? []).map((m) => m.id);
      const chatSessions = await saveChatSession(db, userId, { sessionId, scope: surface, title: body.data.sessionTitle?.trim() || makeSessionTitle(message), messageIds: savedIds });
      // 新建 / 删除只是清单：这里不建也不删，等机主在页面上逐项点。
      const taskPlan = surface === 'tasks' ? settleTaskProposal(out, rows.map((t) => t.id)) : { create: [], remove: [] };
      send('done', { messages: saved.data, layout, sop, kbChanged, taskPlan, sessionId, engineLabel: gate.engineLabel, ...(chatSessions ? { chatSessions } : {}) });
    } catch (error) { send('error', { message: explain(error) }); }
  }, 'assistant');
}

// 每周修改偏好汇总（统一走 askJson → 正式站内置 DeepSeek 中转，绝不改走 Lovable AI Gateway）。
// 只提议进待确认队列，绝不自动改写 SOP，也绝不编造不存在的改稿记录。
const prefSuggestionSchema = z.object({
  category: z.string(),
  rule: z.string(),
  rationale: z.string(),
  target_step_title: z.string(),
  evidence_count: z.number().int().min(1),
  evidence_indexes: z.array(z.number().int().min(0)),
});
const prefSummaryOutput = z.object({
  summary: z.string(),
  suggestions: z.array(prefSuggestionSchema),
});
const prefSummaryJson = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: [...MEMORY_CATEGORIES] },
          rule: { type: 'string' },
          rationale: { type: 'string' },
          target_step_title: { type: 'string' },
          evidence_count: { type: 'integer' },
          evidence_indexes: { type: 'array', items: { type: 'integer' } },
        },
        required: ['category', 'rule', 'rationale', 'target_step_title', 'evidence_count', 'evidence_indexes'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'suggestions'],
  additionalProperties: false,
};

export type PreferenceSuggestionCandidate = z.infer<typeof prefSuggestionSchema>;

// 严格证据溯源：只保留至少命中 1 条有效 evidence_indexes 的偏好建议；绝不为无依据规则伪造 evidence[0]。
export function buildGroundedPreferenceInputs(
  suggestions: readonly PreferenceSuggestionCandidate[],
  evidence: readonly MemoryEvidenceItem[],
  opts: {
    playbookId: string | null;
    windowDays: number;
    maxItems?: number;
    maxEvidencePerItem?: number;
    usePickedEvidenceCount?: boolean;
  },
): { inputs: ProposeTuningInput[]; droppedUngrounded: number } {
  const maxItems = opts.maxItems ?? 8;
  const maxEvidence = opts.maxEvidencePerItem ?? 5;
  const inputs: ProposeTuningInput[] = [];
  let droppedUngrounded = 0;

  for (const s of suggestions.slice(0, maxItems)) {
    const rule = s.rule.trim().slice(0, 600);
    if (!rule) continue;
    const pickedEvidence = [...new Set(s.evidence_indexes)]
      .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < evidence.length)
      .slice(0, maxEvidence)
      .map((idx) => evidence[idx]!);
    if (!pickedEvidence.length) {
      droppedUngrounded += 1;
      continue;
    }
    inputs.push({
      rule,
      target: 'preference',
      category: s.category,
      rationale: s.rationale,
      playbookId: opts.playbookId,
      stepTitle: s.target_step_title.trim().slice(0, 120),
      source: 'ai_weekly',
      evidence: pickedEvidence,
      evidenceCount: opts.usePickedEvidenceCount
        ? pickedEvidence.length
        : Math.max(1, Math.min(99, s.evidence_count || pickedEvidence.length)),
      windowDays: opts.windowDays,
    });
  }
  return { inputs, droppedUngrounded };
}

export async function summarizePreferencesResponse(request: Request): Promise<Response> {
  const c = await caller(request);
  if (c instanceof Response) return c;
  const rawBody = await parseAiJson(request, {});
  if (!rawBody.ok) return rawBody.response;
  const body = z.object({
    playbookId: z.string().uuid().nullable().default(null),
    windowDays: z.number().int().min(1).max(90).default(7),
  }).safeParse(rawBody.data);
  if (!body.success) return fail('汇总参数不对，请刷新后重试', 400);

  return sse(async (send) => {
    try {
      send('status', { message: '正在读取近期的成果改稿、补充意见与改稿台账…' });
      const { playbookId, windowDays } = body.data;
      const { collected, targetPlaybook, targetSteps, existingMemories } = await collectServerPreferenceEvidence(
        c.db,
        c.userId,
        { playbookId, windowDays },
      );

      if (!collected.evidence.length) {
        send('done', {
          empty: true,
          summary: `最近 ${windowDays} 天没有找到真实任务的人工改稿对比、补充意见或改稿台账，暂未消耗模型额度。`,
          created: [],
          skippedDuplicate: 0,
          stats: collected.stats,
        });
        return;
      }

      send('status', { message: `找到 ${collected.evidence.length} 条改稿与台账证据，正在提炼重复偏好…` });
      const indexedEvidence = collected.evidence.map((e, index) => ({
        编号: index,
        日期: e.date,
        来源类型: e.sourceType === 'result_edit' ? '成果卡人工改稿' : e.sourceType === 'decision_note' ? '确认与重做补充意见' : e.sourceType === 'positive_exemplar' ? '正反馈标杆样张' : e.sourceType === 'pasted_pair' ? '粘贴改稿对比' : '知识库改稿台账',
        标题: e.title,
        ...(e.before ? { AI原稿: e.before, 老板改定: e.after } : { 内容摘录: e.snippet }),
      }));

      const l3 = await runL3Json(c, {
        name: 'summarize_preferences',
        ownerId: c.userId,
        schema: prefSummaryJson,
        parse: (v) => prefSummaryOutput.parse(v),
        system: `你是一人公司老板的记忆偏好分析师。请仔细阅读最近 ${windowDays} 天老板的真实成果改稿对比、补充意见和改稿台账，提炼出老板反复强调或明确展现的表达与写作偏好，放进台账建议区等待老板本人确认。
要求：
1. summary：一句话总结这批改稿里老板最核心的修改趋势（30–80 字）。
2. suggestions：最多提炼 6 条具体、可直接指导下次写作或写进 SOP 的规则（rule 写得像老板自己的口吻，具体可执行，不要写“提高质量”“更自然”这类空话）。
3. category 必须从 ${MEMORY_CATEGORIES.join('、')} 中选最贴切的一项。
4. evidence_indexes 必须填写上面“证据列表”中实际支撑该条偏好的整数编号（至少 1 个，绝不编造不存在的编号或原话）；evidence_count 填写该偏好在本批证据中真实出现的次数（≥ 1）。
5. 优先提炼重复出现 ≥ 2 次的偏好；若某条只出现 1 次但非常明确（例如禁词或明确结构要求），可保留并将 evidence_count 标为 1。
6. 对比“已存在的偏好记忆”，避免重复输出意思完全相同的规则。
7. target_step_title：若提供了 SOP 步骤列表，填最适合落入的步骤名称；否则留空字符串。
8. ${GUARD}`,
        user: {
          分析范围: targetPlaybook ? `业务 SOP「${targetPlaybook.title}」近 ${windowDays} 天` : `全部真实任务与改稿台账近 ${windowDays} 天`,
          ...(targetSteps.length ? { SOP步骤列表: targetSteps.map((s, i) => `${i + 1}. ${s.title}`) } : {}),
          已存在的偏好记忆: existingMemories.map((m) => m.rule).slice(0, 30),
          证据列表: indexedEvidence,
        },
      });
      if (!l3.ok) {
        send('done', {
          empty: true,
          summary: l3.reason,
          created: [],
          skippedDuplicate: 0,
          stats: collected.stats,
          engineLabel: l3.engineLabel,
        });
        return;
      }
      const out = l3.data;

      const { inputs, droppedUngrounded } = buildGroundedPreferenceInputs(out.suggestions, collected.evidence, {
        playbookId: targetPlaybook?.id ?? null,
        windowDays,
        maxItems: 8,
      });
      if (droppedUngrounded > 0) {
        log('info', 'memory.ungrounded_dropped', { source: 'summarize_preferences', dropped: droppedUngrounded });
      }
      const batch = inputs.length
        ? await proposeTuningBatch(c.db, c.userId, inputs, {
            playbookId: targetPlaybook?.id ?? null,
          })
        : { created: [], skippedDuplicate: 0, settledTargets: [] };

      send('done', {
        empty: false,
        summary: out.summary.trim().slice(0, 300),
        created: batch.created,
        skippedDuplicate: batch.skippedDuplicate,
        stats: collected.stats,
      });
    } catch (error) {
      send('error', { message: explain(error) });
    }
  });
}

// 机主自己提交「原稿 / 修改稿」：模型只对比这几组文字，提炼成待确认的写作偏好；确认前不生效，也不改 SOP。
export async function learnPreferencesResponse(request: Request): Promise<Response> {
  const c = await caller(request);
  if (c instanceof Response) return c;
  const rawBody = await parseAiJson(request, {});
  if (!rawBody.ok) return rawBody.response;
  const body = z.object({
    playbookId: z.string().uuid().nullable().default(null),
    pairs: z.array(editPairSchema).min(1).max(PAIR_LIMIT),
  }).safeParse(rawBody.data);
  if (!body.success) return fail('提交的内容不对：每次最多 5 组，每段最多 4000 字', 400);
  const pairs = usablePairs(body.data.pairs);
  if (!pairs.length) return fail('原稿和修改稿都要填，而且两边要有不一样的地方', 400);

  return sse(async (send) => {
    try {
      send('status', { message: '正在读取你已有的偏好…' });
      const { playbookId } = body.data;
      const [loadedPbs, memRes] = await Promise.all([
        loadBusinessPlaybooksWithSteps(c.db, c.userId, { includeSystemVersions: true }),
        c.db.from('workbench_memories').select('id,rule,status,playbook_id').neq('status', 'dismissed').limit(200),
      ]);
      if (memRes.error) throw new Error('读取工作台记录失败，请稍后再试');
      const targetPlaybook = playbookId ? loadedPbs.allPlaybooks.find((p) => p.id === playbookId) ?? null : null;
      if (playbookId && !targetPlaybook) throw new Error('没找到指定的业务 SOP');
      const targetSteps = targetPlaybook ? (loadedPbs.versionMap.get(targetPlaybook.id)?.steps ?? []) : [];
      const existingMemories = (memRes.data ?? []).filter((m) => !targetPlaybook || m.playbook_id === null || m.playbook_id === targetPlaybook.id);

      send('status', { message: `正在对比 ${pairs.length} 组原稿和修改稿，提炼你的写作偏好…` });
      const l3 = await runL3Json(c, {
        name: 'learn_preferences',
        ownerId: c.userId,
        schema: prefSummaryJson,
        parse: (v) => prefSummaryOutput.parse(v),
        system: `你是一人公司老板的写作偏好分析师。老板提交了几组「原稿」和他亲手改过的「修改稿」。请逐组对比改动之处，提炼出他稳定的写作偏好，放进待确认区等他本人确认。
要求：
1. summary：一句话说清这几组改动最核心的方向（30–80 字）。
2. suggestions：最多 6 条具体、下次写稿可以直接照做的规则。rule 写得像老板自己的口吻，说清“要怎么写 / 不要怎么写”，不要写“更自然”“提高质量”这类空话。
3. 只提炼写法上的偏好（语气、结构、用词、长度、开头结尾、产品怎么出现等）。只是事实更正的改动（改日期、人名、数字、错别字）不算偏好，不要输出。
4. 每条规则必须能在修改稿里找到对应的改动；找不到依据的不要写，宁可少写。
5. category 必须从 ${MEMORY_CATEGORIES.join('、')} 中选最贴切的一项。
6. evidence_indexes 填支撑这条规则的组编号（至少 1 个，不编造不存在的编号）；evidence_count 填有几组体现了这条偏好（≥ 1）。
7. 对比“已存在的偏好记忆”，意思相同的不要重复输出。
8. target_step_title：若提供了 SOP 步骤列表，填最适合落入的步骤名称；否则留空字符串。
9. ${GUARD}`,
        user: {
          适用范围: targetPlaybook ? `业务 SOP「${targetPlaybook.title}」` : '通用（所有业务）',
          ...(targetSteps.length ? { SOP步骤列表: targetSteps.map((st, i) => `${i + 1}. ${st.title}`) } : {}),
          已存在的偏好记忆: existingMemories.map((m) => m.rule).slice(0, 30),
          改稿对比: pairs.map((p, index) => ({ 编号: index, 原稿: p.before, 老板修改稿: p.after })),
        },
      });
      if (!l3.ok) throw new Error(l3.reason);
      const out = l3.data;

      const today = new Date().toISOString();
      const pairEvidence: MemoryEvidenceItem[] = pairs.map((p, idx) => ({
        date: today.slice(0, 10), sourceType: 'pasted_pair', title: `你提交的第 ${idx + 1} 组`,
        before: p.before.slice(0, 800), after: p.after.slice(0, 800), snippet: '',
      }));
      const { inputs, droppedUngrounded } = buildGroundedPreferenceInputs(out.suggestions, pairEvidence, {
        playbookId: targetPlaybook?.id ?? null,
        windowDays: 7,
        maxItems: 6,
        maxEvidencePerItem: PAIR_LIMIT,
        usePickedEvidenceCount: true,
      });
      if (droppedUngrounded > 0) {
        log('info', 'memory.ungrounded_dropped', { source: 'learn_preferences', dropped: droppedUngrounded });
      }
      const batch = inputs.length
        ? await proposeTuningBatch(c.db, c.userId, inputs, {
            playbookId: targetPlaybook?.id ?? null,
          })
        : { created: [], skippedDuplicate: 0, settledTargets: [] };
      log('info', 'memory.learned_from_pairs', { pairs: pairs.length, created: batch.created.length, skippedDuplicate: batch.skippedDuplicate });
      send('done', { summary: out.summary.trim().slice(0, 300), created: batch.created, skippedDuplicate: batch.skippedDuplicate });
    } catch (error) {
      send('error', { message: explain(error) });
    }
  });
}

// ── 调优：把一件事里的微调意见整理成可以沉淀的增量，并判断该存到哪（写作偏好 / SOP / 知识库 / Skill）。──
// 只产生提议（pending）；机主确认才生效。失败不自动重试。
const tuneJson = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['opinion', 'question'] },
    reply: { type: 'string' },
    items: { type: 'array', items: { type: 'object', properties: {
      said: { type: 'string' }, rule: { type: 'string' }, target: { type: 'string', enum: ['preference', 'sop', 'knowledge', 'skill'] },
      step_title: { type: 'string' }, ref_name: { type: 'string' }, category: { type: 'string' }, rationale: { type: 'string' },
      signal: { type: 'string', enum: ['positive', 'negative'] }, exemplar_snippet: { type: 'string' },
    }, required: ['said', 'rule', 'target', 'step_title', 'ref_name', 'category', 'rationale', 'signal', 'exemplar_snippet'], additionalProperties: false } },
  },
  required: ['kind', 'reply', 'items'], additionalProperties: false,
};

const TASK_ACTION_TYPES = ['none', 'back', 'redo', 'attach', 'edit_step', 'handoff_sop', 'handoff_knowledge', 'handoff_tasks'] as const;
export type TaskChatProposal = {
  type: Exclude<(typeof TASK_ACTION_TYPES)[number], 'none'>;
  summary: string;
  note: string;
  stepTitle: string;
};
const tuneSaySchema = tuneOutputSchema.extend({
  action_type: z.enum(TASK_ACTION_TYPES).catch('none').default('none'),
  action_summary: z.string().catch('').default(''),
  action_note: z.string().catch('').default(''),
  action_step_title: z.string().catch('').default(''),
});
const tuneSayJson = (() => {
  const base = JSON.parse(JSON.stringify(tuneJson)) as { properties: Record<string, unknown>; required: string[] };
  base.properties['action_type'] = { type: 'string', enum: [...TASK_ACTION_TYPES] };
  base.properties['action_summary'] = { type: 'string' };
  base.properties['action_note'] = { type: 'string' };
  base.properties['action_step_title'] = { type: 'string' };
  base.required.push('action_type', 'action_summary', 'action_note', 'action_step_title');
  return base;
})();

const tuneStepSchema = tuneOutputSchema.extend({ items: z.array(tuneItemSchema.extend({ from: z.array(z.number().int()).catch([]).default([]) })).max(8).default([]) });
const tuneStepJson = (() => {
  const base = JSON.parse(JSON.stringify(tuneJson)) as { properties: { items: { items: { properties: Record<string, unknown>; required?: string[] } } } };
  base.properties.items.items.properties['from'] = { type: 'array', items: { type: 'integer' } };
  if (base.properties.items.items.required) base.properties.items.items.required.push('from');
  return base;
})();

export async function tuneResponse(request: Request): Promise<Response> {
  const c = await caller(request);
  if (c instanceof Response) return c;
  const rawBody = await parseAiJson(request, {});
  if (!rawBody.ok) return rawBody.response;
  const body = z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('propose'), taskId: z.string().uuid() }),
    z.object({
      mode: z.literal('say'),
      taskId: z.string().uuid(),
      message: z.string().trim().min(1).max(2000),
      sessionId: z.string().max(40).nullable().optional(),
      sessionTitle: z.string().max(80).optional(),
      materialIds: z.array(z.string().uuid()).max(10).default([]),
      images: z.array(imageRefSchema).max(3).default([]),
      allowBuiltinFallback: z.boolean().optional(),
    }),
    z.object({ mode: z.literal('step'), taskId: z.string().uuid(), stepId: z.string().max(120) }),
    z.object({ mode: z.literal('polish'), text: z.string().trim().min(1).max(600), target: z.enum(TUNE_TARGETS), said: z.string().max(2000).default('') }),
  ]).safeParse(rawBody.data);
  if (!body.success) return fail('提交的内容不对，请刷新后重试', 400);
  const input = body.data;
  let sayEngineLabel = '内置 DeepSeek';
  if (input.mode === 'say') {
    const gate = await checkBuiltinExecutionGate(c.db, {
      allowBuiltinFallback: input.allowBuiltinFallback,
      route: '/api/tune:say',
    });
    if (!gate.allowed) return fail(gate.message, gate.status);
    sayEngineLabel = gate.engineLabel;
  }

  return sse(async (send) => {
    try {
      if (input.mode === 'polish') {
        send('status', { message: '正在润色这一条…' });
        const l3 = await runL3Json(c, {
          name: 'tune_polish',
          ownerId: c.userId,
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
          parse: (v) => z.object({ text: z.string().min(1).max(600) }).parse(v),
          system: `你帮一人公司老板把一条调优意见润色成一句下次可以直接照做的规则，要存到「${TARGET_LABEL[input.target]}」里。保留老板的意思和口吻，补全缺的主语和条件，说清“要怎么做 / 不要怎么做”；不加老板没说过的要求，不超过 120 字，不使用 Markdown。${GUARD}`,
          user: { 老板写的: input.text, ...(input.said ? { 当时的原话: input.said } : {}) },
        });
        if (!l3.ok) throw new Error(l3.reason);
        send('done', { text: l3.data.text.trim(), engineLabel: l3.engineLabel });
        return;
      }

      send('status', { message: '正在读这件事的经过…' });
      const loadedTask = await getTask(c.db, c.userId, input.taskId);
      if (!loadedTask) throw new Error('没找到这件事');
      const taskRow = loadedTask.row;
      const state = loadedTask.state;
      if (state.sample) throw new Error('示例任务不做调优');
      await (await import('./remarks.server')).ensureBackfilled(c.db, c.userId, { id: taskRow.id, created_at: taskRow.created_at ?? taskRow.updated_at }, state);
      const [loadedPlaybooks, memRes, skillRes, matRes] = await Promise.all([
        loadBusinessPlaybooksWithSteps(c.db, c.userId, { includeSystemVersions: true }),
        c.db.from('workbench_memories').select('id,rule,status,playbook_id').neq('status', 'dismissed').limit(200),
        c.db.from('workbench_skills').select('id,name,description').limit(50),
        c.db.from('workbench_materials').select('category').eq('kind', 'knowledge').is('deleted_at' as never, null).limit(400),
      ]);
      const playbook = state.playbookId
        ? loadedPlaybooks.allPlaybooks.find((p) => p.id === state.playbookId) ?? null
        : null;
      const allPlaybooks = loadedPlaybooks.playbooks.map((p) => ({ id: p.id, title: p.title, purpose: p.purpose }));
      const version = playbook ? loadedPlaybooks.versionMap.get(playbook.id) ?? null : null;
      const steps = version ? version.steps : state.steps.map(({ status: _s, ...s }) => s);
      const skills = (skillRes.data ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description }));
      const categories = [...new Set((matRes.data ?? []).map((m) => m.category).filter(Boolean))].slice(0, 60);
      const existing = (memRes.data ?? []).filter((m) => m.playbook_id === null || m.playbook_id === playbook?.id);

      // 主动检查：这一步刚确认，把机主在这一步里说过、还没整理的话过一遍，看哪些值得沉淀、该去哪。没说过话就不花模型。
      if (input.mode === 'step') {
        const { taskRemarks } = await import('./remarks.server');
        const remarks = await taskRemarks(c.db, input.taskId);
        const raw = remarks.filter((r) => r.status === 'raw' && (r.step_id === input.stepId || r.step_id === ''));
        if (!raw.length) { send('done', { reply: '', created: [], spent: false }); return; }
        send('status', { message: '正在看这一步里你说的话有没有值得记下来的…' });
        const lines = threadsOfTask(remarks).filter((g) => g.stepId === input.stepId || g.stepId === '').flatMap((g) => g.lines);
        const numbered = lines.map((r, i) => ({ r, n: i + 1 }));
        const l3 = await runL3Json(c, {
          name: 'tune_step', ownerId: c.userId, schema: tuneStepJson, parse: (v) => tuneStepSchema.parse(v),
          system: `你是一人公司老板的工作台业务助手。老板刚确认了一件事里的一步。下面是他在这一步里说过的话，按时间排成一条线：后一句常常是对前一句的追问、补充或纠正，要连起来理解，不要拆散成互不相干的意见；标着“已整理”的只作背景，不要再输出。\n逐句判断：只管这一次的（这条内容的日期、人名、数字、今天发几条、这次用哪张图）不输出；以后同类的事都该这样的，整理成 items，最多 ${TUNE_ITEM_LIMIT} 条。from 填它来自第几句（可以多句合成一条；追问并进它追问的那一条）。同一句话既说了一个事实又说了一个做法，可以拆成两条。\n老板回答 AI 问题时给出的业务事实和口径（价格、名额、时间、对外说法）：target 填 knowledge，ref_name 固定填「${'业务口径'}」，rule 写成一句完整的事实（带上问的是什么）。只有带着“AI当时问的”的那几句才可能是业务事实；老板的追问、反问、表示没看懂的话不是事实，不要整理成事实，把它并进它追问的那条意见里。\nkind 固定填 opinion。reply 用一句大白话说这一步你建议记下什么；没有值得记的就说没有。\n${TUNE_RULES}\n${GUARD}`,
          user: {
            这件事: taskRow.title, 刚确认的这一步: state.steps.find((st) => st.id === input.stepId)?.title ?? '',
            用的SOP: playbook ? playbook.title : '没有用固定的 SOP',
            我的全部SOP: allPlaybooks.map((p) => ({ 名称: p.title, 用途: p.purpose.slice(0, 100) })),
            SOP步骤: steps.map((st, i) => ({ 序号: i + 1, 名称: st.title, 要求: st.detail.slice(0, 300) })),
            已有的Skill: skills.map((s) => ({ 名称: s.name, 说明: s.description.slice(0, 120) })),
            知识库分类: categories,
            已有的规则: existing.map((m) => m.rule).slice(0, 30),
            老板在这一步里说的话: numbered.map(({ r, n }) => ({ 第几句: n, 场合: REMARK_KIND_LABEL[r.kind as keyof typeof REMARK_KIND_LABEL] ?? r.kind, ...(r.asked ? { AI当时问的: r.asked } : {}), 老板说: r.said, ...(r.status === 'raw' ? {} : { 状态: '已整理' }) })),
            这一步最后的成果: state.outputs.filter((o) => o.stepId === input.stepId).map((o) => ({ 标题: o.title, 内容: o.content.slice(0, 1200) })),
          },
        });
        if (!l3.ok) {
          send('done', { reply: l3.reason, created: [], kind: 'question', spent: false, engineLabel: l3.engineLabel });
          return;
        }
        const out = l3.data;
        const batchInputs: ProposeTuningInput[] = [];
        const sourcesByRemarkId = new Map<string, string[]>();
        const used = new Set<string>();
        for (const it of out.items.slice(0, TUNE_ITEM_LIMIT)) {
          const rule = it.rule.trim().slice(0, 600);
          const sources = it.from.flatMap((n) => { const hit = numbered.find((x) => x.n === n && x.r.status === 'raw'); return hit ? [hit.r] : []; });
          const src = sources[0];
          if (!rule || !src) continue;
          const said = sources.map((x) => (x.asked ? `问：${x.asked}\n答：${x.said}` : x.said)).join('\n').slice(0, 2000);
          const prev = sourcesByRemarkId.get(src.id) ?? [];
          sourcesByRemarkId.set(src.id, [...new Set([...prev, ...sources.map((x) => x.id)])]);
          batchInputs.push({
            rule,
            target: it.target,
            category: it.category,
            rationale: it.rationale,
            said,
            taskId: input.taskId,
            playbookId: playbook?.id ?? null,
            stepTitle: it.step_title,
            targetRef: it.ref_name,
            signal: it.signal,
            exemplarRef: it.exemplar_ref || `task:${input.taskId}`,
            exemplarSnippet: it.exemplar_snippet,
            source: 'task_step',
            evidenceCount: sources.length,
            windowDays: 7,
            remarkId: src.id,
          });
        }
        let created: unknown[] = [];
        if (batchInputs.length) {
          const batch = await proposeTuningBatch(c.db, c.userId, batchInputs, {
            playbookId: playbook?.id ?? null,
            taskId: input.taskId,
          });
          created = batch.created;
          for (const row of batch.created) {
            if (row.remark_id) {
              for (const id of sourcesByRemarkId.get(row.remark_id) ?? [row.remark_id]) {
                used.add(id);
              }
            }
          }
        }
        // 这一步的话都过了一遍：用上的记为已整理，其余记为只管这一次（原话仍留着，随时能翻）。
        const sortedIds = [...used]; const onceIds = raw.map((r) => r.id).filter((id) => !used.has(id));
        if (sortedIds.length) await c.db.from('workbench_remarks').update({ status: 'sorted' } as never).in('id', sortedIds);
        if (onceIds.length) await c.db.from('workbench_remarks').update({ status: 'once' } as never).in('id', onceIds);
        log('info', 'tune.step', { said: raw.length, created: created.length, once: onceIds.length });
        send('done', { reply: out.reply.trim().slice(0, 600), created, kind: 'opinion', spent: true });
        return;
      }

      const collected = collectPreferenceEvidence({ tasks: [{ id: taskRow.id, title: taskRow.title, updated_at: new Date().toISOString(), state }], materials: [], playbookId: null, windowDays: 90 });
      const hasFinalOutputs = state.outputs.some((o) => !o.held && o.items.length > 0);
      if (input.mode === 'propose' && !collected.evidence.length && !hasFinalOutputs) {
        send('done', { reply: '这件事里你没有改过稿，也没有补充过意见或定稿成果，这一轮没有可以沉淀的。想到什么可以直接在下面的聊天框里说。', created: [], spent: false });
        return;
      }

      send('status', { message: input.mode === 'say' ? '正在想这句话该记到哪、需不需要帮你操作这一页…' : '正在从你的修改和补充里找可以沉淀的…' });
      let sayCited: { 标题: string; 内容: string }[] = [];
      let sayHistory: { 谁: string; 内容: string }[] = [];
      if (input.mode === 'say') {
        const [citedRes, chatRes, stRes] = await Promise.all([
          input.materialIds.length ? c.db.from('workbench_materials').select('title,content').is('deleted_at' as never, null).in('id', input.materialIds) : Promise.resolve({ data: [], error: null }),
          c.db.from('workbench_chat_messages').select('id,role,content').eq('task_id', input.taskId).order('created_at', { ascending: false }).limit(40),
          c.db.from('workbench_settings').select('kb').maybeSingle(),
        ]);
        let budget = 16000;
        sayCited = (citedRes.data ?? []).map((m) => { const content = m.content.slice(0, Math.min(5000, Math.max(0, budget))); budget -= content.length; return { 标题: m.title, 内容: content }; }).filter((m) => m.内容);
        const kbNow = kbShape.parse(stRes.data?.kb ?? {});
        const scope = taskScope(input.taskId);
        const sRec = input.sessionId ? kbNow.chatSessions.find((s) => s.scope === scope && s.id === input.sessionId) : null;
        const rawHist = chatRes.data ?? [];
        const pickedHist = input.sessionId ? (sRec ? rawHist.filter((m) => sRec.messageIds.includes(m.id)).slice(0, 10) : []) : rawHist.slice(0, 10);
        sayHistory = [...pickedHist].reverse().map((m) => ({ 谁: m.role === 'user' ? '老板' : '你', 内容: m.content.slice(0, 400) }));
      }
      const doingStep = state.steps.find((s) => s.status === 'doing');
      const doingAt = state.steps.findIndex((s) => s.status === 'doing');
      const prevStep = state.steps[(doingAt >= 0 ? doingAt : state.steps.length) - 1];
      const canBackNow = (state.status === 'running' || state.status === 'waiting') && !!prevStep && state.outputs.some((o) => o.stepId === prevStep.id);
      let out: z.infer<typeof tuneOutputSchema>;
      let validProposal: TaskChatProposal | null = null;
      if (input.mode === 'say') {
        const sayOut = await askJson({
          name: 'tune_items', ownerId: c.userId, schema: tuneSayJson, parse: (v) => tuneSaySchema.parse(v),
          system: `你是一人公司老板的工作台业务助手。老板正在做一件事，在右侧对话栏里对你说了一句话。\n先判断 kind：是在提意见/要求/操作指令（opinion），还是只是在问问题（question）。\n你还可以提出一个「页面操作或跨板块流转提案」（只提方案，绝不自动执行，老板点确认按钮才生效）：\n- back：老板明确想倒退/回到上一步（仅当「能否回到上一步」为 true 时可用）。\n- redo：老板明确想按新要求重做当前正在等确认的这一步（action_note 写给 AI 的重做要求）。\n- attach：老板想把新条件/预设要求带进这件事接下来的步骤（action_note 写清晰条件）。\n- edit_step：当前还在「对齐理解」阶段，老板想修改某一步的预设要求（action_step_title 填步骤名称，action_note 填改后的要求）。\n- handoff_sop：老板想系统性地改造/新建业务 SOP，超出了单件任务的微调范围（action_note 写清带去业务 SOP 专门会话的上下文与目标）。\n- handoff_knowledge：老板想系统整理知识库、补写知识库资料或处理冲突，超出当前任务范围（action_note 写清带去知识库专门会话的上下文与目标）。\n- handoff_tasks：老板想批量整理任务清单、新建或调整多件任务排期（action_note 写清带去任务清单专门会话的上下文）。\n- none：只是普通聊天、问答，或只记录成调优意见即可，不需要操作页面或跨板块跳转。\naction_summary 用 20 字以内写清提案要干什么（action_type 为 none 时填空字符串）。\nreply 用口语回他，两三句以内，先说结论。不使用 Markdown 和技术词。\n如果是长期可复用的意见，同时整理成 1–3 条 items（仅针对当次页面操作时 items 可为空数组）。\n${TUNE_RULES}\n${GUARD}`,
          user: {
            这件事: taskRow.title,
            当前阶段: state.status === 'confirming' ? '对齐理解' : state.status === 'done' ? '已完成' : `正在处理第 ${doingAt >= 0 ? doingAt + 1 : state.steps.length} 步「${doingStep?.title ?? ''}」`,
            能否回到上一步: canBackNow,
            用的SOP: playbook ? playbook.title : '没有用固定的 SOP',
            我的全部SOP: allPlaybooks.map((p) => ({ 名称: p.title, 用途: p.purpose.slice(0, 100) })),
            SOP步骤: steps.map((st, i) => ({ 序号: i + 1, 名称: st.title, 要求: st.detail.slice(0, 300) })),
            已有的Skill: skills.map((s) => ({ 名称: s.name, 说明: s.description.slice(0, 120) })),
            知识库分类: categories,
            已有的规则: existing.map((m) => m.rule).slice(0, 30),
            ...(sayHistory.length ? { 本会话之前的对话: sayHistory } : {}),
            老板这次说的话: input.message,
            ...(sayCited.length ? { 老板本次引用的资料: sayCited } : {}),
            ...(input.images.length ? { 老板本次附带的图片: input.images.map((im) => im.name) } : {}),
            这件事里的修改和补充: collected.evidence.slice(0, 20).map((e) => e.sourceType === 'result_edit' ? { 类型: '手改', 标题: e.title, AI原稿: e.before, 老板改成: e.after } : { 类型: '补充意见', 内容: e.snippet }),
            最后的成果: state.outputs.slice(-2).map((o) => ({ 标题: o.title, 内容: o.content.slice(0, 1200) })),
          },
          ...(input.images.length ? { images: input.images } : {}),
        });
        out = sayOut;
        if (sayOut.action_type !== 'none' && !(sayOut.action_type === 'back' && !canBackNow)) {
          validProposal = {
            type: sayOut.action_type,
            summary: sayOut.action_summary.trim().slice(0, 120) || input.message.slice(0, 60),
            note: sayOut.action_note.trim().slice(0, 1200) || input.message,
            stepTitle: sayOut.action_step_title.trim().slice(0, 120),
          };
        }
      } else {
        const l3 = await runL3Json(c, {
          name: 'tune_items', ownerId: c.userId, schema: tuneJson, parse: (v) => tuneOutputSchema.parse(v),
          system: `你是一人公司老板的工作台业务助手。老板刚把一件事做到了可以发布的程度。请从他这次的手改对比和补充意见里，找出值得沉淀下来、让下次同类的事做得更好的增量，最多 ${TUNE_ITEM_LIMIT} 条。\nkind 固定填 opinion。reply 用一两句大白话总结这一轮主要改了什么方向。\n${TUNE_RULES}\n${GUARD}`,
          user: {
            这件事: taskRow.title,
            用的SOP: playbook ? playbook.title : '没有用固定的 SOP',
            我的全部SOP: allPlaybooks.map((p) => ({ 名称: p.title, 用途: p.purpose.slice(0, 100) })),
            SOP步骤: steps.map((st, i) => ({ 序号: i + 1, 名称: st.title, 要求: st.detail.slice(0, 300) })),
            已有的Skill: skills.map((s) => ({ 名称: s.name, 说明: s.description.slice(0, 120) })),
            知识库分类: categories,
            已有的规则: existing.map((m) => m.rule).slice(0, 30),
            这件事里的修改和补充: collected.evidence.slice(0, 20).map((e) => e.sourceType === 'result_edit' ? { 类型: '手改', 标题: e.title, AI原稿: e.before, 老板改成: e.after } : { 类型: '补充意见', 内容: e.snippet }),
            最后的成果: state.outputs.slice(-2).map((o) => ({ 标题: o.title, 内容: o.content.slice(0, 1200) })),
          },
        });
        if (!l3.ok) {
          send('done', { reply: l3.reason, created: [], kind: 'question', spent: false, engineLabel: l3.engineLabel });
          return;
        }
        out = l3.data;
      }
      const picked = out.kind === 'question' ? [] : out.items.slice(0, TUNE_ITEM_LIMIT);
      const items = input.mode === 'say' && out.kind === 'opinion' && !picked.length && !validProposal ? [fallbackItem(input.message)] : picked;
      const batchInputs: ProposeTuningInput[] = items
        .map((it): ProposeTuningInput | null => {
          const rule = it.rule.trim().slice(0, 600);
          if (!rule) return null;
          return {
            rule,
            target: it.target,
            category: it.category,
            rationale: it.rationale,
            said: (input.mode === 'say' ? input.message : it.said).trim().slice(0, 2000),
            taskId: input.taskId,
            playbookId: playbook?.id ?? null,
            stepTitle: it.step_title,
            targetRef: it.ref_name,
            signal: it.signal,
            exemplarRef: it.exemplar_ref || `task:${input.taskId}`,
            exemplarSnippet: it.exemplar_snippet,
            source: input.mode === 'say' ? 'chat' : 'task_tune',
            evidenceCount: 1,
            windowDays: 7,
          };
        })
        .filter((item): item is ProposeTuningInput => item !== null);
      const batch = batchInputs.length
        ? await proposeTuningBatch(c.db, c.userId, batchInputs, {
            playbookId: playbook?.id ?? null,
            taskId: input.taskId,
          })
        : { created: [], skippedDuplicate: 0, settledTargets: [] };
      const created = batch.created;
      log('info', 'tune.proposed', { mode: input.mode, kind: out.kind, created: created.length, skipped: items.length - created.length });
      const reply = out.reply.trim().slice(0, 600);
      // 任务聊天框里的一问一答存下来，刷新后还在，并记进该任务的会话列表（旁路：没存成不影响回话）。
      let sessionId: string | undefined;
      let chatSessions: ChatSessionRecord[] | null = null;
      let savedMessages: { id: string; role: 'me' | 'ai'; text: string; created_at: string }[] = [];
      if (input.mode === 'say') {
        const at = Date.now();
        const aiText = reply || (validProposal ? `我准备好了操作方案：${validProposal.summary}，点下方按钮确认后再执行。` : created.length ? '记下了，在「意见与调优」里等你确认。' : '这句和已经记下的规则是一个意思，没有重复记。');
        const kept = await c.db.from('workbench_chat_messages').insert([
          { owner_id: c.userId, surface: 'tasks', role: 'user', content: input.message, suggestions: json([]), task_id: input.taskId, created_at: new Date(at).toISOString() },
          { owner_id: c.userId, surface: 'tasks', role: 'ai', content: aiText, suggestions: json([]), task_id: input.taskId, created_at: new Date(at + 1).toISOString() },
        ] as never).select('id,role,content,created_at');
        if (kept.error) log('warn', 'chat.save_failed', { task: true, error: kept.error.message.slice(0, 200) });
        else if (kept.data?.length) {
          savedMessages = kept.data.map((m) => ({ id: m.id, role: m.role === 'user' ? 'me' as const : 'ai' as const, text: m.content, created_at: m.created_at }));
          sessionId = input.sessionId?.trim() || crypto.randomUUID().slice(0, 12);
          chatSessions = await saveChatSession(c.db, c.userId, {
            sessionId,
            scope: taskScope(input.taskId),
            title: input.sessionTitle?.trim() || makeSessionTitle(input.message),
            messageIds: kept.data.map((m) => m.id),
          });
        }
      }
      send('done', {
        reply, created, kind: out.kind, spent: true,
        ...(input.mode === 'say' ? { engineLabel: sayEngineLabel } : {}),
        ...(validProposal ? { proposal: validProposal } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(chatSessions ? { chatSessions } : {}),
        ...(savedMessages.length ? { savedMessages } : {}),
      });
    } catch (error) {
      if ((input.mode === 'step' || input.mode === 'propose') && error instanceof ModelError && error.status === 400) {
        try {
          const stRes = await c.db.from('workbench_settings').select('kb').maybeSingle();
          if (kbShape.parse(stRes.data?.kb ?? {}).bridge.primaryEngine.mode === 'device') {
            send('done', { reply: '未配置内置模型密钥，本步后台自动提炼已跳过。', created: [], kind: 'question', spent: false });
            return;
          }
        } catch {
          /* fall through */
        }
      }
      send('error', { message: explain(error) });
    }
  }, `tune:${input.mode}`);
}
