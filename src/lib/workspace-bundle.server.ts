// 全工作台快照包服务端导出、水位计算、预览与状态收敛导入引擎：
// 严格沿用 caller.db（由数据库 RLS / owner_id 隔离），绝不导出密钥/会话；
// 实体规划与落库委派给 src/lib/sync/registry.ts，所有乐观锁更新均通过 .select('id') 校验并抛出 SyncConflictError。
import { gunzipSync } from 'node:zlib';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database } from '@/integrations/supabase/types';
import type { Caller } from './caller.server';
import { serverAuthMode } from './hosting';
import { contentFingerprint } from './kb-backup';
import { mutateKb } from './kb-settings.server';
import { checkRateLimit, rateLimitResponse, readBoundedBytes, readBoundedJson } from './rate-limit.server';
import { kbShape, syncedKbSignature } from './settings-shape';
import { applyAllSyncEntities, exportAllSyncEntities } from './sync/registry';
import {
  SyncConflictError,
  asKind,
  playbookStepsFingerprint,
  resultIdentityFingerprint,
  sanitizeMemorySource,
  taskIdentityFingerprint,
  workspaceBundleSchema,
  type BundleMemory,
  type BundlePlaybook,
  type BundleResult,
  type BundleSkill,
  type BundleTask,
  type ExistingMaterialRef,
  type ExistingWorkspaceState,
  type LoadedMaterialRow,
  type LoadedWorkspaceSnapshot,
  type PlanImportOptions,
  type SyncApplyContext,
  type WorkspaceBundle,
  type WorkspaceImportPreview,
} from './sync/types';
import { mergeSyncTombstones, type SyncTombstone } from './sync-tombstones';
import { stepSchema, upgradeState } from './workbench-engine';
import { exportPrimaryEngineForBundle, planWorkspaceBundleImport } from './workspace-bundle';

export { SyncConflictError };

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
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  for (const r of [tasks, mats, pbs, skills, res, mems, st]) {
    if (r.error) throw new Error(r.error.message);
  }
  const pbSig = (pbs.data ?? [])
    .map((p) => `${p.revision ?? 0}:${p.current_version ?? 1}:${p.status ?? 'trial'}`)
    .join(',');
  const kbSig = syncedKbSignature(kbShape.parse(st.data?.kb ?? {}));
  return [
    `${tasks.count ?? 0}:${tasks.data?.[0]?.updated_at ?? ''}:${tasks.data?.[0]?.revision ?? 0}`,
    `${mats.count ?? 0}:${mats.data?.[0]?.updated_at ?? ''}:${(mats.data?.[0] as { deleted_at?: string | null } | undefined)?.deleted_at ?? ''}`,
    `${pbs.count ?? 0}:${pbSig}`,
    `${skills.count ?? 0}:${skills.data?.[0]?.updated_at ?? ''}`,
    `${res.count ?? 0}:${res.data?.[0]?.created_at ?? ''}`,
    `${mems.count ?? 0}:${mems.data?.[0]?.updated_at ?? ''}:${mems.data?.[0]?.status ?? ''}`,
    kbSig,
  ].join('|');
}

export async function recordSyncTombstones(
  db: SupabaseClient<Database>,
  userId: string,
  entries: SyncTombstone[],
): Promise<void> {
  if (!entries.length) return;
  try {
    await mutateKb(db, userId, (kb) => ({
      patch: { syncTombstones: mergeSyncTombstones(kb.syncTombstones, entries) },
      result: undefined,
      touchUpdatedAt: true,
    }));
  } catch {
    // 墓碑记录失败不阻断主删除流程
  }
}

async function loadExistingState(caller: Caller): Promise<LoadedWorkspaceSnapshot> {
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
      .select('id,rule,said,rationale,status,confirmed_at,enabled,target,category,playbook_title,step_id,step_title,target_ref,source,evidence,updated_at')
      .order('updated_at', { ascending: false })
      .limit(2000),
    db
      .from('workbench_tasks')
      .select('id,title,state,revision,project,priority,horizon,created_at,updated_at')
      .order('updated_at', { ascending: false })
      .limit(2000),
    db
      .from('workbench_results')
      .select('id,task_id,step_id,material_id,title,kind,summary,content,sample,created_at')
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

  const allMaterials = (matRes.data ?? []) as unknown as LoadedMaterialRow[];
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
      step_id: m.step_id ?? '',
      step_title: m.step_title ?? '',
      target_ref: m.target_ref ?? '',
      source: sanitizeMemorySource(m.source),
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
    step_id: r.step_id ?? '',
    material_id: r.material_id ?? null,
    title: r.title,
    kind: r.kind ?? '文档',
    summary: r.summary ?? '',
    content: r.content ?? '',
    created_at: r.created_at ?? '',
  }));

  const toMaterialRef = (m: LoadedMaterialRow): ExistingMaterialRef => ({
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
      step_id: m.step_id,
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
    primaryEngine: exportPrimaryEngineForBundle(kb.bridge.primaryEngine, kb.bridge.devices),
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
  const exported = exportAllSyncEntities(loaded);
  return workspaceBundleSchema.parse({
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceEdition: mode === 'local' || mode === 'cloud' || mode === 'wechat' ? mode : 'unknown',
    deviceLabel: mode === 'local' ? '本地设备' : '云端',
    ...exported,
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

  const ctx: SyncApplyContext = {
    db,
    userId,
    bundle,
    loaded,
    mutateKb,
    takenPaths: new Set(loaded.rawMaterials.filter((m) => m.path).map((m) => m.path)),
    materialIdByOldId: new Map<string, string>(),
    knownMaterialIds: new Set(loaded.allMaterials.map((m) => m.id)),
    skillIdByOldId: new Map<string, string>(),
    skillIdByNormName: new Map<string, string>(),
    pbIdByOldId: new Map<string, string>(),
    pbIdByNormTitle: new Map<string, string>(),
    taskIdByOldId: new Map<string, string>(),
    taskIdByNormTitle: new Map<string, string>(),
    settingsDirty: false,
  };

  await applyAllSyncEntities(ctx, plan);

  // 本机模式下若有实质变更则顺手刷新仓外镜像与 Agent 热快照（best-effort）
  const hasAnyMutation =
    plan.preview.totalAdded > 0
    || plan.preview.totalUpdated > 0
    || plan.preview.totalDeleted > 0
    || ctx.settingsDirty;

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

export function checkSyncRateLimit(userId: string): Response | null {
  const rl = checkRateLimit('sync', userId);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterSec, '同步请求过于频繁，请稍后再试');
  return null;
}

// 解析同步接口请求体：同时对普通 JSON（30 MB）与 Content-Encoding: gzip 压缩体（压缩前 15 MB / 解压后 30 MB）强制字节硬上限，防御 OOM 与压缩炸弹。
export async function decodeSyncRequestJson(
  request: Request,
  opts?: { maxBytes?: number | undefined; maxCompressedBytes?: number | undefined },
): Promise<unknown> {
  const maxBytes = opts?.maxBytes ?? MAX_SYNC_DECOMPRESSED_BYTES;
  const maxCompressedBytes = opts?.maxCompressedBytes ?? MAX_SYNC_COMPRESSED_BYTES;
  const enc = (request.headers.get('content-encoding') ?? '').toLowerCase();
  const isGzip = enc.split(',').some((part) => part.trim() === 'gzip');
  if (!isGzip) return readBoundedJson(request, maxBytes);
  const bytes = await readBoundedBytes(request, maxCompressedBytes);
  if (!bytes.byteLength) {
    throw new Error('同步压缩请求体为空或超过大小限制');
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = gunzipSync(buf, { maxOutputLength: maxBytes }).toString('utf8');
  return JSON.parse(text) as unknown;
}
