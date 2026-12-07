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
export async function agentSearchKnowledge({ db }: Caller, query: string) {
  const q = query.replace(/[,()%_\\"*]/g, ' ').trim();
  if (q.length < 2) return [];
  const r = await db.from('workbench_materials').select('id,title,category,path,content').is('deleted_at' as never, null).or(`title.ilike.%${q}%,path.ilike.%${q}%,content.ilike.%${q}%`).limit(20);
  if (r.error) fail('搜索没有成功');
  return (r.data ?? []).map((m) => { const at = m.content.indexOf(q); return { id: m.id, title: m.title, folder: m.category, path: m.path ?? '', snippet: (at >= 0 ? m.content.slice(Math.max(0, at - 60), at + 140) : m.content.slice(0, 200)).replace(/\s+/g, ' ') }; });
}
export async function agentReadKnowledge({ db }: Caller, id: string) {
  const r = await db.from('workbench_materials').select('id,title,category,path,content,updated_at').eq('id', uuid(id)).is('deleted_at' as never, null).maybeSingle();
  if (r.error) fail('读取资料失败');
  if (!r.data) return fail('没找到这份资料');
  return { id: r.data.id, title: r.data.title, folder: r.data.category, path: r.data.path ?? '', content: r.data.content.slice(0, 60000), truncated: r.data.content.length > 60000, updated_at: r.data.updated_at };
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
