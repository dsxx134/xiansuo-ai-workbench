import { createServerFn } from '@tanstack/react-start';
import { requireUser } from './require-user';
import { z } from 'zod';
import { REMARK_LIMIT, remarkInputSchema } from './remark-graph';
import { SYSTEM_SOP_DEFS } from './system-default-sops';
import { skillViewPrefSchema, sopViewPrefSchema } from './board-filters';
import { applyAction, cleanRuns, dropResultItem, imageRefSchema, initialTask, normalizeSteps, resultsFor, similarSops, stepSchema, upgradeState, userActionSchema, type TaskState } from './workbench-engine';
import { kbShape } from './settings-shape';
import { isPrimaryDeviceEngine, stripBridgeSecrets } from './device-bridge';
import { MAX_CHARS, MAX_FILES, UNSORTED, cleanCategory } from './knowledge';
import { MEMORY_CATEGORIES, buildPositiveEvidence, mergePreferenceIntoSteps, normalizeCategory } from './memory-preferences';
import { findBuiltin } from './builtin-playbooks';
import { SAVED_SKILL_LIMIT, savedSkillFields, skillRefSchema, type SkillRef } from './skills';
import { buildSkillMarkdownFromSop, fanOutOriginKey, generalizeSopName, stepSkillsOf } from './sop-skill';
import { DATETIME_RE, MAX_TASK_DEPTH, applyChanges, changedIds, layoutChangeSchema, layoutSchema, tasksViewPrefSchema, type Layout, type LayoutChange, type WorkflowStatus } from './task-tree';
import { buildNewSopSteps, isNewSopRef, newSopNameFromRef } from './tuning';
import { sameTimestamp } from './workspace-sync';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/integrations/supabase/types';
const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
async function syncMirrorSafe(db: SupabaseClient<Database>, userId: string) {
  const { mirrorIfLocal } = await import('./kb-mirror.server');
  await mirrorIfLocal(db, userId);
}
const MATERIAL_COLUMNS = 'id,owner_id,kind,category,title,content,alias,real_name,source,path,proposed_category,task_id,created_at,updated_at,deleted_at';
const MAX_MATERIAL_ROWS = MAX_FILES + 500;
export type MaterialRow = {
  id: string; owner_id: string; kind: string; category: string; title: string; content: string;
  alias: string; real_name: string; source: string; path: string; proposed_category: string | null;
  task_id: string | null; created_at: string; updated_at: string; deleted_at: string | null;
};

export const getWorkspace = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ offset: z.number().int().nonnegative().default(0) }).parse(d)).handler(async ({ context, data }) => {
  const db = context.supabase;
  const all = await Promise.all([
    db.from('workbench_tasks').select('*', { count: 'exact' }).order('updated_at', { ascending: false }).range(data.offset, data.offset + 49),
    db.from('workbench_results').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(data.offset, data.offset + 49),
    db.from('workbench_playbooks').select('*').order('created_at', { ascending: false }).limit(50),
    db.from('workbench_versions').select('*').order('version', { ascending: false }).limit(200),
    db.from('workbench_settings').select('*').maybeSingle(),
    db.from('workbench_materials').select(MATERIAL_COLUMNS).is('deleted_at' as never, null).order('created_at', { ascending: true }).limit(MAX_MATERIAL_ROWS),
    db.from('workbench_chat_messages').select('id,surface,role,content,suggestions,created_at').is('task_id', null).order('created_at', { ascending: false }).limit(200),
    db.from('workbench_memories').select('*').order('updated_at', { ascending: false }).limit(200),
    db.from('workbench_materials').select(MATERIAL_COLUMNS).not('deleted_at' as never, 'is', null).order('deleted_at' as never, { ascending: false }).limit(MAX_MATERIAL_ROWS),
  ]);
  for (const r of all) if (r.error) throw new Error(r.error.message);
  const activeMats = ((all[5].data ?? []) as unknown as MaterialRow[]).map((m) => (m.kind === 'knowledge' ? { ...m, content: m.content.slice(0, 240) } : m));
  const trashedMats = ((all[8].data ?? []) as unknown as MaterialRow[]).map((m) => (m.kind === 'knowledge' ? { ...m, content: m.content.slice(0, 240) } : m));
  let playbooks = all[2].data ?? [];
  let versions = all[3].data ?? [];
  let settingsRow = all[4].data;
  let rawKb = settingsRow ? kbShape.parse(settingsRow.kb) : null;
  if (data.offset === 0) {
    const sysMap = rawKb?.systemDefaultSops;
    const pbIdSet = new Set(playbooks.map((p) => p.id));
    const missingSys = SYSTEM_SOP_DEFS.some((def) => {
      const id = sysMap?.[def.key];
      return !id || (playbooks.length < 50 && !pbIdSet.has(id));
    });
    if (missingSys) {
      const { ensureSystemDefaultSops } = await import('./system-default-sops.server');
      const ensured = await ensureSystemDefaultSops(db, context.userId, playbooks, settingsRow?.kb ?? {});
      if (ensured.createdPlaybooks.length) playbooks = [...ensured.createdPlaybooks, ...playbooks] as typeof playbooks;
      if (ensured.createdVersions.length) versions = [...ensured.createdVersions, ...versions] as typeof versions;
      rawKb = ensured.updatedKb;
      if (!settingsRow) {
        const refreshed = await db.from('workbench_settings').select('*').maybeSingle();
        if (!refreshed.error && refreshed.data) settingsRow = refreshed.data;
      }
    }
    void import('./agent-snapshot.server').then(({ refreshLocalAgentSnapshotSafe }) => refreshLocalAgentSnapshotSafe(db)).catch(() => undefined);
  }
  const safeKb = rawKb ? { ...rawKb, bridge: stripBridgeSecrets(rawKb.bridge) } : null;
  return {
    tasks: (all[0].data ?? []).map((t) => ({ ...t, state: json(upgradeState(t.state)) })), results: all[1].data ?? [], playbooks, versions,
    settings: settingsRow ? { ...settingsRow, kb: json(safeKb) } : null,
    // 知识库文件正文留在云端，页面只拿开头用于识别和搜索。
    materials: activeMats, taskCount: all[0].count ?? 0, resultCount: all[1].count ?? 0,
    chat: (all[6].data ?? []).reverse().map((m) => ({ id: m.id, surface: m.surface, role: m.role, content: m.content, suggestions: z.array(z.string()).catch([]).parse(m.suggestions), created_at: m.created_at })),
    memories: all[7].data ?? [],
    trashedMaterials: trashedMats,
  };
});

// 轻量工作台水位戳：跨标签页、跨设备同步或外部 Agent 改库后，仅凭摘要变化即可决定是否刷新。
export const getWorkspaceWatermark = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }) => {
  const { computeWorkspaceWatermark } = await import('./workspace-bundle.server');
  const watermark = await computeWorkspaceWatermark(context.supabase);
  return { watermark };
});

export const createTask = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ input: z.string().min(1).max(20000), playbookId: z.string().max(80).nullable().default(null), sample: z.boolean().default(false), materialIds: z.array(z.string().uuid()).max(20).default([]), images: z.array(imageRefSchema).max(3).default([]) }).parse(d)).handler(async ({ data, context }) => {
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
  // 交代这件事时就附上的资料和图片，直接算进这件事。
  if (!data.sample) state = { ...state, materialIds: data.materialIds, images: data.images };
  const r = await context.supabase.from('workbench_tasks').insert({ owner_id: context.userId, title: data.input.slice(0, 40), state: json(state) }).select('*').single();
  if (r.error) throw new Error(r.error.message);
  return r.data;
});

export const mutateTask = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid(), revision: z.number().int().nonnegative(), action: userActionSchema, remarks: z.array(remarkInputSchema).max(REMARK_LIMIT).default([]) }).parse(d)).handler(async ({ data, context }) => {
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
  await fileOutputs(context.supabase, made, data.id);
  // 机主这次说的话原样记下（旁路，不影响任务）：示例任务不记。
  if (data.remarks.length && !state.sample) { const { saveRemarks } = await import('./remarks.server'); await saveRemarks(context.supabase, context.userId, data.id, state, data.remarks); }
  return { ...r.data, state: json(state), revision: applied.data };
});

// 确认页里把步骤定成自己的 SOP 或启用单点 Skill 直跑：
// new=新建一套通用 SOP，version=存成已有那套的新一版，original=退回那套现在的步骤，skill=单点任务按 Skill 直跑（不建假 SOP），save_skills=仅保存勾选的通用 Skill 并回挂到当前任务步骤。
// 可同时把机主勾选的泛化 Skill 草案一次写入账号 Skill 库并自动回挂到对应步骤。
const saveSkillProposalInput = z.object({
  proposalId: z.string().max(60).optional(),
  name: z.string().min(1).max(120),
  content: z.string().min(1).max(12000),
  stepIds: z.array(z.string().max(80)).max(20).default([]),
});
export const adoptSop = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  taskId: z.string().uuid(), revision: z.number().int().nonnegative(), mode: z.enum(['new', 'version', 'original', 'skill', 'save_skills']),
  title: z.string().max(120).default(''), targetId: z.string().uuid().optional(), force: z.boolean().default(false),
  saveSkills: z.array(saveSkillProposalInput).max(6).default([]),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const r = await db.from('workbench_tasks').select('*').eq('id', data.taskId).single();
  if (r.error) throw new Error('没找到这件事');
  if (r.data.revision !== data.revision) throw new Error('这件事已在其他页面变化，请刷新后重试');
  const prev = upgradeState(r.data.state);
  if (prev.sample || prev.status !== 'confirming' || !prev.understanding.ready || !prev.steps.length) throw new Error('现在不能调整执行方式');
  let steps = normalizeSteps(z.array(stepSchema).parse(prev.steps));
  let nextSkillProposals = prev.skillProposals ? [...prev.skillProposals] : undefined;

  // 若是新建/更新/退回 SOP，先读 SOP 库并在新建前查重，避免用户取消时提前写入孤儿 Skill。
  let pbList: { id: string; title: string; current_version: number; revision: number }[] = [];
  let verList: { playbook_id: string; version: number; steps: unknown }[] = [];
  const stepsOf = (id: string, version: number) => z.array(stepSchema).catch([]).parse(verList.find((v) => v.playbook_id === id && v.version === version)?.steps ?? []);
  if (data.mode === 'new' || data.mode === 'version' || data.mode === 'original') {
    const [pb, vs] = await Promise.all([
      db.from('workbench_playbooks').select('id,title,current_version,revision').limit(200),
      db.from('workbench_versions').select('playbook_id,version,steps').order('version', { ascending: false }).limit(500),
    ]);
    if (pb.error || vs.error) throw new Error('读取你的 SOP 失败，请重试');
    pbList = pb.data ?? [];
    verList = vs.data ?? [];
    if (data.mode === 'new') {
      const title = data.title.trim();
      if (!title) throw new Error('给这套 SOP 起个名字');
      const similar = data.force ? [] : similarSops(title, steps, pbList.map((p) => ({ id: p.id, title: p.title, steps: stepsOf(p.id, p.current_version) })));
      if (similar.length) return { similar: similar.map((x) => ({ id: x.id, title: x.title })), row: null };
    }
  }

  // 若机主勾选了建议新建的通用 Skill（original 退回原版时不写入），幂等入库（同名复用已有、遵守上限）并自动回挂到对应非高风险步骤。
  if (data.saveSkills.length > 0 && data.mode !== 'original') {
    const existingSkillsRes = await db.from('workbench_skills').select('id,name').limit(SAVED_SKILL_LIMIT + 10);
    if (existingSkillsRes.error) throw new Error('读取 Skill 库失败，请重试');
    const existingSkills = [...(existingSkillsRes.data ?? [])];
    const savedByStep = new Map<string, SkillRef[]>();
    const savedProposalIdMap = new Map<string, string>();
    for (const item of data.saveSkills) {
      const fields = savedSkillFields({ name: generalizeSopName(item.name).suggested || item.name, content: item.content });
      const hit = existingSkills.find((s) => s.name.trim().toLowerCase() === fields.name.trim().toLowerCase());
      let skillRef: SkillRef;
      if (hit) {
        skillRef = { id: hit.id, name: hit.name };
      } else {
        if (existingSkills.length >= SAVED_SKILL_LIMIT) {
          throw new Error(`账号里最多保存 ${SAVED_SKILL_LIMIT} 个 Skill，请先到「Skill」板块清理后再新建`);
        }
        const ins = await db
          .from('workbench_skills')
          .insert({ owner_id: context.userId, name: fields.name, description: fields.description, content: fields.content })
          .select('id,name')
          .single();
        if (ins.error || !ins.data) throw new Error(`保存 Skill「${fields.name}」失败，请重试`);
        skillRef = { id: ins.data.id, name: ins.data.name };
        existingSkills.push(ins.data);
      }
      if (item.proposalId) savedProposalIdMap.set(item.proposalId, skillRef.id);
      const firstWork = steps.find((st) => st.kind === 'work');
      const targetSteps = item.stepIds.length ? item.stepIds : firstWork ? [firstWork.id] : [];
      for (const sid of targetSteps) {
        const list = savedByStep.get(sid) ?? [];
        list.push(skillRef);
        savedByStep.set(sid, list);
      }
    }
    steps = normalizeSteps(steps.map((st) => {
      const extra = savedByStep.get(st.id);
      if (!extra?.length || st.kind !== 'work') return st;
      const merged = stepSkillsOf({ skill: st.skill, skills: [...(st.skills ?? []), ...extra] }).slice(0, 6);
      return { ...st, skill: merged[0] ?? null, skills: merged };
    }));
    if (nextSkillProposals && savedProposalIdMap.size > 0) {
      nextSkillProposals = nextSkillProposals.map((p) => {
        const sid = savedProposalIdMap.get(p.id);
        return sid ? { ...p, savedSkillId: sid } : p;
      });
    }
  }

  if (data.mode === 'save_skills') {
    if (!prev.playbookId) {
      const state = applyAction(prev, { type: 'skillRun', steps, ...(nextSkillProposals ? { skillProposals: nextSkillProposals } : {}) });
      const applied = await db.rpc('apply_workbench_task', { p_id: data.taskId, p_revision: data.revision, p_state: json(state), p_action: 'skillRun', p_results: [] });
      if (applied.error) throw new Error(applied.error.message);
      return { similar: [], row: { ...r.data, state: json(state), revision: applied.data } };
    }
    const state = applyAction(prev, {
      type: 'sop',
      playbookId: prev.playbookId,
      version: prev.playbookVersion,
      title: prev.playbookTitle || '我的 SOP',
      steps,
      ...(nextSkillProposals ? { skillProposals: nextSkillProposals } : {}),
    });
    const applied = await db.rpc('apply_workbench_task', { p_id: data.taskId, p_revision: data.revision, p_state: json(state), p_action: 'sop', p_results: [] });
    if (applied.error) throw new Error(applied.error.message);
    return { similar: [], row: { ...r.data, state: json(state), revision: applied.data } };
  }

  if (data.mode === 'skill') {
    const state = applyAction(prev, { type: 'skillRun', steps, ...(nextSkillProposals ? { skillProposals: nextSkillProposals } : {}) });
    const applied = await db.rpc('apply_workbench_task', { p_id: data.taskId, p_revision: data.revision, p_state: json(state), p_action: 'skillRun', p_results: [] });
    if (applied.error) throw new Error(applied.error.message);
    return { similar: [], row: { ...r.data, state: json(state), revision: applied.data } };
  }

  let sop: { playbookId: string; version: number; title: string; steps?: typeof steps };
  if (data.mode === 'new') {
    const title = data.title.trim();
    const p = await db.from('workbench_playbooks').insert({ owner_id: context.userId, title, purpose: prev.understanding.goal.slice(0, 500) }).select().single();
    if (p.error) throw new Error('SOP 没有存成功，请重试');
    const v = await db.from('workbench_versions').insert({ owner_id: context.userId, playbook_id: p.data.id, version: 1, steps: json(steps), change_note: `从任务「${r.data.title}」新建` });
    if (v.error) throw new Error('SOP 没有存成功，请重试');
    sop = { playbookId: p.data.id, version: 1, title, steps };
  } else {
    const id = data.targetId ?? prev.playbookId;
    const p = pbList.find((x) => x.id === id);
    if (!p) throw new Error('没找到这套 SOP');
    if (data.mode === 'original') {
      const original = stepsOf(p.id, p.current_version);
      if (!original.length) throw new Error('这套 SOP 现在的步骤读不出来');
      sop = { playbookId: p.id, version: p.current_version, title: p.title, steps: original };
    } else {
      const v = await db.rpc('publish_workbench_version', { p_id: p.id, p_revision: p.revision, p_steps: json(steps), p_note: `在任务「${r.data.title}」里调整` });
      if (v.error) throw new Error(v.error.message);
      sop = { playbookId: p.id, version: v.data, title: p.title, steps };
    }
  }
  const state = applyAction(prev, { type: 'sop', ...sop, ...(nextSkillProposals ? { skillProposals: nextSkillProposals } : {}) });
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
  await syncMirrorSafe(context.supabase, context.userId);
  return { path };
});

export const saveSettings = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ composer: z.string().max(20000).optional(), last_task_id: z.string().uuid().nullable().optional(), demo_mode: z.boolean().optional() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_settings').upsert({ owner_id: context.userId, updated_at: new Date().toISOString(), ...(data.composer !== undefined ? { composer: data.composer } : {}), ...(data.last_task_id !== undefined ? { last_task_id: data.last_task_id } : {}), ...(data.demo_mode !== undefined ? { demo_mode: data.demo_mode } : {}) });
  if (r.error) throw new Error(r.error.message);
  return { ok: true };
});

export const saveResult = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid(), content: z.string().max(60000), expectedContent: z.string().max(60000).optional() }).parse(d)).handler(async ({ data, context }) => {
  if (data.expectedContent !== undefined) {
    const cur = await context.supabase.from('workbench_results').select('content').eq('id', data.id).single();
    if (cur.error) throw new Error('没找到这份成果');
    if (cur.data.content !== data.expectedContent) throw new Error('这份成果已在其他页面更新，请刷新后再修改');
  }
  const r = await context.supabase.from('workbench_results').update({ content: data.content }).eq('id', data.id).select().single();
  if (r.error) throw new Error('没找到这份成果');
  return r.data;
});

const materialInput = z.object({ kind: z.enum(['business', 'client', 'knowledge']), source: z.string().max(200).optional(), path: z.string().max(300).default(''), category: z.string().max(130).default(''), title: z.string().min(1).max(120), content: z.string().max(40000), alias: z.string().max(40).default(''), real_name: z.string().max(40).default('') });
export const saveMaterial = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => materialInput.extend({ id: z.string().uuid().optional(), expectedUpdatedAt: z.string().optional() }).parse(d)).handler(async ({ data, context }) => {
  const { id, source, expectedUpdatedAt, ...values } = data;
  if (id && expectedUpdatedAt) {
    const cur = await context.supabase.from('workbench_materials').select('updated_at').eq('id', id).maybeSingle();
    if (!cur.data) throw new Error('没找到这份资料');
    if (!sameTimestamp(cur.data.updated_at, expectedUpdatedAt)) throw new Error('这份资料已在其他页面更新，请刷新后再修改');
  }
  const r = id
    ? await context.supabase.from('workbench_materials').update({ ...values, updated_at: new Date().toISOString() }).eq('id', id).select(MATERIAL_COLUMNS).single()
    : await context.supabase.from('workbench_materials').insert({ ...values, owner_id: context.userId, source: source || '手动填写' }).select(MATERIAL_COLUMNS).single();
  if (r.error) throw new Error('资料没有保存成功，请重试');
  await syncMirrorSafe(context.supabase, context.userId);
  return r.data as unknown as MaterialRow;
});
export const deleteMaterial = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const now = new Date().toISOString();
  const r = await context.supabase.from('workbench_materials').update({ deleted_at: now, updated_at: now } as never).eq('id', data.id).is('deleted_at' as never, null);
  if (r.error) throw new Error('移入回收站失败，请重试');
  await syncMirrorSafe(context.supabase, context.userId);
  return { ok: true };
});
export const importMaterials = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  source: z.string().max(200),
  rows: z.array(z.object({ title: z.string().min(1).max(120), content: z.string().min(1).max(40000), alias: z.string().max(40), real_name: z.string().max(40), raw: z.record(z.string().max(300), z.string().max(20000)) })).min(1).max(200),
}).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_materials').insert(data.rows.map((row) => ({ ...row, raw: json(row.raw), kind: 'client', owner_id: context.userId, source: data.source }))).select('id');
  if (r.error) throw new Error('导入没有成功，请重试');
  await syncMirrorSafe(context.supabase, context.userId);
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
  files: z.array(z.object({ path: z.string().min(1).max(500), title: z.string().min(1).max(120), content: z.string().min(1).max(MAX_CHARS), category: z.string().max(130) })).min(1).max(100),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  // 同批次内按 path 去重，并清理 NUL 字节避免数据库拒收。
  const dedup = new Map<string, (typeof data.files)[number]>();
  for (const f of data.files) {
    const cleanContent = f.content.replace(/\u0000/g, '').trim();
    if (!cleanContent) continue;
    dedup.set(f.path, { ...f, title: f.title.replace(/\u0000/g, '').trim() || '未命名', content: cleanContent });
  }
  const batch = [...dedup.values()];
  if (!batch.length) return { added: 0, updated: 0 };
  // 数据库按 (owner_id, path) 唯一：先查同路径是否已被自己其他文件夹占用，冲突时自动带文件夹前缀区分，避免唯一键报错。
  const existing = await db.from('workbench_materials').select('id,path,source').eq('kind', 'knowledge').is('deleted_at' as never, null).in('path', batch.map((f) => f.path));
  if (existing.error) throw new Error('读取知识库失败，请重试');
  const existingByPath = new Map(existing.data.map((m) => [m.path, m]));
  const scopedPrefix = data.workspace.trim() ? `${data.workspace.trim()}/` : 'folder/';
  const resolvedMap = new Map<string, (typeof batch)[number]>();
  for (const f of batch) {
    const hit = existingByPath.get(f.path);
    const next = !hit || hit.source === data.workspace ? f : { ...f, path: `${scopedPrefix}${f.path}`.slice(0, 500) };
    resolvedMap.set(next.path, next);
  }
  const resolved = [...resolvedMap.values()];
  const originalPaths = new Set(batch.map((f) => f.path));
  const extraPaths = resolved.filter((f) => !originalPaths.has(f.path)).map((f) => f.path);
  if (extraPaths.length) {
    const extra = await db.from('workbench_materials').select('id,path,source').eq('kind', 'knowledge').is('deleted_at' as never, null).in('path', extraPaths);
    if (extra.error) throw new Error('读取知识库失败，请重试');
    for (const m of extra.data) existingByPath.set(m.path, m);
  }
  const now = new Date().toISOString(); let added = 0; let updated = 0;
  const fresh = resolved.filter((f) => !existingByPath.has(f.path));
  if (fresh.length) {
    const r = await db.from('workbench_materials').insert(fresh.map((f) => ({ owner_id: context.userId, kind: 'knowledge', path: f.path, title: f.title, content: f.content, category: cleanCategory(f.category), source: data.workspace })));
    if (r.error) throw new Error('文件没有存入知识库，请重试');
    added = fresh.length;
  }
  const toUpdate = resolved.filter((f) => existingByPath.has(f.path));
  for (const f of toUpdate) {
    const id = existingByPath.get(f.path)?.id; if (!id) continue;
    const category = cleanCategory(f.category);
    const r = await db.from('workbench_materials').update({ content: f.content, source: data.workspace, updated_at: now, ...(category ? { category } : {}) }).eq('id', id);
    if (r.error) throw new Error('文件没有更新成功，请重试');
    updated += 1;
  }
  await syncMirrorSafe(db, context.userId);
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
    const old = await db.from('workbench_materials').select('id,path').eq('kind', 'knowledge').eq('source', data.merge.root).neq('path', '').is('deleted_at' as never, null).limit(MAX_MATERIAL_ROWS);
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
  const now = new Date().toISOString();
  const r = await context.supabase.from('workbench_materials').update(data.proposal ? { proposed_category: category, updated_at: now } : { category, updated_at: now }).eq('id', data.id).eq('kind', 'knowledge').is('deleted_at' as never, null);
  if (r.error) throw new Error('没有改成功，请重试');
  await syncMirrorSafe(context.supabase, context.userId);
  return { ok: true };
});
// 固化（或放弃）AI 提出的分类方案。
export const settleKnowledge = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ accept: z.boolean() }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const now = new Date().toISOString();
  const ms = await db.from('workbench_materials').select('id,proposed_category').eq('kind', 'knowledge').is('deleted_at' as never, null).not('proposed_category', 'is', null).limit(MAX_MATERIAL_ROWS);
  if (ms.error) throw new Error('读取方案失败，请重试');
  if (data.accept) {
    if (!ms.data.length) throw new Error('现在没有待确认的方案');
    const groups = new Map<string, string[]>();
    for (const m of ms.data) { const c = cleanCategory(m.proposed_category ?? '') || UNSORTED; groups.set(c, [...(groups.get(c) ?? []), m.id]); }
    for (const [category, ids] of groups) {
      const r = await db.from('workbench_materials').update({ category, proposed_category: null, updated_at: now }).in('id', ids);
      if (r.error) throw new Error('固化没有完成，请再点一次');
    }
  } else if (ms.data.length) {
    const r = await db.from('workbench_materials').update({ proposed_category: null, updated_at: now }).in('id', ms.data.map((m) => m.id));
    if (r.error) throw new Error('没有放弃成功，请重试');
  }
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  const saved = await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, chat: data.accept ? kb.chat : [], fixedAt: data.accept ? new Date().toISOString() : kb.fixedAt }) });
  if (saved.error) throw new Error(saved.error.message);
  if (data.accept) await syncMirrorSafe(db, context.userId);
  return { ok: true };
});
// 按文字搜索知识库（标题、路径、正文）。
export const searchKnowledge = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ q: z.string().min(2).max(60) }).parse(d)).handler(async ({ data, context }) => {
  const q = data.q.replace(/[,()%_\\"*]/g, ' ').trim();
  if (q.length < 2) return [];
  const r = await context.supabase.from('workbench_materials').select('id,content').is('deleted_at' as never, null).or(`title.ilike.%${q}%,path.ilike.%${q}%,content.ilike.%${q}%`).limit(30);
  if (r.error) throw new Error('搜索没有成功，请重试');
  return r.data.map((m) => { const at = m.content.indexOf(q); return { id: m.id, snippet: at >= 0 ? m.content.slice(Math.max(0, at - 30), at + 60).replace(/\s+/g, ' ') : '' }; });
});


// 任务清单的整理：只改“归到哪个项目、优先级、长期/短期、母子关系、计划日期”。每次改动前先存一份当时的结构，最多留 20 份。
type Db = SupabaseClient<Database>;
async function reorganize(db: Db, userId: string, changes: LayoutChange[], reason: string) {
  const [all, st] = await Promise.all([
    db.from('workbench_tasks').select('id,project,priority,horizon').limit(2000),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (all.error) throw new Error('读取任务失败，请重试');
  const kb = kbShape.parse(st.data?.kb ?? {});
  const before = z.array(layoutSchema).parse(
    all.data.map((row) => {
      const m = kb.taskMeta[row.id];
      return { ...row, parentId: m?.parentId ?? null, startAt: m?.startAt ?? null, dueDate: m?.dueDate ?? null, workflowStatus: m?.workflowStatus ?? null };
    }),
  );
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
  const beforeById = new Map(before.map((b) => [b.id, b]));
  const groups = new Map<string, { value: { project: string; priority: Layout['priority']; horizon: Layout['horizon'] }; ids: string[] }>();
  let metaChanged = false;
  for (const t of after) {
    if (!ids.has(t.id)) continue;
    const prev = beforeById.get(t.id);
    if (!prev || prev.project !== t.project || prev.priority !== t.priority || prev.horizon !== t.horizon) {
      const key = JSON.stringify([t.project, t.priority, t.horizon]);
      const g = groups.get(key) ?? { value: { project: t.project, priority: t.priority, horizon: t.horizon }, ids: [] };
      g.ids.push(t.id); groups.set(key, g);
    }
    if (!prev || (prev.parentId ?? null) !== (t.parentId ?? null) || (prev.startAt ?? null) !== (t.startAt ?? null) || (prev.dueDate ?? null) !== (t.dueDate ?? null) || (prev.workflowStatus ?? null) !== (t.workflowStatus ?? null)) {
      metaChanged = true;
    }
  }
  const now = new Date().toISOString();
  for (const g of groups.values()) {
    const r = await db.from('workbench_tasks').update({ ...g.value, updated_at: now }).in('id', g.ids);
    if (r.error) throw new Error('有一部分没有改成功；可以在“还原”里回到改动前');
  }
  if (metaChanged) {
    const nextMeta: Record<string, { parentId?: string | null; startAt?: string | null; dueDate?: string | null; workflowStatus?: WorkflowStatus | null; fanOutOrigin?: { sourceTaskId: string; sourceStepId: string; sourceItemId: string } | null; updatedAt?: string | null }> = {};
    for (const t of after) {
      const prevEntry = kb.taskMeta[t.id];
      const prevOrigin = prevEntry?.fanOutOrigin ?? null;
      if (t.parentId || t.startAt || t.dueDate || t.workflowStatus || prevOrigin) {
        const prevUpdatedAt = prevEntry?.updatedAt ?? null;
        nextMeta[t.id] = {
          ...(t.parentId ? { parentId: t.parentId } : {}),
          ...(t.startAt ? { startAt: t.startAt } : {}),
          ...(t.dueDate ? { dueDate: t.dueDate } : {}),
          ...(t.workflowStatus ? { workflowStatus: t.workflowStatus } : {}),
          ...(prevOrigin ? { fanOutOrigin: prevOrigin } : {}),
          updatedAt: ids.has(t.id) ? now : prevUpdatedAt,
        };
      }
    }
    const r = await db.from('workbench_settings').upsert({ owner_id: userId, kb: json({ ...kb, taskMeta: nextMeta }), updated_at: now });
    if (r.error) throw new Error('日期、状态或母子关系没有存成功；可以在“还原”里回到改动前');
  }
  return { changed: ids.size };
}
const MANUAL = '手动调整';
export const changeTaskLayout = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ changes: z.array(layoutChangeSchema).min(1).max(2000), reason: z.string().max(200).default(MANUAL) }).parse(d)).handler(async ({ data, context }) => reorganize(context.supabase, context.userId, data.changes, data.reason || MANUAL));
export const saveViewPrefs = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ board: z.enum(['tasks', 'playbooks', 'skills']), pref: z.unknown().nullable() }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  if (st.error) throw new Error('读取展示规则失败，请重试');
  const kb = kbShape.parse(st.data?.kb ?? {});
  const nextPrefs = { ...kb.viewPrefs };
  if (data.pref === null) {
    delete nextPrefs[data.board];
  } else if (data.board === 'tasks') {
    nextPrefs.tasks = tasksViewPrefSchema.parse(data.pref);
  } else if (data.board === 'playbooks') {
    nextPrefs.playbooks = sopViewPrefSchema.parse(data.pref);
  } else {
    nextPrefs.skills = skillViewPrefSchema.parse(data.pref);
  }
  const r = await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, viewPrefs: nextPrefs }), updated_at: new Date().toISOString() });
  if (r.error) throw new Error('展示规则没有保存成功，请重试');
  return { viewPrefs: nextPrefs };
});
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
  const st = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
  if (!st.error && st.data?.kb) {
    const kb = kbShape.parse(st.data.kb);
    if (kb.chatSessions.length) {
      await context.supabase.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, chatSessions: [] }) });
    }
  }
  return { ok: true };
});

// ── 删除：每个人只能删自己的；连带的数据在数据库里一次删完，要么全成功要么全不动。──
// 删任务：过程记录和名下成果一起删；归档到知识库的产出文件默认保留，withFiles 时一起删。
export const deleteTasks = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(200), withFiles: z.boolean().default(false) }).parse(d)).handler(async ({ data, context }) => {
  const existing = await context.supabase.from('workbench_tasks').select('id,title').in('id', data.ids);
  const r = await context.supabase.rpc('delete_workbench_tasks', { p_ids: data.ids, p_with_files: data.withFiles });
  if (r.error) throw new Error('删除失败，什么都没有删，请重试');
  const now = new Date().toISOString();
  const { recordSyncTombstones } = await import('./workspace-bundle.server');
  await recordSyncTombstones(
    context.supabase,
    context.userId,
    (existing.data ?? []).map((t) => ({ kind: 'task', id: t.id, key: t.title, deletedAt: now })),
  );
  return { count: r.data };
});
// 删单份成果：任务保留；这一步有多张卡时，任务里对应的那张卡同步去掉。
export const deleteResult = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const res = await db.from('workbench_results').select('id,task_id,title').eq('id', data.id).single();
  if (res.error) throw new Error('没找到这份成果');
  const task = res.data.task_id ? await db.from('workbench_tasks').select('*').eq('id', res.data.task_id).maybeSingle() : { data: null };
  const prev = task.data ? upgradeState(task.data.state) : null;
  const next = prev ? dropResultItem(prev, res.data.title) : null;
  const changed = !!task.data && !!next && next !== prev;
  const r = await db.rpc('delete_workbench_result', changed ? { p_id: data.id, p_task_id: task.data!.id, p_revision: task.data!.revision, p_state: json(next) } : { p_id: data.id });
  if (r.error) throw new Error(r.error.message.includes('其他页面') ? r.error.message : '删除失败，请重试');
  return { task: changed ? { ...task.data!, state: json(next), revision: r.data } : null };
});
// 删 SOP：各个版本一起删；用过它的任务保留（任务里存着当时的步骤）。
export const deletePlaybook = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_playbooks').delete().eq('id', data.id).select('id,title');
  if (r.error || !r.data.length) throw new Error('删除失败，请重试');
  const now = new Date().toISOString();
  const { recordSyncTombstones } = await import('./workspace-bundle.server');
  await recordSyncTombstones(
    context.supabase,
    context.userId,
    r.data.map((p) => ({ kind: 'playbook', id: p.id, key: p.title, deletedAt: now })),
  );
  return { ok: true };
});
export const restoreSystemDefaultSopFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ key: z.enum(['knowledge', 'sop', 'tasks']) }).parse(d))
  .handler(async ({ data, context }) => {
    const { restoreSystemDefaultSop } = await import('./system-default-sops.server');
    return restoreSystemDefaultSop(context.supabase, context.userId, data.key);
  });
// 批量移入回收站：只移入工作台回收站（可恢复），不碰电脑上的文件；引用它的成果保留。
export const deleteMaterials = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(MAX_MATERIAL_ROWS) }).parse(d)).handler(async ({ data, context }) => {
  const now = new Date().toISOString();
  const r = await context.supabase.from('workbench_materials').update({ deleted_at: now, updated_at: now } as never).in('id', data.ids).is('deleted_at' as never, null).select('id');
  if (r.error) throw new Error('移入回收站失败，什么都没有删，请重试');
  await syncMirrorSafe(context.supabase, context.userId);
  return { count: r.data.length };
});
// 删整个分类：这一类和它下面各层里的知识库文件移入回收站（可恢复），同时去掉空分类。
export const deleteCategory = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ path: z.string().min(1).max(130) }).parse(d)).handler(async ({ data, context }) => {
  const path = cleanCategory(data.path); const db = context.supabase;
  if (!path) throw new Error('没找到这个分类');
  const inside = (c: string) => c === path || c.startsWith(`${path}/`);
  const all = await db.from('workbench_materials').select('id,category').eq('kind', 'knowledge').is('deleted_at' as never, null).limit(MAX_MATERIAL_ROWS);
  if (all.error) throw new Error('删除失败，请重试');
  const ids = all.data.filter((m) => inside(m.category)).map((m) => m.id);
  const now = new Date().toISOString();
  if (ids.length) { const r = await db.from('workbench_materials').update({ deleted_at: now, updated_at: now } as never).in('id', ids).is('deleted_at' as never, null); if (r.error) throw new Error('移入回收站失败，什么都没有删，请重试'); }
  const st = await db.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  if (kb.folders.some(inside)) { const r = await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, folders: kb.folders.filter((f) => !inside(f)) }) }); if (r.error) throw new Error('文件已删除，但空分类没有去掉，请重试'); }
  await syncMirrorSafe(db, context.userId);
  return { count: ids.length };
});
// 从回收站恢复资料/知识库文件；如果同名路径已被新导入占用，自动带前缀避免冲突。
export const restoreMaterials = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(MAX_MATERIAL_ROWS) }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const trashed = await db.from('workbench_materials').select('id,path').in('id', data.ids).not('deleted_at' as never, 'is', null);
  if (trashed.error) throw new Error('读取回收站失败，请重试');
  const trashedRows = (trashed.data ?? []) as unknown as { id: string; path: string }[];
  if (!trashedRows.length) return { count: 0 };
  const paths = [...new Set(trashedRows.map((m) => m.path).filter(Boolean))];
  const active = paths.length ? await db.from('workbench_materials').select('path').is('deleted_at' as never, null).in('path', paths) : { data: [], error: null };
  if (active.error) throw new Error('检查已有文件失败，请重试');
  const activeRows = (active.data ?? []) as unknown as { path: string }[];
  const taken = new Set(activeRows.map((m) => m.path));
  const now = new Date().toISOString();
  let count = 0;
  for (const m of trashedRows) {
    const patch: Record<string, unknown> = { deleted_at: null, updated_at: now };
    if (m.path) {
      let target = m.path;
      if (taken.has(target)) { target = `恢复/${m.id.slice(0, 8)}/${m.path}`.slice(0, 500); patch['path'] = target; }
      taken.add(target);
    }
    const r = await db.from('workbench_materials').update(patch as never).eq('id', m.id).not('deleted_at' as never, 'is', null);
    if (r.error) throw new Error('恢复失败，请重试');
    count += 1;
  }
  await syncMirrorSafe(db, context.userId);
  return { count };
});
// 彻底删除回收站里的指定记录（不可恢复；保留电脑原文件与已生成的成果）。
export const purgeMaterials = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(MAX_MATERIAL_ROWS) }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_materials').delete().in('id', data.ids).not('deleted_at' as never, 'is', null).select('id,kind,title');
  if (r.error) throw new Error('彻底删除失败，请重试');
  const rows = (r.data ?? []) as unknown as { id: string; kind: string; title: string }[];
  const now = new Date().toISOString();
  const { recordSyncTombstones } = await import('./workspace-bundle.server');
  await recordSyncTombstones(
    context.supabase,
    context.userId,
    rows.map((m) => ({ kind: 'material', id: m.id, key: `${m.kind}:${m.title}`, deletedAt: now })),
  );
  return { count: rows.length };
});
// 清空回收站（不可恢复；仅清除当前账号已在回收站里的记录）。
export const emptyTrash = createServerFn({ method: 'POST' }).middleware([requireUser]).handler(async ({ context }) => {
  const r = await context.supabase.from('workbench_materials').delete().not('deleted_at' as never, 'is', null).select('id,kind,title');
  if (r.error) throw new Error('清空回收站失败，请重试');
  const rows = (r.data ?? []) as unknown as { id: string; kind: string; title: string }[];
  const now = new Date().toISOString();
  const { recordSyncTombstones } = await import('./workspace-bundle.server');
  await recordSyncTombstones(
    context.supabase,
    context.userId,
    rows.map((m) => ({ kind: 'material', id: m.id, key: `${m.kind}:${m.title}`, deletedAt: now })),
  );
  return { count: rows.length };
});
// 知识库新建一份文字文件（如果目标文件夹还不存在，一并记进文件夹列表）。
export const createKnowledgeFile = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(MAX_CHARS),
  category: z.string().max(130).default(''),
  source: z.string().trim().max(200).default(''),
  path: z.string().trim().max(300).default(''),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const category = cleanCategory(data.category);
  const content = data.content.replace(/\u0000/g, '').trim();
  if (!content) throw new Error('请填写文件内容');
  const r = await db.from('workbench_materials').insert({
    owner_id: context.userId, kind: 'knowledge', category, title: data.title.replace(/\u0000/g, '').trim(),
    content, source: data.source || '手动新建', path: data.path || '',
  }).select(MATERIAL_COLUMNS).single();
  if (r.error) throw new Error('文件没有保存成功，请重试');
  if (category) {
    const st = await db.from('workbench_settings').select('kb').maybeSingle();
    const kb = kbShape.parse(st.data?.kb ?? {});
    if (!kb.folders.includes(category)) {
      const folders = [...kb.folders, category].slice(-200);
      await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, folders }) });
    }
  }
  await syncMirrorSafe(db, context.userId);
  return r.data as unknown as MaterialRow;
});
// 根据标题与正文，让 AI 结合现有知识库文件夹给出归档位置建议（只提议，不自动写入）。
export const suggestKnowledgePlacement = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  title: z.string().trim().max(120).default(''),
  content: z.string().trim().min(1).max(8000),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const [st, ms] = await Promise.all([
    db.from('workbench_settings').select('kb').maybeSingle(),
    db.from('workbench_materials').select('category').eq('kind', 'knowledge').is('deleted_at' as never, null).limit(500),
  ]);
  const kb = kbShape.parse(st.data?.kb ?? {});
  const { knownPaths } = await import('./knowledge');
  const catRows = (ms.data ?? []) as unknown as { category: string }[];
  const existing = knownPaths(catRows.map((m) => m.category), kb.folders);
  const { ModelError, askJson } = await import('./model.server');
  const schema = z.object({
    category: z.string().min(1).max(130),
    isNewFolder: z.boolean().default(false),
    reason: z.string().min(1).max(180),
    alternatives: z.array(z.string().min(1).max(130)).max(3).default([]),
  });
  const jsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['category', 'isNewFolder', 'reason', 'alternatives'],
    properties: {
      category: { type: 'string' },
      isNewFolder: { type: 'boolean' },
      reason: { type: 'string' },
      alternatives: { type: 'array', items: { type: 'string' } },
    },
  };
  try {
    const out = await askJson({
      name: 'knowledge_suggest_placement',
      system: '你是知识库整理助手。根据用户刚写的标题和内容，结合已有文件夹列表，给出最合适的归档文件夹路径（用“/”分隔，最多4层）。优先使用已有文件夹；如果确实不适合任何已有文件夹，可以建议新建一个清晰简短的文件夹路径，并把 isNewFolder 设为 true。只给简洁客观的理由，不要编造事实。',
      user: { 已有文件夹: existing, 标题: data.title || '未命名', 内容: data.content.slice(0, 3000) },
      schema: jsonSchema,
      parse: (v) => schema.parse(v),
    });
    const category = cleanCategory(out.category) || UNSORTED;
    const alternatives = [...new Set(out.alternatives.map(cleanCategory).filter((x) => x && x !== category))].slice(0, 3);
    return { category, isNewFolder: !existing.includes(category), reason: out.reason, alternatives };
  } catch (e) {
    if (e instanceof ModelError && e.status === 400 && isPrimaryDeviceEngine(kb.bridge.primaryEngine)) {
      const category = existing[0] || UNSORTED;
      return {
        category,
        isNewFolder: false,
        reason: '当前未配置内置模型密钥，请手动选择归档位置（不影响 Antigravity 主引擎）',
        alternatives: existing.slice(1, 3),
      };
    }
    throw e;
  }
});
// 清空我的全部数据：任务、成果、SOP、资料、对话、布局备份、设置。必须原样输入确认文字。
export const wipeMyData = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ confirm: z.literal('删除全部') }).parse(d)).handler(async ({ context }) => {
  const r = await context.supabase.rpc('wipe_workbench_data');
  if (r.error) throw new Error('没有清空成功，什么都没有删，请重试');
  return { ok: true };
});

// 知识库文件的全文：页面平时只拿开头，打开预览时才取全文。
export const getMaterialText = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_materials').select('content,updated_at').eq('id', data.id).single();
  if (r.error) throw new Error('没找到这份文件');
  return { content: r.data.content, updated_at: r.data.updated_at };
});
// 在工作台里改知识库文件的标题、文件夹和正文：只改工作台里的这一份，不写回电脑上的原文件。
export const saveMaterialText = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  id: z.string().uuid(),
  content: z.string().min(1).max(MAX_CHARS),
  title: z.string().trim().min(1).max(120).optional(),
  category: z.string().max(130).optional(),
  expectedUpdatedAt: z.string().optional(),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  if (data.expectedUpdatedAt) {
    const cur = await db.from('workbench_materials').select('updated_at').eq('id', data.id).is('deleted_at' as never, null).maybeSingle();
    if (!cur.data) throw new Error('没找到这份文件');
    if (!sameTimestamp(cur.data.updated_at, data.expectedUpdatedAt)) throw new Error('这份文件已在其他页面更新，请刷新后再修改');
  }
  const content = data.content.replace(/\u0000/g, '').trim();
  if (!content) throw new Error('文件内容不能为空');
  const patch: { content: string; updated_at: string; title?: string; category?: string } = { content, updated_at: new Date().toISOString() };
  if (data.title !== undefined) {
    const cleanTitle = data.title.replace(/\u0000/g, '').trim();
    if (!cleanTitle) throw new Error('文件标题不能为空');
    patch.title = cleanTitle;
  }
  let cleanCat: string | undefined;
  if (data.category !== undefined) {
    cleanCat = cleanCategory(data.category);
    patch.category = cleanCat;
  }
  const r = await db.from('workbench_materials').update(patch).eq('id', data.id).eq('kind', 'knowledge').is('deleted_at' as never, null).select('id');
  if (r.error || !r.data.length) throw new Error('没有保存成功，请重试');
  if (cleanCat) {
    const st = await db.from('workbench_settings').select('kb').maybeSingle();
    const kb = kbShape.parse(st.data?.kb ?? {});
    if (!kb.folders.includes(cleanCat)) {
      const folders = [...kb.folders, cleanCat].slice(-200);
      await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, folders }) });
    }
  }
  await syncMirrorSafe(db, context.userId);
  return { ok: true };
});

// 记忆与偏好库：手动新增或修改一条偏好记忆。
export const saveMemory = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  id: z.string().uuid().optional(),
  playbookId: z.string().uuid().nullable().optional(),
  playbookTitle: z.string().max(120).optional(),
  stepId: z.string().max(80).optional(),
  stepTitle: z.string().max(120).optional(),
  category: z.string().max(40).default('表达语气'),
  rule: z.string().min(2).max(600),
  rationale: z.string().max(600).optional(),
  enabled: z.boolean().optional(),
  signal: z.enum(['positive', 'negative']).optional(),
  exemplarRef: z.string().max(160).optional(),
  exemplarSnippet: z.string().max(800).optional(),
  taskId: z.string().uuid().nullable().optional(),
  target: z.enum(['preference', 'sop', 'knowledge', 'skill']).optional(),
  status: z.enum(['pending', 'confirmed']).optional(),
  said: z.string().max(2000).optional(),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const category = normalizeCategory(data.category);
  const now = new Date().toISOString();
  let playbookTitle = (data.playbookTitle ?? '').trim();
  if (data.playbookId && !playbookTitle) {
    const p = await db.from('workbench_playbooks').select('title').eq('id', data.playbookId).maybeSingle();
    if (p.data?.title) playbookTitle = p.data.title;
  }
  if (data.id) {
    const patch: Database['public']['Tables']['workbench_memories']['Update'] = {
      category,
      rule: data.rule.trim(),
      updated_at: now,
      ...(data.rationale !== undefined ? { rationale: data.rationale.trim() } : {}),
      ...(data.playbookId !== undefined ? { playbook_id: data.playbookId, playbook_title: data.playbookId ? playbookTitle : '' } : {}),
      ...(data.stepId !== undefined ? { step_id: data.stepId } : {}),
      ...(data.stepTitle !== undefined ? { step_title: data.stepTitle.trim() } : {}),
      ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
    };
    const r = await db.from('workbench_memories').update(patch).eq('id', data.id).select('*').single();
    if (r.error) throw new Error('这条偏好没有保存成功，请重试');
    return r.data;
  }
  const status = data.status === 'pending' ? 'pending' : 'confirmed';
  const positive = data.signal === 'positive';
  const evidencePayload = positive
    ? buildPositiveEvidence({
        exemplarRef: data.exemplarRef,
        exemplarSnippet: data.exemplarSnippet,
        title: (data.stepTitle || playbookTitle || '标杆样张').trim(),
      })
    : [];
  const r = await db.from('workbench_memories').insert({
    owner_id: context.userId,
    playbook_id: data.playbookId ?? null,
    playbook_title: data.playbookId ? playbookTitle : '',
    step_id: data.stepId ?? '',
    step_title: (data.stepTitle ?? '').trim(),
    category,
    rule: data.rule.trim(),
    rationale: (data.rationale ?? '').trim(),
    status,
    enabled: data.enabled ?? true,
    source: 'manual',
    evidence_count: 1,
    evidence: json(evidencePayload),
    window_days: 7,
    ...(data.target ? { target: data.target } : {}),
    ...(data.taskId !== undefined ? { task_id: data.taskId } : {}),
    ...(data.said !== undefined ? { said: data.said.trim().slice(0, 2000) } : {}),
    ...(status === 'confirmed' ? { confirmed_at: now } : {}),
    updated_at: now,
  }).select('*').single();
  if (r.error) throw new Error('新增偏好失败，请重试');
  return r.data;
});

// 审定或启停一条偏好建议：确认记入记忆库 / 忽略 / 恢复待审 / 暂停或恢复生效。
export const settleMemory = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  id: z.string().uuid(),
  status: z.enum(['pending', 'confirmed', 'dismissed']).optional(),
  enabled: z.boolean().optional(),
  rule: z.string().min(2).max(600).optional(),
  category: z.enum(MEMORY_CATEGORIES).optional(),
}).parse(d)).handler(async ({ data, context }) => {
  const now = new Date().toISOString();
  const patch: Database['public']['Tables']['workbench_memories']['Update'] = { updated_at: now };
  if (data.status !== undefined) {
    patch.status = data.status;
    if (data.status === 'confirmed') { patch.confirmed_at = now; patch.enabled = true; }
  }
  if (data.enabled !== undefined) patch.enabled = data.enabled;
  if (data.rule !== undefined) patch.rule = data.rule.trim();
  if (data.category !== undefined) patch.category = data.category;
  const r = await context.supabase.from('workbench_memories').update(patch).eq('id', data.id).select('*').single();
  if (r.error) throw new Error('没有更新成功，请重试');
  return r.data;
});

// 确认一条偏好并写入对应 SOP 的目标步骤，或新建为一套增量 SOP（均进入试跑中，由老板跑通后再固化）。
export const adoptMemoryToSop = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  id: z.string().uuid(),
  playbookId: z.string().uuid().optional(),
  newSopTitle: z.string().trim().min(1).max(120).optional(),
  rule: z.string().min(2).max(600).optional(),
  category: z.enum(MEMORY_CATEGORIES).optional(),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const memRes = await db.from('workbench_memories').select('*').eq('id', data.id).single();
  if (memRes.error) throw new Error('没找到这条偏好记忆');
  const mem = memRes.data;
  const finalRule = (data.rule ?? mem.rule).trim();
  const now = new Date().toISOString();

  const createNew = isNewSopRef(mem.target_ref) || Boolean(data.newSopTitle?.trim());
  if (createNew && !data.playbookId) {
    const title = (data.newSopTitle?.trim() || newSopNameFromRef(mem.target_ref)).slice(0, 120);
    if (!title) throw new Error('请先填写新 SOP 的名称');
    const steps = normalizeSteps(buildNewSopSteps({ name: title, rule: finalRule, said: mem.said, rationale: mem.rationale }));
    const purpose = (mem.rationale || finalRule).slice(0, 500);
    const created = await db.from('workbench_playbooks').insert({
      owner_id: context.userId,
      title,
      purpose,
      status: 'trial',
      current_version: 1,
    }).select('*').single();
    if (created.error || !created.data) throw new Error('没有新建增量 SOP 成功，请重试');
    const ver = await db.from('workbench_versions').insert({
      owner_id: context.userId,
      playbook_id: created.data.id,
      version: 1,
      steps: json(steps),
      change_note: '从调优意见新建增量 SOP',
    });
    if (ver.error) throw new Error('增量 SOP 创建后初始化步骤失败，请重试');
    const updated = await db.from('workbench_memories').update({
      playbook_id: created.data.id,
      playbook_title: created.data.title,
      step_id: steps[0]!.id,
      step_title: steps[0]!.title,
      target_ref: created.data.id,
      rule: finalRule,
      ...(data.category ? { category: data.category } : {}),
      status: 'adopted',
      enabled: true,
      confirmed_at: now,
      updated_at: now,
    }).eq('id', mem.id).select('*').single();
    if (updated.error) throw new Error('增量 SOP 已建好，但偏好状态记录失败，请刷新查看');
    return { memory: updated.data, playbookTitle: created.data.title, version: 1, stepTitle: steps[0]!.title, changed: true, created: true };
  }

  const targetPlaybookId = data.playbookId ?? mem.playbook_id;
  if (!targetPlaybookId) throw new Error('请先为这条偏好选定要写入哪套业务 SOP，或切到新建增量 SOP');
  const pb = await db.from('workbench_playbooks').select('*').eq('id', targetPlaybookId).single();
  if (pb.error) throw new Error('没找到对应的业务 SOP');
  const ver = await db.from('workbench_versions').select('steps').eq('playbook_id', pb.data.id).eq('version', pb.data.current_version).single();
  if (ver.error) throw new Error('读取 SOP 当前版本失败');
  const currentSteps = z.array(stepSchema).parse(ver.data.steps);
  const merged = mergePreferenceIntoSteps(currentSteps, mem.step_id, mem.step_title, finalRule);
  let nextVersion = pb.data.current_version;
  if (merged.changed) {
    const pub = await db.rpc('publish_workbench_version', {
      p_id: pb.data.id,
      p_revision: pb.data.revision,
      p_steps: json(normalizeSteps(merged.steps)),
      p_note: `从记忆偏好库采纳：${finalRule.slice(0, 60)}`,
    });
    if (pub.error) throw new Error(pub.error.message);
    nextVersion = pub.data;
  }
  const updated = await db.from('workbench_memories').update({
    playbook_id: pb.data.id,
    playbook_title: pb.data.title,
    step_title: merged.stepTitle || mem.step_title,
    target_ref: '',
    rule: finalRule,
    ...(data.category ? { category: data.category } : {}),
    status: 'adopted',
    enabled: true,
    confirmed_at: now,
    updated_at: now,
  }).eq('id', mem.id).select('*').single();
  if (updated.error) throw new Error('SOP 已更新，但偏好状态记录失败，请刷新查看');
  return { memory: updated.data, playbookTitle: pb.data.title, version: nextVersion, stepTitle: merged.stepTitle, changed: merged.changed, created: false };
});

export const deleteMemory = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_memories').delete().eq('id', data.id).select('id,target,rule');
  if (r.error || !r.data.length) throw new Error('删除失败，请重试');
  const now = new Date().toISOString();
  const { recordSyncTombstones } = await import('./workspace-bundle.server');
  await recordSyncTombstones(
    context.supabase,
    context.userId,
    r.data.map((m) => ({ kind: 'memory', id: m.id, key: `${m.target}::${m.rule}`, deletedAt: now })),
  );
  return { ok: true };
});

// 存量单点 SOP 一键转为通用 Skill（默认保留原 SOP 不做破坏性删除，同名 Skill 须显式勾选 overwrite 才覆盖）。
export const convertPlaybookToSkill = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  playbookId: z.string().uuid(),
  skillName: z.string().max(120).optional(),
  removeSop: z.boolean().default(false),
  overwrite: z.boolean().default(false),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const pb = await db.from('workbench_playbooks').select('id,title,purpose,current_version').eq('id', data.playbookId).single();
  if (pb.error || !pb.data) throw new Error('没找到这套 SOP');
  const ver = await db.from('workbench_versions').select('steps').eq('playbook_id', pb.data.id).eq('version', pb.data.current_version).single();
  if (ver.error || !ver.data) throw new Error('读取 SOP 步骤失败');
  const steps = z.array(stepSchema).parse(ver.data.steps);
  const built = buildSkillMarkdownFromSop({ title: data.skillName?.trim() || pb.data.title, purpose: pb.data.purpose, steps });
  const fields = savedSkillFields({ name: built.name, content: built.content });
  const existing = await db.from('workbench_skills').select('id,name').limit(SAVED_SKILL_LIMIT + 10);
  if (existing.error) throw new Error('读取现有 Skill 列表失败，请重试');
  const existingList = existing.data ?? [];
  const hit = existingList.find((s) => s.name.trim().toLowerCase() === fields.name.trim().toLowerCase());
  let skillId: string;
  let skillName = fields.name;
  if (hit) {
    if (!data.overwrite) {
      throw new Error(`已存在同名 Skill「${hit.name}」，请换个名字，或勾选「覆盖已有同名 Skill」后再保存`);
    }
    const upd = await db.from('workbench_skills').update({ description: fields.description, content: fields.content, updated_at: new Date().toISOString() }).eq('id', hit.id).select('id,name').single();
    if (upd.error || !upd.data) throw new Error('更新同名 Skill 失败');
    skillId = upd.data.id;
    skillName = upd.data.name;
  } else {
    if (existingList.length >= SAVED_SKILL_LIMIT) {
      throw new Error(`账号里最多保存 ${SAVED_SKILL_LIMIT} 个 Skill，请先清理后再转换`);
    }
    const ins = await db.from('workbench_skills').insert({ owner_id: context.userId, name: fields.name, description: fields.description, content: fields.content }).select('id,name').single();
    if (ins.error || !ins.data) throw new Error('保存为 Skill 失败');
    skillId = ins.data.id;
    skillName = ins.data.name;
  }
  if (data.removeSop) {
    const del = await db.from('workbench_playbooks').delete().eq('id', pb.data.id).select('id,title');
    if (del.error || !del.data.length) throw new Error('Skill 已保存，但移除原 SOP 失败，请手动删除');
    const { recordSyncTombstones } = await import('./workspace-bundle.server');
    await recordSyncTombstones(db, context.userId, [{ kind: 'playbook', id: pb.data.id, key: pb.data.title, deletedAt: new Date().toISOString() }]);
  }
  return { skillId, skillName, removedSop: data.removeSop };
});

// L1→L2 子任务扇出派发：把 L1 某步产出卡片按机主勾选批量生成挂在 L1 名下的等确认 L2 子任务（幂等去重，绝不自动执行）。
const fanOutItemInputSchema = z.object({
  itemId: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  body: z.string().max(60000),
  startAt: z.string().regex(DATETIME_RE).nullable().optional(),
  dueDate: z.string().regex(DATETIME_RE).nullable().optional(),
});
export const dispatchFanOutChildren = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  sourceTaskId: z.string().uuid(),
  stepId: z.string().min(1).max(80),
  targetMode: z.enum(['sop', 'skill']).default('sop'),
  targetPlaybookId: z.string().uuid().nullable().optional(),
  targetSkills: z.array(skillRefSchema).max(6).default([]),
  inheritProject: z.boolean().default(true),
  inheritPriority: z.boolean().default(true),
  items: z.array(fanOutItemInputSchema).min(1).max(30),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const srcRes = await db.from('workbench_tasks').select('*').eq('id', data.sourceTaskId).single();
  if (srcRes.error || !srcRes.data) throw new Error('没找到母任务');
  const srcRow = srcRes.data;
  const srcState = upgradeState(srcRow.state);
  if (srcState.sample) throw new Error('示例任务不支持派发子任务');
  const srcStep = srcState.steps.find((s) => s.id === data.stepId);
  if (!srcStep) throw new Error('没找到该扇出步骤');
  if (srcStep.kind !== 'work') throw new Error('对外发布、联系客户或花钱步骤不支持自动扇出子任务');
  if (srcStep.status !== 'done') throw new Error('请先确认完成这一步的产出，再派发 L2 子任务');
  const srcOutput = srcState.outputs.find((o) => o.stepId === data.stepId);
  if (!srcOutput || srcOutput.held) throw new Error('这一步的产出还没确认通过，暂时不能派发子任务');

  let targetPlaybook: { id: string; title: string; version: number; steps: z.infer<typeof stepSchema>[] } | null = null;
  if (data.targetMode === 'sop' && data.targetPlaybookId) {
    const pb = await db.from('workbench_playbooks').select('id,title,current_version').eq('id', data.targetPlaybookId).single();
    if (pb.error || !pb.data) throw new Error('没找到目标下游业务 SOP');
    const ver = await db.from('workbench_versions').select('steps').eq('playbook_id', pb.data.id).eq('version', pb.data.current_version).single();
    if (ver.error || !ver.data) throw new Error('读取下游 SOP 步骤失败');
    targetPlaybook = {
      id: pb.data.id,
      title: pb.data.title,
      version: pb.data.current_version,
      steps: normalizeSteps(z.array(stepSchema).parse(ver.data.steps)),
    };
  }

  const stRes = await db.from('workbench_settings').select('kb').maybeSingle();
  if (stRes.error) throw new Error('读取任务层级配置失败');
  const kb = kbShape.parse(stRes.data?.kb ?? {});
  // 校验母任务当前深度，确保派发出的子任务不超过最大嵌套层级（6 层）
  let parentDepth = 1;
  let anc = kb.taskMeta[data.sourceTaskId]?.parentId ?? null;
  const seenAnc = new Set<string>([data.sourceTaskId]);
  while (anc && !seenAnc.has(anc) && parentDepth <= MAX_TASK_DEPTH) {
    seenAnc.add(anc);
    parentDepth += 1;
    anc = kb.taskMeta[anc]?.parentId ?? null;
  }
  if (parentDepth >= MAX_TASK_DEPTH) throw new Error(`任务层级已达上限（最多 ${MAX_TASK_DEPTH} 层），不能继续向下派发子任务`);

  const nextMeta = { ...kb.taskMeta };
  // 只对「仍然存活」的直属子任务做幂等去重，删掉旧 L2 后允许重新派发该张卡
  const existingChildIds = Object.entries(nextMeta).filter(([, m]) => m.parentId === data.sourceTaskId).map(([id]) => id);
  const aliveIds = new Set<string>();
  const existingTitles = new Set<string>();
  if (existingChildIds.length) {
    const chRows = await db.from('workbench_tasks').select('id,title').in('id', existingChildIds);
    if (chRows.error) throw new Error('检查已有子任务失败');
    for (const c of chRows.data ?? []) {
      aliveIds.add(c.id);
      existingTitles.add(c.title.trim().slice(0, 40));
    }
  }
  const existingOrigins = new Set<string>();
  for (const cid of existingChildIds) {
    if (!aliveIds.has(cid)) continue;
    const o = nextMeta[cid]?.fanOutOrigin;
    if (o) existingOrigins.add(fanOutOriginKey(o));
  }

  const stepMats = [...new Set([...srcState.materialIds, ...(srcState.stepMaterials[data.stepId] ?? [])])].slice(0, 100);
  const now = new Date().toISOString();
  const created: { id: string; title: string }[] = [];
  let skipped = 0;

  try {
    for (const item of data.items) {
      const origin = { sourceTaskId: data.sourceTaskId, sourceStepId: data.stepId, sourceItemId: item.itemId };
      const key = fanOutOriginKey(origin);
      const cleanTitle = item.title.trim().slice(0, 120);
      const titleKey = cleanTitle.slice(0, 40);
      if (existingOrigins.has(key) || existingTitles.has(titleKey)) {
        skipped += 1;
        continue;
      }
      const inputText = `【来自母任务「${srcRow.title}」派发】\n主题：${cleanTitle}\n\n${item.body}`.slice(0, 20000);
      let childState: TaskState;
      if (targetPlaybook) {
        const base = initialTask(inputText, {
          steps: targetPlaybook.steps,
          playbookId: targetPlaybook.id,
          playbookVersion: targetPlaybook.version,
          playbookTitle: targetPlaybook.title,
        });
        childState = {
          ...base,
          materialIds: stepMats,
          understanding: {
            ready: true,
            goal: `围绕「${cleanTitle}」完成单件交付`,
            materials: [`来自母任务「${srcRow.title}」已确认卡片`, ...(stepMats.length ? [`继承母任务关联资料 ${stepMats.length} 份`] : [])],
            deliverables: targetPlaybook.steps.map((s) => s.outputName || s.title),
            plan: targetPlaybook.steps.map((s) => s.title),
            question: null,
            questionWhy: '',
            options: [],
            basis: `由母任务扇出，按你的业务 SOP「${targetPlaybook.title}」第 ${targetPlaybook.version} 版准备就绪，等你确认开工`,
          },
        };
      } else if (data.targetMode === 'skill' && data.targetSkills.length > 0) {
        const skillStep = normalizeSteps([{
          id: 't1',
          title: `按 Skill 执行：${cleanTitle.slice(0, 40)}`,
          detail: `严格按挂载的 Skill 规范完成「${cleanTitle}」的单点产出。`,
          kind: 'work',
          requiresConfirmation: true,
          pauseOnQuestion: false,
          needs: ['business', 'knowledge'],
          ask: '',
          output: '内容',
          outputName: cleanTitle.slice(0, 40),
          outputPath: '',
          skill: data.targetSkills[0] ?? null,
          skills: data.targetSkills,
        }]);
        const base = initialTask(inputText, { steps: skillStep });
        childState = {
          ...base,
          sopSource: 'skill',
          sopDirty: false,
          materialIds: stepMats,
          understanding: {
            ready: true,
            goal: `按 Skill「${data.targetSkills.map((s) => s.name).join(' + ')}」完成「${cleanTitle}」`,
            materials: [`来自母任务「${srcRow.title}」已确认卡片`, ...(stepMats.length ? [`继承母任务关联资料 ${stepMats.length} 份`] : [])],
            deliverables: [cleanTitle],
            plan: skillStep.map((s) => s.title),
            question: null,
            questionWhy: '',
            options: [],
            basis: `由母任务扇出，按 Skill 直接执行（不新建 SOP），等你确认开工`,
          },
        };
      } else {
        childState = { ...initialTask(inputText), materialIds: stepMats };
      }

      const ins = await db
        .from('workbench_tasks')
        .insert({
          owner_id: context.userId,
          title: titleKey,
          project: data.inheritProject ? srcRow.project : '',
          priority: data.inheritPriority ? srcRow.priority : 'medium',
          horizon: 'short',
          state: json(childState),
        })
        .select('id,title')
        .single();
      if (ins.error || !ins.data) throw new Error(`派发子任务「${cleanTitle}」失败`);
      created.push({ id: ins.data.id, title: ins.data.title });
      existingOrigins.add(key);
      existingTitles.add(titleKey);
      nextMeta[ins.data.id] = {
        parentId: data.sourceTaskId,
        ...(item.startAt ? { startAt: item.startAt } : {}),
        ...(item.dueDate ? { dueDate: item.dueDate } : {}),
        fanOutOrigin: origin,
        updatedAt: now,
      };
    }
  } finally {
    if (created.length > 0) {
      const up = await db.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, taskMeta: nextMeta }), updated_at: now });
      if (up.error) throw new Error('子任务已创建，但母子挂载与排期保存失败，请刷新重试');
    }
  }

  return { created, skipped };
});

// L1 名下批量确认 L2 子任务开工：只启动信息齐备、无待答问题且首步非高风险的 L2，缺信息或有疑问的明确跳过并说明原因。
export const batchStartChildTasks = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  parentTaskId: z.string().uuid(),
  childIds: z.array(z.string().uuid()).min(1).max(30),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const stRes = await db.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(stRes.data?.kb ?? {});
  const allowedIds = data.childIds.filter((cid) => kb.taskMeta[cid]?.parentId === data.parentTaskId);
  if (!allowedIds.length) return { startedIds: [] as string[], skipped: [] as { id: string; title: string; reason: string }[] };

  const rowsRes = await db.from('workbench_tasks').select('id,title,revision,state').in('id', allowedIds);
  if (rowsRes.error) throw new Error('读取子任务失败');
  const startedIds: string[] = [];
  const skipped: { id: string; title: string; reason: string }[] = [];

  for (const row of rowsRes.data ?? []) {
    const st = upgradeState(row.state);
    if (st.status !== 'confirming') {
      skipped.push({ id: row.id, title: row.title, reason: '已不在等确认状态' });
      continue;
    }
    if (!st.understanding.ready) {
      skipped.push({ id: row.id, title: row.title, reason: 'AI 还没完成理解，请先点进确认' });
      continue;
    }
    if (st.understanding.question && !st.answer) {
      skipped.push({ id: row.id, title: row.title, reason: '有待回答的问题，请单条补充' });
      continue;
    }
    const first = st.steps[0];
    if (first && (first.kind === 'publish' || first.kind === 'contact' || first.kind === 'spend')) {
      skipped.push({ id: row.id, title: row.title, reason: '第一步涉及发布/联系/花钱，需单独确认' });
      continue;
    }
    try {
      const next = applyAction(st, { type: 'start' });
      const applied = await db.rpc('apply_workbench_task', { p_id: row.id, p_revision: row.revision, p_state: json(next), p_action: 'start', p_results: [] });
      if (applied.error) {
        skipped.push({ id: row.id, title: row.title, reason: applied.error.message });
      } else {
        startedIds.push(row.id);
      }
    } catch (e) {
      skipped.push({ id: row.id, title: row.title, reason: e instanceof Error ? e.message : '尚未就绪' });
    }
  }
  return { startedIds, skipped };
});
