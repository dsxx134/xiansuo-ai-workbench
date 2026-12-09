// 全工作台快照包服务端导出、预览与幂等非破坏导入引擎：
// 严格沿用 caller.db（由数据库 RLS / owner_id 隔离），只增不删、绝不覆盖已有数据，且绝不导出密钥/会话。
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import type { Caller } from './caller.server';
import { serverAuthMode } from './hosting';
import { contentFingerprint, type BackupKind, type ExistingBackupRef } from './kb-backup';
import { cleanCategory } from './knowledge';
import { kbShape } from './settings-shape';
import { stepSchema, upgradeState } from './workbench-engine';
import {
  planWorkspaceBundleImport,
  playbookStepsFingerprint,
  resultIdentityFingerprint,
  taskIdentityFingerprint,
  workspaceBundleSchema,
  type BundleMemory,
  type BundlePlaybook,
  type BundleResult,
  type BundleSkill,
  type BundleTask,
  type ExistingWorkspaceState,
  type WorkspaceBundle,
  type WorkspaceImportPreview,
} from './workspace-bundle';

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const asKind = (k: string): BackupKind => (k === 'business' || k === 'client' ? k : 'knowledge');
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

async function loadExistingState(caller: Caller) {
  const { db } = caller;
  const [matRes, pbRes, verRes, skillRes, memRes, taskRes, resRes, stRes] = await Promise.all([
    db
      .from('workbench_materials')
      .select('id,kind,title,category,path,source,content,alias,real_name,updated_at')
      .is('deleted_at' as never, null)
      .limit(5500),
    db
      .from('workbench_playbooks')
      .select('id,title,purpose,status,current_version')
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
      .select('rule,said,rationale,status,target,category,playbook_title,step_title,target_ref,source,evidence,updated_at')
      .order('updated_at', { ascending: false })
      .limit(2000),
    db
      .from('workbench_tasks')
      .select('id,title,state,project,priority,horizon,created_at,updated_at')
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

  const rawMaterials = (matRes.data ?? []) as unknown as {
    id: string;
    kind: string;
    title: string;
    category: string;
    path: string;
    source: string;
    content: string;
    alias: string;
    real_name: string;
    updated_at: string;
  }[];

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
    playbooks.push({
      id: p.id,
      title: p.title,
      purpose: p.purpose ?? '',
      status: p.status === 'fixed' ? 'fixed' : 'trial',
      current_version: p.current_version ?? vs[vs.length - 1]!.version,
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

  const memories: BundleMemory[] = (memRes.data ?? [])
    .filter((m) => m.rule?.trim() && m.status !== 'dismissed')
    .map((m) => ({
      rule: m.rule,
      said: m.said ?? '',
      rationale: m.rationale ?? '',
      status:
        m.status === 'confirmed' || m.status === 'adopted' || m.status === 'dismissed' ? m.status : 'pending',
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

  const existing: ExistingWorkspaceState = {
    folders: kb.folders,
    materials: rawMaterials.map<ExistingBackupRef>((m) => ({
      id: m.id,
      kind: asKind(m.kind),
      title: m.title,
      category: m.category ?? '',
      path: m.path ?? '',
      source: m.source ?? '',
      content: m.content ?? '',
    })),
    playbooks: playbooks.map((p) => {
      const cur = p.versions.find((v) => v.version === p.current_version) ?? p.versions[p.versions.length - 1]!;
      return { id: p.id, title: p.title, stepsFingerprint: playbookStepsFingerprint(cur.steps) };
    }),
    skills: skills.map((s) => ({ id: s.id, name: s.name, contentFingerprint: contentFingerprint(s.content) })),
    memories: memories.map((m) => ({ rule: m.rule, target: m.target, status: m.status })),
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, fingerprint: taskIdentityFingerprint(t.title, t.state) })),
    results: results.map((r) => ({
      title: r.title,
      taskTitle: r.task_title,
      fingerprint: resultIdentityFingerprint(r.title, r.content),
    })),
    conflicts: kb.conflicts,
  };

  return { kb, rawMaterials, playbooks, skills, memories, tasks, results, existing, pbTitleById, taskTitleById };
}

export async function exportWorkspaceBundle(caller: Caller): Promise<WorkspaceBundle> {
  const loaded = await loadExistingState(caller);
  const mode = serverAuthMode();
  return workspaceBundleSchema.parse({
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceEdition: mode === 'local' || mode === 'cloud' || mode === 'wechat' ? mode : 'unknown',
    folders: loaded.kb.folders,
    materials: loaded.rawMaterials
      .filter((m) => m.content?.trim())
      .map((m) => ({
        id: m.id,
        kind: asKind(m.kind),
        title: m.title,
        category: cleanCategory(m.category ?? ''),
        content: m.content,
        source: m.source ?? '',
        path: m.path ?? '',
        alias: m.alias ?? '',
        real_name: m.real_name ?? '',
        updated_at: m.updated_at ?? '',
      })),
    playbooks: loaded.playbooks,
    skills: loaded.skills,
    memories: loaded.memories,
    tasks: loaded.tasks,
    results: loaded.results,
    conflicts: loaded.kb.conflicts,
  });
}

export async function previewWorkspaceBundleImport(
  caller: Caller,
  rawBundle: unknown,
): Promise<WorkspaceImportPreview> {
  const bundle = workspaceBundleSchema.parse(rawBundle);
  const loaded = await loadExistingState(caller);
  return planWorkspaceBundleImport(bundle, loaded.existing).preview;
}

export async function applyWorkspaceBundleImport(
  caller: Caller,
  rawBundle: unknown,
): Promise<{ preview: WorkspaceImportPreview; applied: WorkspaceImportPreview }> {
  const bundle = workspaceBundleSchema.parse(rawBundle);
  const loaded = await loadExistingState(caller);
  const plan = planWorkspaceBundleImport(bundle, loaded.existing);
  const { db, userId } = caller;

  // 1. 资料导入（避免 path 撞车）
  const takenPaths = new Set(loaded.rawMaterials.filter((m) => m.path).map((m) => m.path));
  for (let i = 0; i < plan.materialsToInsert.length; i += 40) {
    const chunk = plan.materialsToInsert.slice(i, i + 40).map((item) => {
      let nextPath = item.path.trim();
      if (nextPath) {
        if (takenPaths.has(nextPath)) nextPath = '';
        else takenPaths.add(nextPath);
      }
      return {
        owner_id: userId,
        kind: item.kind,
        title: item.title,
        category: cleanCategory(item.category),
        content: item.content,
        source: item.source || '全工作台同步导入',
        path: nextPath,
        alias: item.alias,
        real_name: item.real_name,
      };
    });
    const r = await db.from('workbench_materials').insert(chunk);
    if (r.error) throw new Error('导入知识库资料失败，请重试');
  }

  // 2. SOP + 版本导入，记录旧 title -> 新 id 映射供任务关联
  const pbIdByNormTitle = new Map<string, string>();
  for (const [id, title] of loaded.pbTitleById) pbIdByNormTitle.set(norm(title), id);

  for (const pb of plan.playbooksToInsert) {
    const ins = await db
      .from('workbench_playbooks')
      .insert({
        owner_id: userId,
        title: pb.title,
        purpose: pb.purpose,
        status: pb.status,
        current_version: pb.current_version,
      })
      .select('id')
      .single();
    if (ins.error || !ins.data) throw new Error(`导入 SOP《${pb.title}》失败`);
    const newPbId = ins.data.id;
    pbIdByNormTitle.set(norm(pb.title), newPbId);

    const verRows = pb.versions.map((v) => ({
      owner_id: userId,
      playbook_id: newPbId,
      version: v.version,
      steps: asJson(v.steps),
      change_note: v.change_note || '全工作台同步导入',
    }));
    const vr = await db.from('workbench_versions').insert(verRows);
    if (vr.error) throw new Error(`导入 SOP《${pb.title}》版本失败`);
  }

  // 3. Skills 导入
  for (const sk of plan.skillsToInsert) {
    const r = await db.from('workbench_skills').insert({
      owner_id: userId,
      name: sk.name,
      description: sk.description,
      content: sk.content,
    });
    if (r.error) throw new Error(`导入 Skill《${sk.name}》失败`);
  }

  // 4. 写作偏好与调优意见导入
  if (plan.memoriesToInsert.length) {
    for (let i = 0; i < plan.memoriesToInsert.length; i += 50) {
      const chunk = plan.memoriesToInsert.slice(i, i + 50).map((m) => ({
        owner_id: userId,
        rule: m.rule,
        said: m.said,
        rationale: m.rationale,
        status: m.status,
        target: m.target,
        category: m.category,
        playbook_id: m.playbook_title ? (pbIdByNormTitle.get(norm(m.playbook_title)) ?? null) : null,
        playbook_title: m.playbook_title,
        step_title: m.step_title,
        target_ref: m.target_ref,
        source: m.source || 'sync',
        ...(m.evidence !== null && m.evidence !== undefined ? { evidence: asJson(m.evidence) } : {}),
      }));
      const r = await db.from('workbench_memories').insert(chunk);
      if (r.error) throw new Error('导入写作偏好与调优记录失败');
    }
  }

  // 5. 非示例任务导入，记录旧 task id / title -> 新 task id
  const taskIdByOldId = new Map<string, string>();
  const taskIdByNormTitle = new Map<string, string>();
  for (const [id, title] of loaded.taskTitleById) taskIdByNormTitle.set(norm(title), id);

  for (const t of plan.tasksToInsert) {
    const st = upgradeState(t.state);
    const mappedPbId = t.playbook_title ? (pbIdByNormTitle.get(norm(t.playbook_title)) ?? null) : null;
    const cleanState = {
      ...st,
      sample: false,
      ...(mappedPbId ? { playbookId: mappedPbId } : { playbookId: null }),
    };
    const ins = await db
      .from('workbench_tasks')
      .insert({
        owner_id: userId,
        title: t.title,
        state: asJson(cleanState),
        project: t.project,
        priority: t.priority,
        horizon: t.horizon,
      })
      .select('id')
      .single();
    if (ins.error || !ins.data) throw new Error(`导入任务「${t.title}」失败`);
    if (t.id) taskIdByOldId.set(t.id, ins.data.id);
    taskIdByNormTitle.set(norm(t.title), ins.data.id);
  }

  // 6. 历史成果导入
  if (plan.resultsToInsert.length) {
    for (let i = 0; i < plan.resultsToInsert.length; i += 40) {
      const chunk = plan.resultsToInsert.slice(i, i + 40).map((r) => {
        const linkedTaskId =
          (r.task_id ? taskIdByOldId.get(r.task_id) : undefined)
          ?? (r.task_title ? taskIdByNormTitle.get(norm(r.task_title)) : undefined)
          ?? null;
        return {
          owner_id: userId,
          task_id: linkedTaskId,
          title: r.title,
          kind: r.kind,
          summary: r.summary,
          content: r.content,
          sample: false,
        };
      });
      const ins = await db.from('workbench_results').insert(chunk);
      if (ins.error) throw new Error('导入历史成果失败');
    }
  }

  // 7. 合并文件夹与知识冲突裁决到 workbench_settings.kb
  if (plan.foldersToAdd.length || plan.conflictsToAdd.length) {
    const nextFolders = [...new Set([...loaded.kb.folders, ...plan.foldersToAdd])].slice(0, 300);
    const nextConflicts = [...loaded.kb.conflicts, ...plan.conflictsToAdd].slice(0, 200);
    const nextKb = { ...loaded.kb, folders: nextFolders, conflicts: nextConflicts };
    await db
      .from('workbench_settings')
      .upsert({ owner_id: userId, kb: asJson(nextKb) }, { onConflict: 'owner_id' });
  }

  // 8. 本机模式下顺手刷新仓外镜像与 Agent 热快照（best-effort）
  if (serverAuthMode() === 'local') {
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
