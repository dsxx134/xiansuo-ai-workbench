// 机主说过的话的落库与读取（服务端）。写入是旁路：失败只记日志，不影响任务本身。
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/integrations/supabase/types';
import { log } from './log.server';
import { askJson } from './model.server';
import {
  GATE_WINDOWS,
  acceptGate,
  bestWindows,
  rankCandidateDocsForQuestion,
  reuseAnswers,
  suggestFromKnowledgeDocs,
  type GateDoc,
  type Settled,
} from './question-gate';
import { REMARK_LIMIT, answeredBefore, backfillRemarks, chainParent, type Remark, type RemarkInput } from './remark-graph';
import type { TaskState } from './workbench-engine';

type Db = SupabaseClient<Database>;
export const FACTS_TITLE = '业务口径';
const COLS = 'id,task_id,step_id,step_title,kind,said,asked,parent_id,status,created_at';

export async function saveRemarks(db: Db, userId: string, taskId: string, state: Pick<TaskState, 'steps'>, remarks: RemarkInput[]): Promise<void> {
  if (!remarks.length) return;
  try {
    const prev = await db.from('workbench_remarks').select('id,step_id,created_at').eq('task_id', taskId).order('created_at', { ascending: false }).limit(200);
    const known = [...(prev.data ?? [])];
    const base = Date.now();
    const rows = remarks.slice(0, REMARK_LIMIT).map((r, i) => {
      const id = crypto.randomUUID(); const created_at = new Date(base + i).toISOString();
      const row = {
        id, owner_id: userId, task_id: taskId, step_id: r.stepId, step_title: r.stepId ? (state.steps.find((s) => s.id === r.stepId)?.title ?? '').slice(0, 200) : '对齐理解',
        kind: r.kind, said: r.said.slice(0, 2000), asked: r.asked.slice(0, 600), about: r.about, parent_id: chainParent(known, r.stepId), status: 'raw', created_at,
      };
      known.push({ id, step_id: r.stepId, created_at });
      return row;
    });
    const ins = await db.from('workbench_remarks').insert(rows as never);
    log(ins.error ? 'warn' : 'info', 'remark.saved', { ok: !ins.error, count: rows.length });
  } catch (e) { log('warn', 'remark.saved', { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : '' }); }
}

// 旧任务的补充回填（幂等）：读这件事的话之前先补一次。时间排在任务创建之后、依次相隔一毫秒，保证排在新说的话前面。
export async function ensureBackfilled(db: Db, userId: string, task: { id: string; created_at: string }, state: Pick<TaskState, 'answer' | 'supplements' | 'steps' | 'sample'>): Promise<number> {
  if (state.sample || (!state.supplements.length && !state.answer?.trim())) return 0;
  try {
    const prev = await db.from('workbench_remarks').select('id,step_id,created_at,said').eq('task_id', task.id).order('created_at').limit(300);
    if (prev.error) return 0;
    const add = backfillRemarks(state, (prev.data ?? []).map((r) => r.said));
    if (!add.length) return 0;
    const known: { id: string; step_id: string; created_at: string }[] = [];
    const base = Date.parse(task.created_at) || 0;
    const rows = add.map((r, i) => {
      const id = crypto.randomUUID(); const created_at = new Date(base + 1 + i).toISOString();
      const row = { id, owner_id: userId, task_id: task.id, step_id: r.stepId, step_title: r.stepId ? (state.steps.find((s) => s.id === r.stepId)?.title ?? '').slice(0, 200) : '整件事', kind: r.kind, said: r.said, asked: '', about: { backfilled: true }, parent_id: chainParent(known, r.stepId), status: 'raw', created_at };
      known.push({ id, step_id: r.stepId, created_at });
      return row;
    });
    const ins = await db.from('workbench_remarks').insert(rows as never);
    log(ins.error ? 'warn' : 'info', 'remark.backfilled', { ok: !ins.error, count: rows.length });
    return ins.error ? 0 : rows.length;
  } catch (e) { log('warn', 'remark.backfilled', { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : '' }); return 0; }
}

export async function taskRemarks(db: Db, taskId: string): Promise<Remark[]> {
  const r = await db.from('workbench_remarks').select(COLS).eq('task_id', taskId).order('created_at').limit(300);
  return (r.data ?? []) as Remark[];
}

export async function loadActiveRemarks(db: Db, limit = 300): Promise<Remark[]> {
  const r = await db
    .from('workbench_remarks')
    .select(COLS)
    .eq('status', 'raw')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (r.error) return [];
  return (r.data ?? []) as Remark[];
}

// 机主以前回答过的问题（所有事里的），最新的在前。
export async function pastAnswers(db: Db, limit = 40) {
  const r = await db.from('workbench_remarks').select(COLS).in('kind', ['answer', 'input']).order('created_at', { ascending: false }).limit(200);
  return answeredBefore((r.data ?? []) as Remark[], limit);
}

// 提问关卡：AI 这一步想问的问题，先和挂载资料全文、《业务口径》、机主全库知识文档以及历史回答核对。
// 经统一 L3 路由器（runL3Json）执行：开启 Antigravity 接管时走桌面 Gemini 4 Neon，严守防静默回退锁；
// 失败或离线则仍复用历史回答，并基于全库检索为剩余问题预填参考建议与推荐引用文档，不重试。
export async function gateQuestions(
  db: Db,
  questions: string[],
  mounted: GateDoc[],
  userId?: string,
): Promise<Record<string, Settled>> {
  if (!questions.length) return {};
  try {
    const [facts, allKbRes] = await Promise.all([
      db.from('workbench_materials').select('id,title,content').eq('kind', 'knowledge').eq('title', FACTS_TITLE).is('deleted_at' as never, null).limit(1),
      db.from('workbench_materials').select('id,title,content').in('kind', ['knowledge', 'business', 'client']).is('deleted_at' as never, null).order('updated_at', { ascending: false }).limit(100),
    ]);

    const allKbDocs: GateDoc[] = [];
    const seenAll = new Set<string>();
    const addToAll = (raw: { id?: unknown; title?: unknown; content?: unknown } | null | undefined) => {
      if (!raw || typeof raw.id !== 'string' || !raw.id || seenAll.has(raw.id)) return;
      const content = typeof raw.content === 'string' ? raw.content : '';
      if (!content.trim()) return;
      seenAll.add(raw.id);
      allKbDocs.push({ id: raw.id, title: typeof raw.title === 'string' ? raw.title : '', content });
    };
    for (const d of mounted) addToAll(d);
    for (const d of facts.data ?? []) addToAll(d);
    for (const d of allKbRes.data ?? []) addToAll(d);

    const docs: GateDoc[] = [];
    const seenDocs = new Set<string>();
    const pushDoc = (d: GateDoc) => {
      if (docs.length >= 16 || seenDocs.has(d.id) || !d.content.trim()) return;
      seenDocs.add(d.id);
      docs.push(d);
    };
    for (const d of mounted) pushDoc(d);
    for (const f of facts.data ?? []) {
      if (f && typeof f.id === 'string' && typeof f.content === 'string') {
        pushDoc({ id: f.id, title: typeof f.title === 'string' ? f.title : '', content: f.content });
      }
    }
    for (const q of questions) {
      for (const hit of rankCandidateDocsForQuestion(q, allKbDocs, 4)) {
        pushDoc(hit);
      }
    }

    const shown = questions.map((q, i) => ({
      问题编号: i + 1,
      问题: q,
      相关原文: docs
        .flatMap((d, di) => bestWindows(q, d.content, undefined, GATE_WINDOWS).map((text) => ({ 资料编号: di + 1, 资料: d.title, 原文: text })))
        .slice(0, 8),
    }));
    let fromDocs: Record<number, Settled> = {};
    if (shown.some((s) => s.相关原文.length)) {
      try {
        const gateAsk = {
          name: 'question_gate',
          schema: { type: 'object', properties: { found: { type: 'array', items: { type: 'object', properties: { q: { type: 'integer' }, doc: { type: 'integer' }, quote: { type: 'string' }, answer: { type: 'string' } }, required: ['q', 'doc', 'quote', 'answer'], additionalProperties: false } } }, required: ['found'], additionalProperties: false },
          parse: (v: unknown) => { const o = v as { found?: unknown }; return { found: Array.isArray(o.found) ? (o.found as { q: number; doc: number; quote: string; answer: string }[]).filter((f) => Number.isInteger(f.q) && Number.isInteger(f.doc) && typeof f.quote === 'string' && typeof f.answer === 'string').slice(0, 20) : [] }; },
          system: '你在替一人公司老板把关：下面是 AI 助理想去问老板的问题，以及老板自己的资料里和每个问题相关的原文片段。逐个判断：资料原文是不是已经明确回答了这个问题的核心。\n算已回答：原文明确写了答案（时间、价格、口径、做法等）。问题是“是 A 还是 B”“是不是 X”而原文已经写明是哪一个，也算已回答。\n不算已回答：原文只是沾边、需要推测；原文自己说“以正式通知为准”“待定”；问题问的是老板的主观选择而资料没写。\n只输出已回答的：q 填问题编号，doc 填资料编号，quote 逐字照抄原文里能证明答案的连续一句（不要改写、不要拼接），answer 用一句话写出资料给的答案。拿不准就不输出。一个都没有就输出空数组。不要编造。',
          user: { 想问老板的问题: shown },
        };
        if (userId) {
          const { runL3Json } = await import('./cognitive-l3.server');
          const res = await runL3Json({ db, userId }, gateAsk);
          if (res.ok) fromDocs = acceptGate(res.data.found, questions, docs);
        } else {
          const { checkBuiltinExecutionGate } = await import('./engine-gate.server');
          const gate = await checkBuiltinExecutionGate(db, { route: 'question_gate' });
          if (gate.allowed) {
            const out = await askJson(gateAsk);
            fromDocs = acceptGate(out.found, questions, docs);
          }
        }
      } catch (e) {
        log('warn', 'gate.model_failed', { questions: questions.length, error: e instanceof Error ? e.message.slice(0, 200) : '' });
      }
    }
    for (const entry of Object.values(fromDocs)) {
      if (entry.materialId && (!entry.recommendedMaterialIds || !entry.recommendedMaterialIds.length)) {
        entry.recommendedMaterialIds = [entry.materialId.slice(0, 80)];
        if (entry.title) entry.recommendedTitles = [entry.title.slice(0, 200)];
      }
    }
    const reused = reuseAnswers(questions, await pastAnswers(db), fromDocs);
    const taken = { ...reused, ...fromDocs };
    const suggested = suggestFromKnowledgeDocs(questions, allKbDocs, taken);
    const all = { ...suggested, ...reused, ...fromDocs };
    log('info', 'gate.checked', {
      questions: questions.length,
      material: Object.keys(fromDocs).length,
      said: Object.keys(reused).length,
      suggested: Object.keys(suggested).length,
    });
    return Object.fromEntries(Object.entries(all).map(([k, v]) => [String(k), v]));
  } catch (e) {
    log('warn', 'gate.checked', { questions: questions.length, failed: true, error: e instanceof Error ? e.message.slice(0, 200) : '' });
    return {};
  }
}
