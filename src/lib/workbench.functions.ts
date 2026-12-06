import { createServerFn } from '@tanstack/react-start';
import { requireUser } from './require-user';
import { z } from 'zod';
import { applyAction, cleanRuns, initialTask, normalizeSteps, resultsFor, similarSops, stepSchema, upgradeState, userActionSchema } from './workbench-engine';
import { MAX_CHARS, UNSORTED, cleanCategory } from './knowledge';
import { findBuiltin } from './builtin-playbooks';
import { applyChanges, changedIds, layoutChangeSchema, layoutSchema, type Layout, type LayoutChange } from './task-tree';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/integrations/supabase/types';
const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const MATERIAL_COLUMNS = 'id,owner_id,kind,category,title,content,alias,real_name,source,path,proposed_category,created_at,updated_at';
const kbShape = z.object({ roots: z.array(z.string().max(200)).max(30).default([]), folders: z.array(z.string().max(130)).max(200).default([]), workspace: z.string().max(200).default(''), chat: z.array(z.object({ role: z.enum(['user', 'ai']), text: z.string() })).default([]), fixedAt: z.string().nullable().default(null) }).catch({ roots: [], folders: [], workspace: '', chat: [], fixedAt: null });

export const getWorkspace = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ offset: z.number().int().nonnegative().default(0) }).parse(d)).handler(async ({ context, data }) => {
  const db = context.supabase;
  const all = await Promise.all([
    db.from('workbench_tasks').select('*', { count: 'exact' }).order('updated_at', { ascending: false }).range(data.offset, data.offset + 49),
    db.from('workbench_results').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(data.offset, data.offset + 49),
    db.from('workbench_playbooks').select('*').order('created_at', { ascending: false }).limit(50),
    db.from('workbench_versions').select('*').order('version', { ascending: false }).limit(200),
    db.from('workbench_settings').select('*').maybeSingle(),
    db.from('workbench_materials').select(MATERIAL_COLUMNS).order('created_at', { ascending: true }).limit(1000),
    db.from('workbench_chat_messages').select('id,surface,role,content,suggestions,created_at').order('created_at', { ascending: false }).limit(60),
  ]);
  for (const r of all) if (r.error) throw new Error(r.error.message);
  return {
    tasks: (all[0].data ?? []).map((t) => ({ ...t, state: json(upgradeState(t.state)) })), results: all[1].data ?? [], playbooks: all[2].data ?? [], versions: all[3].data ?? [],
    settings: all[4].data ? { ...all[4].data, kb: json(kbShape.parse(all[4].data.kb)) } : null,
    // 知识库文件正文留在云端，页面只拿开头用于识别和搜索。
    materials: (all[5].data ?? []).map((m) => (m.kind === 'knowledge' ? { ...m, content: m.content.slice(0, 240) } : m)), taskCount: all[0].count ?? 0, resultCount: all[1].count ?? 0,
    chat: (all[6].data ?? []).reverse().map((m) => ({ id: m.id, surface: m.surface, role: m.role, content: m.content, suggestions: z.array(z.string()).catch([]).parse(m.suggestions), created_at: m.created_at })),
  };
});

export const createTask = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ input: z.string().min(1).max(20000), playbookId: z.string().max(80).nullable().default(null), sample: z.boolean().default(false) }).parse(d)).handler(async ({ data, context }) => {
  let state = initialTask(data.input, { sample: data.sample });
  const builtin = data.sample ? undefined : findBuiltin(data.playbookId);
  if (builtin) state = initialTask(data.input, { steps: builtin.steps, playbookTitle: builtin.title });
  else if (data.playbookId && !data.sample) {
    if (!z.string().uuid().safeParse(data.playbookId).success) throw new Error('没找到这套 SOP');
    const p = await context.supabase.from('workbench_playbooks').select('*').eq('id', data.playbookId).single();
    if (p.error) throw new Error('没找到你的 SOP');
    const v = await context.supabase.from('workbench_versions').select('steps,version').eq('playbook_id', p.data.id).eq('version', p.data.current_version).single();
    if (v.error) throw new Error(v.error.message);
    state = initialTask(data.input, { steps: z.array(stepSchema).parse(v.data.steps), playbookId: p.data.id, playbookVersion: v.data.version, playbookTitle: p.data.title });
  }
  const r = await context.supabase.from('workbench_tasks').insert({ owner_id: context.userId, title: data.input.slice(0, 40), state: json(state) }).select('*').single();
  if (r.error) throw new Error(r.error.message);
  return r.data;
});

export const mutateTask = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid(), revision: z.number().int().nonnegative(), action: userActionSchema }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_tasks').select('*').eq('id', data.id).single();
  if (r.error) throw new Error('没找到这件事');
  if (r.data.revision !== data.revision) throw new Error('这件事已在其他页面变化，请刷新后重试');
  const prev = upgradeState(r.data.state);
  const state = applyAction(prev, data.action);
  if (state === prev) return { ...r.data, state: json(prev) };
  const { withClient, fileOutputs } = await import('./workbench-ai.server');
  const made = resultsFor(prev, state);
  const results = await withClient(context.supabase, state, made);
  const applied = await context.supabase.rpc('apply_workbench_task', { p_id: data.id, p_revision: data.revision, p_state: json(state), p_action: data.action.type, p_results: json(results) });
  if (applied.error) throw new Error(applied.error.message);
  await fileOutputs(context.supabase, made);
  return { ...r.data, state: json(state), revision: applied.data };
});

// 确认页里把步骤定成自己的 SOP：new=新建一套，version=存成已有那套的新一版，original=退回那套现在的步骤。
// 新建前先查重：已经有差不多的一套时不建，先把相近的列出来让人选（除非明确说确实要新建）。
export const adoptSop = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  taskId: z.string().uuid(), revision: z.number().int().nonnegative(), mode: z.enum(['new', 'version', 'original']),
  title: z.string().max(120).default(''), targetId: z.string().uuid().optional(), force: z.boolean().default(false),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const r = await db.from('workbench_tasks').select('*').eq('id', data.taskId).single();
  if (r.error) throw new Error('没找到这件事');
  if (r.data.revision !== data.revision) throw new Error('这件事已在其他页面变化，请刷新后重试');
  const prev = upgradeState(r.data.state);
  if (prev.sample || prev.status !== 'confirming' || !prev.understanding.ready || !prev.steps.length) throw new Error('现在不能定 SOP');
  const steps = normalizeSteps(z.array(stepSchema).parse(prev.steps));
  const [pb, vs] = await Promise.all([db.from('workbench_playbooks').select('id,title,current_version,revision').limit(200), db.from('workbench_versions').select('playbook_id,version,steps').order('version', { ascending: false }).limit(500)]);
  if (pb.error || vs.error) throw new Error('读取你的 SOP 失败，请重试');
  const stepsOf = (id: string, version: number) => z.array(stepSchema).catch([]).parse(vs.data.find((v) => v.playbook_id === id && v.version === version)?.steps ?? []);
  let sop: { playbookId: string; version: number; title: string; steps?: typeof steps };
  if (data.mode === 'new') {
    const title = data.title.trim();
    if (!title) throw new Error('给这套 SOP 起个名字');
    const similar = data.force ? [] : similarSops(title, steps, pb.data.map((p) => ({ id: p.id, title: p.title, steps: stepsOf(p.id, p.current_version) })));
    if (similar.length) return { similar: similar.map((x) => ({ id: x.id, title: x.title })), row: null };
    const p = await db.from('workbench_playbooks').insert({ owner_id: context.userId, title, purpose: prev.understanding.goal.slice(0, 500) }).select().single();
    if (p.error) throw new Error('SOP 没有存成功，请重试');
    const v = await db.from('workbench_versions').insert({ owner_id: context.userId, playbook_id: p.data.id, version: 1, steps: json(steps), change_note: `从任务「${r.data.title}」新建` });
    if (v.error) throw new Error('SOP 没有存成功，请重试');
    sop = { playbookId: p.data.id, version: 1, title };
  } else {
    const id = data.targetId ?? prev.playbookId;
    const p = pb.data.find((x) => x.id === id);
    if (!p) throw new Error('没找到这套 SOP');
    if (data.mode === 'original') {
      const original = stepsOf(p.id, p.current_version);
      if (!original.length) throw new Error('这套 SOP 现在的步骤读不出来');
      sop = { playbookId: p.id, version: p.current_version, title: p.title, steps: original };
    } else {
      const v = await db.rpc('publish_workbench_version', { p_id: p.id, p_revision: p.revision, p_steps: json(steps), p_note: `在任务「${r.data.title}」里调整` });
      if (v.error) throw new Error(v.error.message);
      sop = { playbookId: p.id, version: v.data, title: p.title };
    }
  }
  const state = applyAction(prev, { type: 'sop', ...sop });
  const applied = await db.rpc('apply_workbench_task', { p_id: data.taskId, p_revision: data.revision, p_state: json(state), p_action: 'sop', p_results: [] });
  if (applied.error) throw new Error(applied.error.message);
  return { similar: [], row: { ...r.data, state: json(state), revision: applied.data } };
});

// 在知识库里手动加一个空的分类（文件夹），给产出物留位置。
export const addKnowledgeFolder = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ path: z.string().min(1).max(130) }).parse(d)).handler(async ({ data, context }) => {
  const path = cleanCategory(data.path);
  if (!path) throw new Error('分类名称不能为空');
  const st = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  if (kb.folders.includes(path)) return { path };
  if (kb.folders.length >= 200) throw new Error('手动加的分类太多了，先整理一下再加');
  const r = await context.supabase.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, folders: [...kb.folders, path] }) });
  if (r.error) throw new Error('没有建成功，请重试');
  return { path };
});

export const saveSettings = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ composer: z.string().max(20000).optional(), last_task_id: z.string().uuid().nullable().optional(), demo_mode: z.boolean().optional() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_settings').upsert({ owner_id: context.userId, updated_at: new Date().toISOString(), ...(data.composer !== undefined ? { composer: data.composer } : {}), ...(data.last_task_id !== undefined ? { last_task_id: data.last_task_id } : {}), ...(data.demo_mode !== undefined ? { demo_mode: data.demo_mode } : {}) });
  if (r.error) throw new Error(r.error.message);
  return { ok: true };
});

export const saveResult = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid(), content: z.string().max(60000) }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_results').update({ content: data.content }).eq('id', data.id).select().single();
  if (r.error) throw new Error('没找到这份成果');
  return r.data;
});

const materialInput = z.object({ kind: z.enum(['business', 'client', 'knowledge']), source: z.string().max(200).optional(), category: z.string().max(130).default(''), title: z.string().min(1).max(120), content: z.string().max(40000), alias: z.string().max(40).default(''), real_name: z.string().max(40).default('') });
export const saveMaterial = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => materialInput.extend({ id: z.string().uuid().optional() }).parse(d)).handler(async ({ data, context }) => {
  const { id, source, ...values } = data;
  const r = id
    ? await context.supabase.from('workbench_materials').update({ ...values, updated_at: new Date().toISOString() }).eq('id', id).select(MATERIAL_COLUMNS).single()
    : await context.supabase.from('workbench_materials').insert({ ...values, owner_id: context.userId, source: source || '手动填写' }).select(MATERIAL_COLUMNS).single();
  if (r.error) throw new Error('资料没有保存成功，请重试');
  return r.data;
});
export const deleteMaterial = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_materials').delete().eq('id', data.id);
  if (r.error) throw new Error('删除失败，请重试');
  return { ok: true };
});
export const importMaterials = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  source: z.string().max(200),
  rows: z.array(z.object({ title: z.string().min(1).max(120), content: z.string().min(1).max(40000), alias: z.string().max(40), real_name: z.string().max(40), raw: z.record(z.string().max(300), z.string().max(20000)) })).min(1).max(200),
}).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_materials').insert(data.rows.map((row) => ({ ...row, raw: json(row.raw), kind: 'client', owner_id: context.userId, source: data.source }))).select('id');
  if (r.error) throw new Error('导入没有成功，请重试');
  return { count: r.data.length };
});
export const getMaterialRaw = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_materials').select('raw').eq('id', data.id).single();
  if (r.error) throw new Error('没找到这份资料');
  return { raw: z.record(z.string(), z.string()).nullable().catch(null).parse(r.data.raw) };
});

export const getReview = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_events').select('action,detail,created_at').eq('task_id', data.id).order('created_at', { ascending: false }).limit(200);
  if (r.error) throw new Error(r.error.message);
  return r.data;
});

export const changePlaybook = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid().optional(), revision: z.number().int().default(0), title: z.string().min(1).max(120), purpose: z.string().max(500).optional(), steps: z.array(stepSchema).min(1).max(20), note: z.string().max(2000), rollback: z.number().int().positive().optional(), fix: z.boolean().optional() }).parse(d)).handler(async ({ data, context }) => {
  const steps = normalizeSteps(data.steps); const db = context.supabase;
  if (!data.id) {
    const p = await db.from('workbench_playbooks').insert({ owner_id: context.userId, title: data.title, purpose: data.purpose ?? '' }).select().single();
    if (p.error) throw new Error(p.error.message);
    const v = await db.from('workbench_versions').insert({ owner_id: context.userId, playbook_id: p.data.id, version: 1, steps: json(steps), change_note: data.note });
    if (v.error) throw new Error(v.error.message);
    return p.data;
  }
  if (data.fix) {
    // 固化：这一版至少完整跑完过一件真实的事。
    const p = await db.from('workbench_playbooks').select('current_version').eq('id', data.id).single();
    if (p.error) throw new Error('没找到这套 SOP');
    const ts = await db.from('workbench_tasks').select('state').eq('state->>playbookId', data.id).limit(500);
    if (ts.error) throw new Error(ts.error.message);
    if (!cleanRuns(ts.data.map((t) => upgradeState(t.state)), data.id, p.data.current_version)) throw new Error('这一版还没有完整跑完过一件事，先试跑一次再固化');
    const r = await db.from('workbench_playbooks').update({ status: 'fixed', revision: data.revision + 1 }).eq('id', data.id).eq('revision', data.revision).select().single();
    if (r.error) throw new Error('SOP 已变化，请刷新后重试');
    return r.data;
  }
  if (data.rollback) {
    const v = await db.from('workbench_versions').select('id').eq('playbook_id', data.id).eq('version', data.rollback).single();
    if (v.error) throw new Error('没找到旧版本');
    const r = await db.from('workbench_playbooks').update({ current_version: data.rollback, revision: data.revision + 1, status: 'trial' }).eq('id', data.id).eq('revision', data.revision).select().single();
    if (r.error) throw new Error('SOP 已变化，请刷新后重试');
    return r.data;
  }
  const r = await db.rpc('publish_workbench_version', { p_id: data.id, p_revision: data.revision, p_steps: json(steps), p_note: data.note });
  if (r.error) throw new Error(r.error.message);
  if (data.purpose !== undefined) await db.from('workbench_playbooks').update({ purpose: data.purpose }).eq('id', data.id);
  return { id: data.id, current_version: r.data };
});

// 打开本地工作区后，把读到的文字文件对应进知识库：同一路径的文件更新内容，新文件新增。只存文字，不存文件本身。
export const syncKnowledge = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  workspace: z.string().max(200),
  files: z.array(z.object({ path: z.string().min(1).max(500), title: z.string().min(1).max(120), content: z.string().min(1).max(MAX_CHARS), category: z.string().max(130) })).min(1).max(25),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  // 同一个文件夹里同一路径才算同一份文件；不同文件夹里碰巧同名的路径互不影响。
  const existing = await db.from('workbench_materials').select('id,path').eq('kind', 'knowledge').eq('source', data.workspace).in('path', data.files.map((f) => f.path));
  if (existing.error) throw new Error('读取知识库失败，请重试');
  const known = new Map(existing.data.map((m) => [m.path, m.id]));
  const now = new Date().toISOString(); let added = 0; let updated = 0;
  const fresh = data.files.filter((f) => !known.has(f.path));
  if (fresh.length) {
    const r = await db.from('workbench_materials').insert(fresh.map((f) => ({ owner_id: context.userId, kind: 'knowledge', path: f.path, title: f.title, content: f.content, category: cleanCategory(f.category), source: data.workspace })));
    if (r.error) throw new Error('文件没有存入知识库，请重试');
    added = fresh.length;
  }
  for (const f of data.files) {
    const id = known.get(f.path); if (!id) continue;
    const category = cleanCategory(f.category);
    const r = await db.from('workbench_materials').update({ content: f.content, source: data.workspace, updated_at: now, ...(category ? { category } : {}) }).eq('id', id);
    if (r.error) throw new Error('文件没有更新成功，请重试');
    updated += 1;
  }
  return { added, updated };
});
// 记下连接了哪些本地文件夹（可以多个）。merge：新连接的是某个已连接文件夹的上一级时，把那一个并进来——
// 原有文件保留编号和分类，只把路径接到上一级下面，这样任务里引用过的资料不会断。
export const setWorkspaceName = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ workspace: z.string().min(1).max(200), merge: z.object({ root: z.string().max(200), prefix: z.string().max(300) }).optional() }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  let roots = kb.roots.length ? kb.roots : kb.workspace ? [kb.workspace] : [];
  if (data.merge) {
    const old = await db.from('workbench_materials').select('id,path').eq('kind', 'knowledge').eq('source', data.merge.root).neq('path', '').limit(1000);
    if (old.error) throw new Error('读取已连接的文件夹失败，请重试');
    for (const m of old.data) {
      const r = await db.from('workbench_materials').update({ path: `${data.merge.prefix}${m.path}`.slice(0, 500), source: data.workspace }).eq('id', m.id);
      if (r.error) throw new Error('合并文件夹没有完成，请再连接一次');
    }
    roots = roots.filter((x) => x !== data.merge?.root);
  }
  if (!roots.includes(data.workspace)) roots = [...roots, data.workspace].slice(-30);
  const r = await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, roots, workspace: data.workspace }) });
  if (r.error) throw new Error(r.error.message);
  return { ok: true };
});
// 手动微调一份文件的分类：有待确认的方案时改方案，否则直接改已固化的分类。
export const moveKnowledge = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid(), category: z.string().max(130), proposal: z.boolean() }).parse(d)).handler(async ({ data, context }) => {
  const category = cleanCategory(data.category) || UNSORTED;
  const r = await context.supabase.from('workbench_materials').update(data.proposal ? { proposed_category: category } : { category }).eq('id', data.id).eq('kind', 'knowledge');
  if (r.error) throw new Error('没有改成功，请重试');
  return { ok: true };
});
// 固化（或放弃）AI 提出的分类方案。
export const settleKnowledge = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ accept: z.boolean() }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const ms = await db.from('workbench_materials').select('id,proposed_category').eq('kind', 'knowledge').not('proposed_category', 'is', null).limit(1000);
  if (ms.error) throw new Error('读取方案失败，请重试');
  if (data.accept) {
    if (!ms.data.length) throw new Error('现在没有待确认的方案');
    const groups = new Map<string, string[]>();
    for (const m of ms.data) { const c = cleanCategory(m.proposed_category ?? '') || UNSORTED; groups.set(c, [...(groups.get(c) ?? []), m.id]); }
    for (const [category, ids] of groups) {
      const r = await db.from('workbench_materials').update({ category, proposed_category: null }).in('id', ids);
      if (r.error) throw new Error('固化没有完成，请再点一次');
    }
  } else if (ms.data.length) {
    const r = await db.from('workbench_materials').update({ proposed_category: null }).in('id', ms.data.map((m) => m.id));
    if (r.error) throw new Error('没有放弃成功，请重试');
  }
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  const saved = await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, chat: data.accept ? kb.chat : [], fixedAt: data.accept ? new Date().toISOString() : kb.fixedAt }) });
  if (saved.error) throw new Error(saved.error.message);
  return { ok: true };
});
// 按文字搜索知识库（标题、路径、正文）。
export const searchKnowledge = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ q: z.string().min(2).max(60) }).parse(d)).handler(async ({ data, context }) => {
  const q = data.q.replace(/[,()%_\\"*]/g, ' ').trim();
  if (q.length < 2) return [];
  const r = await context.supabase.from('workbench_materials').select('id,content').or(`title.ilike.%${q}%,path.ilike.%${q}%,content.ilike.%${q}%`).limit(30);
  if (r.error) throw new Error('搜索没有成功，请重试');
  return r.data.map((m) => { const at = m.content.indexOf(q); return { id: m.id, snippet: at >= 0 ? m.content.slice(Math.max(0, at - 30), at + 60).replace(/\s+/g, ' ') : '' }; });
});


// 任务清单的整理：只改“归到哪个项目、优先级、长期/短期”。每次改动前先存一份当时的结构，最多留 20 份。
type Db = SupabaseClient<Database>;
async function reorganize(db: Db, userId: string, changes: LayoutChange[], reason: string) {
  const all = await db.from('workbench_tasks').select('id,project,priority,horizon').limit(2000);
  if (all.error) throw new Error('读取任务失败，请重试');
  const before = z.array(layoutSchema).parse(all.data);
  const after = applyChanges(before, changes);
  const ids = new Set(changedIds(before, after));
  if (!ids.size) return { changed: 0 };
  // 连续的手动微调 10 分钟内共用同一份备份，避免把整理前的备份挤掉。
  const last = await db.from('workbench_task_layout_backups').select('reason,created_at').order('created_at', { ascending: false }).limit(1).maybeSingle();
  const recentManual = reason === MANUAL && last.data?.reason === MANUAL && Date.now() - new Date(last.data.created_at).getTime() < 600_000;
  if (!recentManual) {
    const saved = await db.from('workbench_task_layout_backups').insert({ owner_id: userId, reason, snapshot: json(before) });
    if (saved.error) throw new Error('备份没有存成功，这次没有做任何改动');
    const old = await db.from('workbench_task_layout_backups').select('id').order('created_at', { ascending: false }).range(20, 200);
    if (old.data?.length) await db.from('workbench_task_layout_backups').delete().in('id', old.data.map((b) => b.id));
  }
  const groups = new Map<string, { value: Omit<Layout, 'id'>; ids: string[] }>();
  for (const t of after) {
    if (!ids.has(t.id)) continue;
    const key = JSON.stringify([t.project, t.priority, t.horizon]);
    const g = groups.get(key) ?? { value: { project: t.project, priority: t.priority, horizon: t.horizon }, ids: [] };
    g.ids.push(t.id); groups.set(key, g);
  }
  for (const g of groups.values()) {
    const r = await db.from('workbench_tasks').update(g.value).in('id', g.ids);
    if (r.error) throw new Error('有一部分没有改成功；可以在“还原”里回到改动前');
  }
  return { changed: ids.size };
}
const MANUAL = '手动调整';
export const changeTaskLayout = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ changes: z.array(layoutChangeSchema).min(1).max(2000), reason: z.string().max(200).default(MANUAL) }).parse(d)).handler(async ({ data, context }) => reorganize(context.supabase, context.userId, data.changes, data.reason || MANUAL));
export const listLayoutBackups = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }) => {
  const r = await context.supabase.from('workbench_task_layout_backups').select('id,reason,created_at,snapshot').order('created_at', { ascending: false }).limit(20);
  if (r.error) throw new Error('读取备份失败，请重试');
  return r.data.map((b) => ({ id: b.id, reason: b.reason, created_at: b.created_at, count: Array.isArray(b.snapshot) ? b.snapshot.length : 0 }));
});
export const restoreLayout = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const b = await context.supabase.from('workbench_task_layout_backups').select('snapshot,created_at').eq('id', data.id).single();
  if (b.error) throw new Error('没找到这份备份');
  const snapshot = z.array(layoutSchema).safeParse(b.data.snapshot);
  if (!snapshot.success) throw new Error('这份备份读不出来，没有做任何改动');
  return reorganize(context.supabase, context.userId, snapshot.data, '还原之前的结构');
});
export const clearChat = createServerFn({ method: 'POST' }).middleware([requireUser]).handler(async ({ context }) => {
  const r = await context.supabase.from('workbench_chat_messages').delete().eq('owner_id', context.userId);
  if (r.error) throw new Error('没有清空成功，请重试');
  return { ok: true };
});
