// 全工作台快照包服务端导出、水位计算、预览与状态收敛导入引擎：
// 严格沿用 caller.db（由数据库 RLS / owner_id 隔离），绝不导出密钥/会话；
// 支持离线 .xiansuo.zip 的只增不删导入（append_only）与云端双向状态收敛（converge）。
import { gunzipSync } from 'node:zlib';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database, Json } from '@/integrations/supabase/types';
import type { Caller } from './caller.server';
import { serverAuthMode } from './hosting';
import { contentFingerprint, type BackupKind } from './kb-backup';
import { cleanCategory } from './knowledge';
import { kbShape } from './settings-shape';
import { mergeSyncTombstones, type SyncTombstone } from './sync-tombstones';
import { normalizeSteps, stepSchema, upgradeState } from './workbench-engine';
import {
  conflictKey,
  planWorkspaceBundleImport,
  playbookStepsFingerprint,
  resultIdentityFingerprint,
  taskIdentityFingerprint,
  workspaceBundleSchema,
  type BundleMaterial,
  type BundleMemory,
  type BundlePlaybook,
  type BundleResult,
  type BundleSkill,
  type BundleTask,
  type ExistingMaterialRef,
  type ExistingWorkspaceState,
  type PlanImportOptions,
  type WorkspaceBundle,
  type WorkspaceImportPreview,
} from './workspace-bundle';

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const asKind = (k: string): BackupKind => (k === 'business' || k === 'client' ? k : 'knowledge');
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s?: string | null): s is string => Boolean(s && UUID_RE.test(s.trim()));

export async function resolveSyncCaller(request: Request): Promise<Caller | null> {
  const { verifySyncBearer } = await import('@/cloud/oauth-server.server');
  const bearer = await verifySyncBearer(request);
  if (bearer) return bearer;
  const { resolveCaller } = await import('./caller.server');
  return resolveCaller(request);
}

export async function computeWorkspaceWatermark(
  target: Caller | SupabaseClient<Database>,
): Promise<string> {
  const db = 'db' in target ? target.db : target;
  const [tasks, mats, pbs, skills, res, mems, st] = await Promise.all([
    db.from('workbench_tasks').select('updated_at,revision', { count: 'exact' }).order('updated_at', { ascending: false }).limit(1),
    db.from('workbench_materials').select('updated_at,deleted_at', { count: 'exact' }).order('updated_at', { ascending: false }).limit(1),
    db.from('workbench_playbooks').select('revision,current_version,status', { count: 'exact' }).order('created_at', { ascending: false }).limit(100),
    db.from('workbench_skills').select('updated_at', { count: 'exact' }).order('updated_at', { ascending: false }).limit(1),
    db.from('workbench_results').select('created_at', { count: 'exact' }).order('created_at', { ascending: false }).limit(1),
    db.from('workbench_memories').select('updated_at,status', { count: 'exact' }).order('updated_at', { ascending: false }).limit(1),
    db.from('workbench_settings').select('updated_at').maybeSingle(),
  ]);
  for (const r of [tasks, mats, pbs, skills, res, mems, st]) {
    if (r.error) throw new Error(r.error.message);
  }
  const pbSig = (pbs.data ?? [])
    .map((p) => `${p.revision ?? 0}:${p.current_version ?? 1}:${p.status ?? 'trial'}`)
    .join(',');
  return [
    `${tasks.count ?? 0}:${tasks.data?.[0]?.updated_at ?? ''}:${tasks.data?.[0]?.revision ?? 0}`,
    `${mats.count ?? 0}:${mats.data?.[0]?.updated_at ?? ''}:${(mats.data?.[0] as { deleted_at?: string | null } | undefined)?.deleted_at ?? ''}`,
    `${pbs.count ?? 0}:${pbSig}`,
    `${skills.count ?? 0}:${skills.data?.[0]?.updated_at ?? ''}`,
    `${res.count ?? 0}:${res.data?.[0]?.created_at ?? ''}`,
    `${mems.count ?? 0}:${mems.data?.[0]?.updated_at ?? ''}:${mems.data?.[0]?.status ?? ''}`,
    st.data?.updated_at ?? '',
  ].join('|');
}

export async function recordSyncTombstones(
  db: SupabaseClient<Database>,
  userId: string,
  entries: SyncTombstone[],
): Promise<void> {
  if (!entries.length) return;
  try {
    const st = await db.from('workbench_settings').select('kb').maybeSingle();
    const kb = kbShape.parse(st.data?.kb ?? {});
    const nextTombstones = mergeSyncTombstones(kb.syncTombstones, entries);
    await db
      .from('workbench_settings')
      .upsert(
        { owner_id: userId, kb: asJson({ ...kb, syncTombstones: nextTombstones }), updated_at: new Date().toISOString() },
        { onConflict: 'owner_id' },
      );
  } catch {
    // 墓碑记录失败不阻断主删除流程
  }
}

async function loadExistingState(caller: Caller) {
  const { db } = caller;
  const [matRes, pbRes, verRes, skillRes, memRes, taskRes, resRes, stRes] = await Promise.all([
    db
      .from('workbench_materials')
      .select('id,kind,title,category,proposed_category,path,source,content,alias,real_name,updated_at,deleted_at')
      .limit(6000),
    db
      .from('workbench_playbooks')
      .select('id,title,purpose,status,current_version,revision,created_at')
      .order('created_at', { ascending: true })
      .limit(300),
    db
      .from('workbench_versions')
      .select('playbook_id,version,steps,change_note,created_at')
      .order('version', { ascending: true })
      .limit(1500),
    db
      .from('workbench_skills')
      .select('id,name,description,content,updated_at')
      .order('updated_at', { ascending: false })
      .limit(200),
    db
      .from('workbench_memories')
      .select('id,rule,said,rationale,status,confirmed_at,enabled,target,category,playbook_title,step_title,target_ref,source,evidence,updated_at')
      .order('updated_at', { ascending: false })
      .limit(2000),
    db
      .from('workbench_tasks')
      .select('id,title,state,revision,project,priority,horizon,created_at,updated_at')
      .order('updated_at', { ascending: false })
      .limit(2000),
    db
      .from('workbench_results')
      .select('id,task_id,title,kind,summary,content,sample,created_at')
      .eq('sample', false)
      .order('created_at', { ascending: false })
      .limit(3000),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);

  if (matRes.error || pbRes.error || verRes.error || skillRes.error || memRes.error || taskRes.error || resRes.error) {
    throw new Error('读取当前工作台数据失败，请重试');
  }

  const kb = kbShape.parse(stRes.data?.kb ?? {});
  const sysIds = new Set(Object.values(kb.systemDefaultSops ?? {}).filter((x): x is string => !!x));

  const allMaterials = (matRes.data ?? []) as unknown as {
    id: string;
    kind: string;
    title: string;
    category: string;
    proposed_category?: string | null;
    path: string;
    source: string;
    content: string;
    alias: string;
    real_name: string;
    updated_at: string;
    deleted_at?: string | null;
  }[];

  const rawMaterials = allMaterials.filter((m) => !m.deleted_at);
  const trashedRawMaterials = allMaterials.filter((m) => Boolean(m.deleted_at));

  const versionsByPb = new Map<
    string,
    { version: number; steps: z.infer<typeof stepSchema>[]; change_note: string; created_at: string }[]
  >();
  for (const v of verRes.data ?? []) {
    const list = versionsByPb.get(v.playbook_id) ?? [];
    list.push({
      version: v.version,
      steps: z.array(stepSchema).catch([]).parse(v.steps),
      change_note: v.change_note ?? '',
      created_at: v.created_at ?? '',
    });
    versionsByPb.set(v.playbook_id, list);
  }

  const pbTitleById = new Map<string, string>();
  const playbooks: BundlePlaybook[] = [];
  for (const p of pbRes.data ?? []) {
    pbTitleById.set(p.id, p.title);
    if (sysIds.has(p.id)) continue;
    const vs = versionsByPb.get(p.id);
    if (!vs?.length) continue;
    const latestCreatedAt = vs.reduce((acc, v) => (v.created_at > acc ? v.created_at : acc), p.created_at ?? '');
    playbooks.push({
      id: p.id,
      title: p.title,
      purpose: p.purpose ?? '',
      status: p.status === 'fixed' ? 'fixed' : 'trial',
      current_version: p.current_version ?? vs[vs.length - 1]!.version,
      revision: typeof p.revision === 'number' ? p.revision : 0,
      updated_at: latestCreatedAt,
      versions: vs,
    });
  }

  const skills: BundleSkill[] = (skillRes.data ?? [])
    .filter((s) => s.content?.trim())
    .map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description ?? '',
      content: s.content,
      updated_at: s.updated_at ?? '',
    }));

  // 导出包含 dismissed（不要了）在内的全部记忆，防止跨端复活
  const memories: BundleMemory[] = (memRes.data ?? [])
    .filter((m) => m.rule?.trim())
    .map((m) => ({
      id: (m as { id?: string }).id ?? '',
      rule: m.rule,
      said: m.said ?? '',
      rationale: m.rationale ?? '',
      status:
        m.status === 'confirmed' || m.status === 'adopted' || m.status === 'dismissed' ? m.status : 'pending',
      confirmed_at: (m as { confirmed_at?: string | null }).confirmed_at ?? null,
      enabled: typeof (m as { enabled?: boolean }).enabled === 'boolean' ? (m as { enabled: boolean }).enabled : m.status !== 'dismissed',
      target:
        m.target === 'sop' || m.target === 'knowledge' || m.target === 'skill' ? m.target : 'preference',
      category: m.category ?? '其他',
      playbook_title: m.playbook_title ?? '',
      step_title: m.step_title ?? '',
      target_ref: m.target_ref ?? '',
      source: m.source ?? 'sync',
      evidence: m.evidence ?? null,
      updated_at: m.updated_at ?? '',
    }));

  const taskTitleById = new Map<string, string>();
  const tasks: BundleTask[] = [];
  for (const t of taskRes.data ?? []) {
    const st = upgradeState(t.state);
    if (st.sample) continue;
    taskTitleById.set(t.id, t.title);
    tasks.push({
      id: t.id,
      title: t.title,
      state: st,
      revision: typeof t.revision === 'number' ? t.revision : 0,
      project: t.project ?? '',
      priority: t.priority === 'high' || t.priority === 'low' ? t.priority : 'medium',
      horizon: t.horizon === 'medium' || t.horizon === 'long' ? t.horizon : 'short',
      playbook_title: st.playbookId ? (pbTitleById.get(st.playbookId) ?? st.playbookTitle ?? '') : (st.playbookTitle ?? ''),
      created_at: t.created_at ?? '',
      updated_at: t.updated_at ?? '',
    });
  }

  const results: BundleResult[] = (resRes.data ?? []).map((r) => ({
    id: r.id,
    task_id: r.task_id ?? '',
    task_title: r.task_id ? (taskTitleById.get(r.task_id) ?? '') : '',
    title: r.title,
    kind: r.kind ?? '文档',
    summary: r.summary ?? '',
    content: r.content ?? '',
    created_at: r.created_at ?? '',
  }));

  const toMaterialRef = (m: (typeof allMaterials)[number]): ExistingMaterialRef => ({
    id: m.id,
    kind: asKind(m.kind),
    title: m.title,
    category: m.category ?? '',
    proposed_category: m.proposed_category ?? null,
    path: m.path ?? '',
    source: m.source ?? '',
    content: m.content ?? '',
    alias: m.alias ?? '',
    real_name: m.real_name ?? '',
    updated_at: m.updated_at ?? '',
    deleted_at: m.deleted_at ?? null,
  });

  const existing: ExistingWorkspaceState = {
    folders: kb.folders,
    materials: rawMaterials.map(toMaterialRef),
    trashedMaterials: trashedRawMaterials.map(toMaterialRef),
    playbooks: playbooks.map((p) => {
      const cur = p.versions.find((v) => v.version === p.current_version) ?? p.versions[p.versions.length - 1]!;
      return {
        id: p.id,
        title: p.title,
        purpose: p.purpose,
        status: p.status,
        current_version: p.current_version,
        revision: p.revision,
        updated_at: p.updated_at,
        stepsFingerprint: playbookStepsFingerprint(cur.steps),
        versions: p.versions.map((v) => ({
          version: v.version,
          stepsFingerprint: playbookStepsFingerprint(v.steps),
          created_at: v.created_at,
        })),
      };
    }),
    skills: skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      content: s.content,
      contentFingerprint: contentFingerprint(s.content),
      updated_at: s.updated_at,
    })),
    memories: memories.map((m) => ({
      id: m.id,
      rule: m.rule,
      target: m.target,
      status: m.status,
      said: m.said,
      rationale: m.rationale,
      category: m.category,
      playbook_title: m.playbook_title,
      step_title: m.step_title,
      target_ref: m.target_ref,
      confirmed_at: m.confirmed_at,
      enabled: m.enabled,
      updated_at: m.updated_at,
    })),
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      fingerprint: taskIdentityFingerprint(t.title, t.state),
      revision: t.revision,
      updated_at: t.updated_at,
      project: t.project,
      priority: t.priority,
      horizon: t.horizon,
    })),
    results: results.map((r) => ({
      title: r.title,
      taskTitle: r.task_title,
      fingerprint: resultIdentityFingerprint(r.title, r.content),
    })),
    conflicts: kb.conflicts,
    conflictMutedPairs: kb.conflictMutedPairs,
    dupOk: kb.dupOk,
    taskMeta: kb.taskMeta,
    tombstones: kb.syncTombstones,
  };

  return {
    kb,
    allMaterials,
    rawMaterials,
    trashedRawMaterials,
    playbooks,
    skills,
    memories,
    tasks,
    results,
    existing,
    pbTitleById,
    taskTitleById,
  };
}

export async function exportWorkspaceBundle(caller: Caller): Promise<WorkspaceBundle> {
  const loaded = await loadExistingState(caller);
  const mode = serverAuthMode();
  const toBundleMat = (m: (typeof loaded.allMaterials)[number]): BundleMaterial => ({
    id: m.id,
    kind: asKind(m.kind),
    title: m.title,
    category: cleanCategory(m.category ?? ''),
    proposed_category: m.proposed_category?.trim() ? cleanCategory(m.proposed_category) : null,
    content: m.content,
    source: m.source ?? '',
    path: m.path ?? '',
    alias: m.alias ?? '',
    real_name: m.real_name ?? '',
    updated_at: m.updated_at ?? '',
    deleted_at: m.deleted_at ?? null,
  });

  return workspaceBundleSchema.parse({
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceEdition: mode === 'local' || mode === 'cloud' || mode === 'wechat' ? mode : 'unknown',
    deviceLabel: mode === 'local' ? '本地设备' : '云端',
    folders: loaded.kb.folders,
    materials: loaded.rawMaterials.filter((m) => m.content?.trim()).map(toBundleMat),
    trashedMaterials: loaded.trashedRawMaterials.filter((m) => m.content?.trim()).map(toBundleMat),
    playbooks: loaded.playbooks,
    skills: loaded.skills,
    memories: loaded.memories,
    tasks: loaded.tasks,
    results: loaded.results,
    conflicts: loaded.kb.conflicts,
    conflictMutedPairs: loaded.kb.conflictMutedPairs,
    dupOk: loaded.kb.dupOk,
    taskMeta: loaded.kb.taskMeta,
    tombstones: loaded.kb.syncTombstones,
  });
}

export async function previewWorkspaceBundleImport(
  caller: Caller,
  rawBundle: unknown,
  opts: PlanImportOptions = {},
): Promise<WorkspaceImportPreview> {
  const bundle = workspaceBundleSchema.parse(rawBundle);
  const loaded = await loadExistingState(caller);
  return planWorkspaceBundleImport(bundle, loaded.existing, opts).preview;
}

export async function applyWorkspaceBundleImport(
  caller: Caller,
  rawBundle: unknown,
  opts: PlanImportOptions = {},
): Promise<{ preview: WorkspaceImportPreview; applied: WorkspaceImportPreview }> {
  const bundle = workspaceBundleSchema.parse(rawBundle);
  const loaded = await loadExistingState(caller);
  const plan = planWorkspaceBundleImport(bundle, loaded.existing, opts);
  const { db, userId } = caller;

  // 1a. 活跃资料新增（保留跨端统一 UUID，避免 path 撞车）
  const takenPaths = new Set(loaded.rawMaterials.filter((m) => m.path).map((m) => m.path));
  const existingMatIds = new Set(loaded.allMaterials.map((m) => m.id));
  for (let i = 0; i < plan.materialsToInsert.length; i += 40) {
    const chunk = plan.materialsToInsert.slice(i, i + 40).map((item) => {
      let nextPath = item.path.trim();
      if (nextPath) {
        if (takenPaths.has(nextPath)) nextPath = '';
        else takenPaths.add(nextPath);
      }
      const keepId = isUuid(item.id) && !existingMatIds.has(item.id) ? item.id : undefined;
      if (keepId) existingMatIds.add(keepId);
      return {
        ...(keepId ? { id: keepId } : {}),
        owner_id: userId,
        kind: item.kind,
        title: item.title,
        category: cleanCategory(item.category),
        ...(item.proposed_category ? { proposed_category: cleanCategory(item.proposed_category) } : {}),
        content: item.content,
        source: item.source || '全工作台同步导入',
        path: nextPath,
        alias: item.alias,
        real_name: item.real_name,
        ...(item.updated_at ? { updated_at: item.updated_at } : {}),
      };
    });
    const r = await db.from('workbench_materials').insert(chunk);
    if (r.error) throw new Error('导入知识库资料失败，请重试');
  }

  // 1b. 资料原地更新 / 恢复 / 移入回收站
  const matById = new Map(loaded.allMaterials.map((m) => [m.id, m]));
  for (const upd of plan.materialsToUpdate) {
    const cur = matById.get(upd.id);
    const patch: Record<string, unknown> = { updated_at: upd.updated_at };
    if (upd.title !== undefined) patch['title'] = upd.title;
    if (upd.category !== undefined) patch['category'] = cleanCategory(upd.category);
    if (upd.proposed_category !== undefined) patch['proposed_category'] = upd.proposed_category;
    if (upd.content !== undefined) patch['content'] = upd.content;
    if (upd.alias !== undefined) patch['alias'] = upd.alias;
    if (upd.real_name !== undefined) patch['real_name'] = upd.real_name;
    if (upd.source !== undefined) patch['source'] = upd.source;
    if (upd.deleted_at !== undefined) patch['deleted_at'] = upd.deleted_at;
    // 从回收站恢复时如原 path 已被别的活跃资料占用，清空 path 避免撞唯一索引
    if (upd.isRestore && cur?.path && takenPaths.has(cur.path)) {
      patch['path'] = '';
    } else if (upd.isRestore && cur?.path) {
      takenPaths.add(cur.path);
    }
    const r = await db.from('workbench_materials').update(patch as never).eq('id', upd.id);
    if (r.error) throw new Error('同步更新知识库资料失败，请重试');
  }

  // 2a. Skills 新增 / 原地更新 / 墓碑删除（先落 Skill，便于后续 SOP 步骤里的 Skill UUID 重映射）
  const existingSkillIds = new Set(loaded.skills.map((s) => s.id));
  const skillIdByNormName = new Map<string, string>(loaded.skills.map((s) => [norm(s.name), s.id]));
  const skillIdByOldId = new Map<string, string>();
  for (const sk of bundle.skills) {
    const targetId = skillIdByNormName.get(norm(sk.name));
    if (sk.id && targetId) skillIdByOldId.set(sk.id, targetId);
  }
  for (const sk of plan.skillsToInsert) {
    const keepId = isUuid(sk.id) && !existingSkillIds.has(sk.id) ? sk.id : undefined;
    const r = await db
      .from('workbench_skills')
      .insert({
        ...(keepId ? { id: keepId } : {}),
        owner_id: userId,
        name: sk.name,
        description: sk.description,
        content: sk.content,
        ...(sk.updated_at ? { updated_at: sk.updated_at } : {}),
      })
      .select('id')
      .single();
    if (r.error || !r.data) throw new Error(`导入 Skill《${sk.name}》失败`);
    existingSkillIds.add(r.data.id);
    skillIdByNormName.set(norm(sk.name), r.data.id);
    if (sk.id) skillIdByOldId.set(sk.id, r.data.id);
  }

  for (const upd of plan.skillsToUpdate) {
    const r = await db
      .from('workbench_skills')
      .update({
        name: upd.name,
        description: upd.description,
        content: upd.content,
        updated_at: upd.updated_at,
      })
      .eq('id', upd.id);
    if (r.error) throw new Error(`同步更新 Skill《${upd.name}》失败`);
    skillIdByNormName.set(norm(upd.name), upd.id);
  }

  if (plan.skillIdsToDelete.length) {
    const dr = await db.from('workbench_skills').delete().in('id', plan.skillIdsToDelete);
    if (dr.error) throw new Error('同步清理已删除 Skill 失败');
  }

  // 3a. SOP + 版本新增（两阶段：先建 playbook 行汇总 pbIdByOldId，再落版本以便步骤里的 fanOut.targetPlaybookId 与 Skill ID 完整重映射）
  const pbIdByNormTitle = new Map<string, string>();
  const existingPbIds = new Set<string>();
  for (const [id, title] of loaded.pbTitleById) {
    pbIdByNormTitle.set(norm(title), id);
    existingPbIds.add(id);
  }
  const pbIdByOldId = new Map<string, string>();
  for (const pb of bundle.playbooks) {
    const hit = pbIdByNormTitle.get(norm(pb.title));
    if (pb.id && hit) pbIdByOldId.set(pb.id, hit);
  }

  const insertedPlaybooks: { pb: (typeof plan.playbooksToInsert)[number]; newPbId: string }[] = [];
  for (const pb of plan.playbooksToInsert) {
    const keepId = isUuid(pb.id) && !existingPbIds.has(pb.id) ? pb.id : undefined;
    const ins = await db
      .from('workbench_playbooks')
      .insert({
        ...(keepId ? { id: keepId } : {}),
        owner_id: userId,
        title: pb.title,
        purpose: pb.purpose,
        status: pb.status,
        current_version: pb.current_version,
        revision: pb.revision,
      })
      .select('id')
      .single();
    if (ins.error || !ins.data) throw new Error(`导入 SOP《${pb.title}》失败`);
    const newPbId = ins.data.id;
    existingPbIds.add(newPbId);
    pbIdByNormTitle.set(norm(pb.title), newPbId);
    if (pb.id) pbIdByOldId.set(pb.id, newPbId);
    insertedPlaybooks.push({ pb, newPbId });
  }

  const remapSkillRef = (ref: { id: string; name: string } | { dir: string; name: string }) => {
    if ('dir' in ref) return ref;
    const mapped = skillIdByOldId.get(ref.id) ?? skillIdByNormName.get(norm(ref.name));
    return mapped ? { ...ref, id: mapped } : ref;
  };
  const remapVersionSteps = (rawSteps: (typeof plan.playbooksToInsert)[number]['versions'][number]['steps']) => {
    const normList = rawSteps.length ? normalizeSteps(rawSteps) : rawSteps;
    return normList.map((st) => {
      const nextSkill = st.skill ? remapSkillRef(st.skill) : null;
      const nextSkills = st.skills?.length ? st.skills.map(remapSkillRef) : undefined;
      const nextFanOut = st.fanOut
        ? {
            ...st.fanOut,
            targetPlaybookId: st.fanOut.targetPlaybookId
              ? (pbIdByOldId.get(st.fanOut.targetPlaybookId)
                ?? (st.fanOut.targetPlaybookTitle ? pbIdByNormTitle.get(norm(st.fanOut.targetPlaybookTitle)) : undefined)
                ?? st.fanOut.targetPlaybookId)
              : null,
            targetSkills: st.fanOut.targetSkills.map(remapSkillRef),
          }
        : undefined;
      return {
        ...st,
        skill: nextSkill,
        ...(nextSkills ? { skills: nextSkills } : {}),
        ...(nextFanOut ? { fanOut: nextFanOut } : {}),
      };
    });
  };

  for (const { pb, newPbId } of insertedPlaybooks) {
    const verRows = pb.versions.map((v) => ({
      owner_id: userId,
      playbook_id: newPbId,
      version: v.version,
      steps: asJson(remapVersionSteps(v.steps)),
      change_note: v.change_note || '全工作台同步导入',
      ...(v.created_at ? { created_at: v.created_at } : {}),
    }));
    const vr = await db.from('workbench_versions').insert(verRows);
    if (vr.error) throw new Error(`导入 SOP《${pb.title}》版本失败`);
  }

  // 3b. SOP 版本链原地升级与状态收敛（带乐观 revision 校验，步骤经 normalizeSteps 守住高风险确认红线）
  for (const upd of plan.playbooksToUpdate) {
    if (upd.versionsToInsert.length) {
      const verRows = upd.versionsToInsert.map((v) => ({
        owner_id: userId,
        playbook_id: upd.id,
        version: v.version,
        steps: asJson(remapVersionSteps(v.steps)),
        change_note: v.change_note || '跨端同步版本',
        ...(v.created_at ? { created_at: v.created_at } : {}),
      }));
      const vr = await db.from('workbench_versions').insert(verRows);
      if (vr.error) throw new Error('同步 SOP 缺失版本失败');
    }
    const pr = await db
      .from('workbench_playbooks')
      .update({
        purpose: upd.purpose,
        status: upd.status,
        current_version: upd.current_version,
        revision: upd.revision,
      })
      .eq('id', upd.id)
      .eq('revision', upd.expectedRevision);
    if (pr.error) throw new Error('同步更新 SOP 状态失败');
  }

  // 3c. SOP 墓碑删除
  if (plan.playbookIdsToDelete.length) {
    const dr = await db.from('workbench_playbooks').delete().in('id', plan.playbookIdsToDelete);
    if (dr.error) throw new Error('同步清理已删除 SOP 失败');
  }

  // 4a. 记忆偏好新增
  const existingMemIds = new Set(loaded.memories.map((m) => m.id).filter(Boolean));
  if (plan.memoriesToInsert.length) {
    for (let i = 0; i < plan.memoriesToInsert.length; i += 50) {
      const chunk = plan.memoriesToInsert.slice(i, i + 50).map((m) => {
        const keepId = isUuid(m.id) && !existingMemIds.has(m.id) ? m.id : undefined;
        if (keepId) existingMemIds.add(keepId);
        return {
          ...(keepId ? { id: keepId } : {}),
          owner_id: userId,
          rule: m.rule,
          said: m.said,
          rationale: m.rationale,
          status: m.status,
          ...(m.confirmed_at ? { confirmed_at: m.confirmed_at } : {}),
          enabled: m.status === 'dismissed' ? false : m.enabled,
          target: m.target,
          category: m.category,
          playbook_id: m.playbook_title ? (pbIdByNormTitle.get(norm(m.playbook_title)) ?? null) : null,
          playbook_title: m.playbook_title,
          step_title: m.step_title,
          target_ref: m.target_ref,
          source: m.source || 'sync',
          ...(m.evidence !== null && m.evidence !== undefined ? { evidence: asJson(m.evidence) } : {}),
          ...(m.updated_at ? { updated_at: m.updated_at } : {}),
        };
      });
      const r = await db.from('workbench_memories').insert(chunk);
      if (r.error) throw new Error('导入写作偏好与调优记录失败');
    }
  }

  // 4b. 记忆偏好单调状态收敛原地更新
  for (const upd of plan.memoriesToUpdate) {
    const r = await db
      .from('workbench_memories')
      .update({
        rule: upd.rule,
        said: upd.said,
        rationale: upd.rationale,
        status: upd.status,
        confirmed_at: upd.confirmed_at,
        enabled: upd.enabled,
        category: upd.category,
        playbook_id: upd.playbook_title ? (pbIdByNormTitle.get(norm(upd.playbook_title)) ?? null) : null,
        playbook_title: upd.playbook_title,
        step_title: upd.step_title,
        target_ref: upd.target_ref,
        updated_at: upd.updated_at,
      })
      .eq('id', upd.id);
    if (r.error) throw new Error('同步更新写作偏好状态失败');
  }

  // 4c. 记忆墓碑删除
  if (plan.memoryIdsToDelete.length) {
    const dr = await db.from('workbench_memories').delete().in('id', plan.memoryIdsToDelete);
    if (dr.error) throw new Error('同步清理已删除记忆失败');
  }

  // 5a. 非示例任务新增
  const taskIdByOldId = new Map<string, string>(Object.entries(plan.taskIdRemap));
  const taskIdByNormTitle = new Map<string, string>();
  const existingTaskIds = new Set<string>();
  for (const [id, title] of loaded.taskTitleById) {
    taskIdByNormTitle.set(norm(title), id);
    existingTaskIds.add(id);
  }

  for (const t of plan.tasksToInsert) {
    const st = upgradeState(t.state);
    const mappedPbId = t.playbook_title ? (pbIdByNormTitle.get(norm(t.playbook_title)) ?? null) : null;
    const cleanState = {
      ...st,
      sample: false,
      ...(mappedPbId ? { playbookId: mappedPbId } : { playbookId: null }),
    };
    const keepId = isUuid(t.id) && !existingTaskIds.has(t.id) ? t.id : undefined;
    const ins = await db
      .from('workbench_tasks')
      .insert({
        ...(keepId ? { id: keepId } : {}),
        owner_id: userId,
        title: t.title,
        state: asJson(cleanState),
        revision: t.revision,
        project: t.project,
        priority: t.priority,
        horizon: t.horizon,
        ...(t.created_at ? { created_at: t.created_at } : {}),
        ...(t.updated_at ? { updated_at: t.updated_at } : {}),
      })
      .select('id')
      .single();
    if (ins.error || !ins.data) throw new Error(`导入任务「${t.title}」失败`);
    existingTaskIds.add(ins.data.id);
    if (t.id) taskIdByOldId.set(t.id, ins.data.id);
    taskIdByNormTitle.set(norm(t.title), ins.data.id);
  }

  // 5b. 任务进度原地更新
  for (const upd of plan.tasksToUpdate) {
    const st = upgradeState(upd.state);
    const mappedPbId = upd.playbook_title ? (pbIdByNormTitle.get(norm(upd.playbook_title)) ?? null) : null;
    const cleanState = {
      ...st,
      sample: false,
      ...(mappedPbId ? { playbookId: mappedPbId } : { playbookId: st.playbookId ?? null }),
    };
    const r = await db
      .from('workbench_tasks')
      .update({
        title: upd.title,
        state: asJson(cleanState),
        revision: upd.revision,
        project: upd.project,
        priority: upd.priority,
        horizon: upd.horizon,
        updated_at: upd.updated_at,
      })
      .eq('id', upd.id)
      .eq('revision', upd.expectedRevision);
    if (r.error) throw new Error(`同步更新任务「${upd.title}」失败`);
  }

  // 5c. 任务墓碑删除（统一走原子 owner-scoped SQL 函数 delete_workbench_tasks）
  if (plan.taskIdsToDelete.length) {
    const dr = await db.rpc('delete_workbench_tasks', { p_ids: plan.taskIdsToDelete, p_with_files: false });
    if (dr.error) throw new Error('同步清理已删除任务失败');
  }

  // 6. 历史成果新增
  const existingResultIds = new Set(loaded.results.map((r) => r.id));
  if (plan.resultsToInsert.length) {
    for (let i = 0; i < plan.resultsToInsert.length; i += 40) {
      const chunk = plan.resultsToInsert.slice(i, i + 40).map((r) => {
        const linkedTaskId =
          (r.task_id ? taskIdByOldId.get(r.task_id) : undefined)
          ?? (r.task_title ? taskIdByNormTitle.get(norm(r.task_title)) : undefined)
          ?? null;
        const keepId = isUuid(r.id) && !existingResultIds.has(r.id) ? r.id : undefined;
        if (keepId) existingResultIds.add(keepId);
        return {
          ...(keepId ? { id: keepId } : {}),
          owner_id: userId,
          task_id: linkedTaskId,
          title: r.title,
          kind: r.kind,
          summary: r.summary,
          content: r.content,
          sample: false,
          ...(r.created_at ? { created_at: r.created_at } : {}),
        };
      });
      const ins = await db.from('workbench_results').insert(chunk);
      if (ins.error) throw new Error('导入历史成果失败');
    }
  }

  // 7. 仅在设置字段确实变化时合并写回 workbench_settings.kb（避免无变更时刷新水位引发循环同步）
  const remappedTaskMeta: Record<string, (typeof plan.taskMetaToMerge)[string]> = {};
  for (const [rawId, meta] of Object.entries(plan.taskMetaToMerge)) {
    const tid = taskIdByOldId.get(rawId) ?? rawId;
    const mappedParent = meta.parentId ? (taskIdByOldId.get(meta.parentId) ?? meta.parentId) : meta.parentId;
    const mappedOrigin = meta.fanOutOrigin
      ? {
          ...meta.fanOutOrigin,
          sourceTaskId: taskIdByOldId.get(meta.fanOutOrigin.sourceTaskId) ?? meta.fanOutOrigin.sourceTaskId,
        }
      : meta.fanOutOrigin;
    remappedTaskMeta[tid] = {
      ...meta,
      ...(mappedParent !== undefined ? { parentId: mappedParent } : {}),
      ...(mappedOrigin !== undefined ? { fanOutOrigin: mappedOrigin } : {}),
    };
  }
  const tombstonesChanged =
    JSON.stringify(plan.tombstonesMerged) !== JSON.stringify(loaded.kb.syncTombstones);

  const settingsDirty =
    plan.foldersToAdd.length > 0
    || plan.conflictsToAdd.length > 0
    || plan.conflictsToUpdate.length > 0
    || plan.conflictMutedPairsToAdd.length > 0
    || plan.dupOkToAdd.length > 0
    || Object.keys(remappedTaskMeta).length > 0
    || tombstonesChanged;

  if (settingsDirty) {
    const nextFolders = [...new Set([...loaded.kb.folders, ...plan.foldersToAdd])].slice(0, 300);
    const updateByKey = new Map(plan.conflictsToUpdate.map((c) => [conflictKey(c), c]));
    const updatedConflicts = loaded.kb.conflicts.map((c) => updateByKey.get(conflictKey(c)) ?? c);
    const nextConflicts = [...updatedConflicts, ...plan.conflictsToAdd].slice(0, 200);
    const nextMuted = [...new Set([...loaded.kb.conflictMutedPairs, ...plan.conflictMutedPairsToAdd])].slice(0, 200);
    const nextDupOk = [...new Set([...loaded.kb.dupOk, ...plan.dupOkToAdd])].slice(0, 500);
    const nextTaskMeta = { ...loaded.kb.taskMeta, ...remappedTaskMeta };
    const nextKb = {
      ...loaded.kb,
      folders: nextFolders,
      conflicts: nextConflicts,
      conflictMutedPairs: nextMuted,
      dupOk: nextDupOk,
      taskMeta: nextTaskMeta,
      syncTombstones: plan.tombstonesMerged,
    };
    await db
      .from('workbench_settings')
      .upsert({ owner_id: userId, kb: asJson(nextKb), updated_at: new Date().toISOString() }, { onConflict: 'owner_id' });
  }

  // 8. 本机模式下若有实质变更则顺手刷新仓外镜像与 Agent 热快照（best-effort）
  const hasAnyMutation =
    plan.preview.totalAdded > 0
    || plan.preview.totalUpdated > 0
    || plan.preview.totalDeleted > 0
    || settingsDirty;

  if (serverAuthMode() === 'local' && hasAnyMutation) {
    const [{ mirrorIfLocal }, { refreshLocalAgentSnapshotSafe }] = await Promise.all([
      import('./kb-mirror.server'),
      import('./agent-snapshot.server'),
    ]);
    await Promise.all([mirrorIfLocal(db, userId), refreshLocalAgentSnapshotSafe(db)]).catch(() => undefined);
  }

  return { preview: plan.preview, applied: plan.preview };
}

const MAX_SYNC_COMPRESSED_BYTES = 15 * 1024 * 1024;
const MAX_SYNC_DECOMPRESSED_BYTES = 30 * 1024 * 1024;

// 解析同步接口请求体：兼容普通 JSON 与 Content-Encoding: gzip 压缩体（防御压缩炸弹）。
export async function decodeSyncRequestJson(request: Request): Promise<unknown> {
  const enc = (request.headers.get('content-encoding') ?? '').toLowerCase();
  const isGzip = enc.split(',').some((part) => part.trim() === 'gzip');
  if (!isGzip) return request.json();
  const buf = Buffer.from(await request.arrayBuffer());
  if (!buf.byteLength || buf.byteLength > MAX_SYNC_COMPRESSED_BYTES) {
    throw new Error('同步压缩请求体为空或超过大小限制');
  }
  const text = gunzipSync(buf, { maxOutputLength: MAX_SYNC_DECOMPRESSED_BYTES }).toString('utf8');
  return JSON.parse(text) as unknown;
}
