// 外部 Agent 能做的事（只读 + 新建一件等机主确认的事）。每个函数只用“这个人自己的数据入口”，不替人确认任何东西。
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import { type Caller } from './caller.server';
import { initialTask, stepSchema, upgradeState, type TaskState } from './workbench-engine';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const fail = (what: string): never => { throw new Error(what); };
const uuid = (id: string) => (z.string().uuid().safeParse(id).success ? id : fail('编号不对'));

// 一句话说明这件事现在停在哪、在等谁。
export function waitingFor(s: TaskState): string {
  if (s.status === 'done') return '已完成';
  if (s.error) return 'AI 这一步没有完成，等机主在工作台里点重试';
  if (s.status === 'confirming') return '等机主在工作台里确认理解和 SOP 后才开始';
  const output = s.outputs.find((o) => s.steps.some((x) => x.id === o.stepId && x.status !== 'done'));
  if (s.status === 'waiting' || output) return '等机主在工作台里确认这一步的成果';
  if (s.paused) return '已暂停，等机主在工作台里点继续';
  return s.working ? 'AI 正在做' : '进行中';
}
const taskBrief = (t: { id: string; title: string; state: unknown; updated_at: string }) => {
  const s = upgradeState(t.state);
  return { id: t.id, title: t.title, status: s.status, waiting_for: waitingFor(s), sop: s.playbookTitle || '', sample: s.sample, steps_done: s.steps.filter((x) => x.status === 'done').length, steps_total: s.steps.length, updated_at: t.updated_at };
};

export async function agentListTasks({ db }: Caller, limit: number) {
  const r = await db.from('workbench_tasks').select('id,title,state,updated_at').order('updated_at', { ascending: false }).limit(limit);
  if (r.error) fail('读取任务失败');
  return (r.data ?? []).map(taskBrief);
}
export async function agentGetTask({ db }: Caller, id: string) {
  const r = await db.from('workbench_tasks').select('id,title,state,updated_at').eq('id', uuid(id)).maybeSingle();
  if (r.error) fail('读取任务失败');
  if (!r.data) return fail('没找到这件事');
  const s = upgradeState(r.data.state);
  return {
    ...taskBrief(r.data), request: s.input, goal: s.understanding.goal,
    steps: s.steps.map((x) => ({ id: x.id, title: x.title, status: x.status, needs_owner_confirmation: x.requiresConfirmation, pause_on_question: x.pauseOnQuestion, ask_owner_first: x.ask })),
    outputs: s.outputs.map((o) => ({ step_id: o.stepId, title: o.title, summary: o.summary, confirmed: !o.held && s.steps.some((x) => x.id === o.stepId && x.status === 'done'), items: o.items.map((it) => ({ id: it.id, title: it.title, body: it.body, edited_by_owner: it.edited })) })),
  };
}
export async function agentListSops({ db }: Caller) {
  const r = await db.from('workbench_playbooks').select('id,title,status,purpose,current_version').order('created_at', { ascending: false }).limit(50);
  if (r.error) fail('读取 SOP 失败');
  return (r.data ?? []).map((p) => ({ id: p.id, title: p.title, status: p.status === 'fixed' ? 'fixed' : 'trial', purpose: p.purpose, version: p.current_version }));
}
export async function agentGetSop({ db }: Caller, id: string) {
  const p = await db.from('workbench_playbooks').select('id,title,status,purpose,current_version').eq('id', uuid(id)).maybeSingle();
  if (p.error) fail('读取 SOP 失败');
  if (!p.data) return fail('没找到这套 SOP');
  const v = await db.from('workbench_versions').select('steps').eq('playbook_id', p.data.id).eq('version', p.data.current_version).maybeSingle();
  if (v.error || !v.data) return fail('读取 SOP 步骤失败');
  const steps = z.array(stepSchema).parse(v.data.steps);
  return { id: p.data.id, title: p.data.title, status: p.data.status === 'fixed' ? 'fixed' : 'trial', purpose: p.data.purpose, version: p.data.current_version,
    steps: steps.map((s) => ({ id: s.id, title: s.title, detail: s.detail, kind: s.kind, needs_owner_confirmation: s.requiresConfirmation, pause_on_question: s.pauseOnQuestion, ask_owner_first: s.ask, output_name: s.outputName, output_folder: s.outputPath })) };
}
export async function agentListKnowledge({ db }: Caller, input: { folder?: string | undefined; limit?: number | undefined } = {}) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  let q = db.from('workbench_materials').select('id,kind,title,category,path,source,content,updated_at').is('deleted_at' as never, null).order('updated_at', { ascending: false }).limit(limit);
  if (input.folder?.trim()) q = q.eq('category', input.folder.trim());
  const r = await q;
  if (r.error) fail('读取知识库目录失败');
  return (r.data ?? []).map((m) => ({
    id: m.id, kind: m.kind, title: m.title, folder: m.category, path: m.path ?? '', source: m.source ?? '', chars: m.content.length, updated_at: m.updated_at,
  }));
}
export async function agentSearchKnowledge({ db }: Caller, query: string) {
  const q = query.replace(/[,()%_\\"*]/g, ' ').trim();
  if (q.length < 2) return [];
  const r = await db.from('workbench_materials').select('id,title,category,path,source,content').is('deleted_at' as never, null).or(`title.ilike.%${q}%,path.ilike.%${q}%,content.ilike.%${q}%`).limit(20);
  if (r.error) fail('搜索没有成功');
  return (r.data ?? []).map((m) => { const at = m.content.indexOf(q); return { id: m.id, title: m.title, folder: m.category, path: m.path ?? '', source: m.source ?? '', snippet: (at >= 0 ? m.content.slice(Math.max(0, at - 60), at + 140) : m.content.slice(0, 200)).replace(/\s+/g, ' ') }; });
}
export async function agentReadKnowledge({ db }: Caller, id: string) {
  const r = await db.from('workbench_materials').select('id,title,category,path,source,content,updated_at').eq('id', uuid(id)).is('deleted_at' as never, null).maybeSingle();
  if (r.error) fail('读取资料失败');
  if (!r.data) return fail('没找到这份资料');
  return { id: r.data.id, title: r.data.title, folder: r.data.category, path: r.data.path ?? '', source: r.data.source ?? '', content: r.data.content.slice(0, 60000), truncated: r.data.content.length > 60000, updated_at: r.data.updated_at };
}
// 外部 Agent 删除知识库资料：只移入回收站（可恢复），绝不彻底销毁，也不碰电脑原文件。
export async function agentTrashKnowledge({ db }: Caller, ids: string[]) {
  const clean = [...new Set(ids.map(uuid))];
  if (!clean.length) fail('请提供要移入回收站的资料编号');
  const r = await db.from('workbench_materials').update({ deleted_at: new Date().toISOString() } as never).in('id', clean).is('deleted_at' as never, null).select('id,title');
  if (r.error) fail('移入回收站失败');
  const moved = r.data ?? [];
  if (!moved.length) fail('没找到这份资料');
  return { moved: moved.length, items: moved, recoverable: true, note: '已移入知识库回收站，机主可在工作台随时恢复或彻底删除' };
}
export async function agentListResults({ db }: Caller, taskId: string | undefined, limit: number) {
  let q = db.from('workbench_results').select('id,task_id,title,kind,summary,created_at').eq('sample', false).order('created_at', { ascending: false }).limit(limit);
  if (taskId) q = q.eq('task_id', uuid(taskId));
  const r = await q;
  if (r.error) fail('读取成果失败');
  return r.data ?? [];
}
export async function agentReadResult({ db }: Caller, id: string) {
  const r = await db.from('workbench_results').select('id,task_id,title,kind,summary,content,created_at').eq('id', uuid(id)).maybeSingle();
  if (r.error) fail('读取成果失败');
  if (!r.data) return fail('没找到这份成果');
  return r.data;
}
// 只是把事情放进任务清单：理解、定 SOP、开始，都要机主本人在工作台里点。
export async function agentCreateTask({ db, userId }: Caller, input: string) {
  const state = initialTask(input, {});
  const r = await db.from('workbench_tasks').insert({ owner_id: userId, title: input.slice(0, 40), state: json(state) }).select('id,title,state,updated_at').single();
  if (r.error) fail('没有建成，请重试');
  return taskBrief(r.data!);
}

// 机主的 Skill：账号里保存的，加上本机版接入的文件夹（只读名称与说明，不返回正文）。
export async function agentListSkills({ db }: Caller) {
  const { serverAuthMode } = await import('./hosting');
  const rows = await db.from('workbench_skills').select('id,name,description').order('created_at', { ascending: false }).limit(100);
  const saved = (rows.data ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description }));
  if (serverAuthMode() !== 'local') return { available: true, saved, dirs: [] };
  const { kbShape } = await import('./settings-shape');
  const { listSkills } = await import('./skills.server');
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  const dirs = kbShape.parse(st.data?.kb ?? {}).skillDirs;
  return { available: true, saved, dirs: await Promise.all(dirs.map(async (dir) => ({ dir, skills: (await listSkills(dir)).map((s) => ({ name: s.name, title: s.title, description: s.description })) }))) };
}

// 外部 Agent 只能看到有哪些连接器、各开放了哪些动作，不能通过这里执行任何动作，也看不到连接状态和凭据。
export async function agentListConnectors(_caller: Caller) {
  const { FEISHU } = await import('./connectors/connector');
  return { connectors: [FEISHU].map((c) => ({ id: c.id, title: c.title, actions: c.actions.filter((a) => a.risk !== 'setup').map((a) => ({ id: a.id, title: a.title, risk: a.risk })) })), note: 'Read-only listing. Connector actions can only be run by the owner inside the workbench.' };
}

// 外部 Agent 读机主提过的调优意见（只读）：内外 Agent 读同一份记录。不能通过这里确认、修改或删除任何一条。
export async function agentListTuning({ db }: Caller, input: { status?: string; target?: string }) {
  const { tuneStage } = await import('./tuning');
  const rows = await db.from('workbench_memories').select('id,rule,said,rationale,status,target,category,playbook_title,step_title,task_id,source,remark_id,updated_at').order('updated_at', { ascending: false }).limit(200);
  if (rows.error) throw new Error('没有读到调优记录');
  return (rows.data ?? [])
    .filter((m) => (!input.status || m.status === input.status) && (!input.target || m.target === input.target))
    .map((m) => ({ id: m.id, rule: m.rule, owner_said: m.said, why: m.rationale, status: m.status, status_text: tuneStage(m.status), target: m.target, category: m.category, sop: m.playbook_title, step: m.step_title, task_id: m.task_id, source: m.source, from_remark: m.remark_id, updated_at: m.updated_at }));
}

// 外部 Agent 读机主在各件事里说过的原话（只读），带前后关联：内外 Agent 读同一份。
export async function agentListRemarks({ db }: Caller, input: { taskId?: string; kind?: string }) {
  let q = db.from('workbench_remarks').select('id,task_id,step_id,step_title,kind,said,asked,parent_id,status,created_at').order('created_at', { ascending: false }).limit(200);
  if (input.taskId) q = q.eq('task_id', input.taskId);
  if (input.kind) q = q.eq('kind', input.kind);
  const rows = await q;
  if (rows.error) throw new Error('没有读到记录');
  return (rows.data ?? []).map((r) => ({ id: r.id, task_id: r.task_id, step: r.step_title, kind: r.kind, ai_asked: r.asked, owner_said: r.said, parent_id: r.parent_id, status: r.status, status_text: r.status === 'raw' ? '还没整理' : r.status === 'sorted' ? '已整理成调优意见' : '只管那一次', at: r.created_at }));
}

// 外部 Agent 读知识库里互相打架的地方（只读）。还没对齐的不许自己挑一边，要问机主。
export async function agentListConflicts({ db }: Caller, input: { status: 'open' | 'resolved' | 'all' }) {
  const { kbShape } = await import('./settings-shape');
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  if (st.error) throw new Error('没有读到记录');
  const all = kbShape.parse(st.data?.kb ?? {}).conflicts.filter((c) => c.status !== 'ignored');
  return all.filter((c) => input.status === 'all' || (input.status === 'open' ? c.status === 'open' : c.status === 'resolved')).map((c) => ({
    id: c.id, topic: c.topic, why: c.why, status: c.status, status_text: c.status === 'open' ? '机主还没对齐，不要自己挑一边' : `机主已定：以《${c.keep === 'b' ? c.b.title : c.a.title}》为准`,
    a: { file_id: c.a.id, title: c.a.title, quote: c.a.quote }, b: { file_id: c.b.id, title: c.b.title, quote: c.b.quote }, owner_note: c.note, at: c.at,
  }));
}
