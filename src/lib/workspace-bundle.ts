// 全工作台快照包（Workspace Bundle）纯规则：
// 覆盖 6 类核心业务资产（知识库/目录、SOP 与版本历史、账号 Skills、写作偏好与调优、非示例任务与成果、知识冲突裁决）与删除墓碑，
// 严格排除 API Key、登录会话、设备密钥与临时缓存；
// 支持离线 .xiansuo.zip 的保守只增不删模式（append_only）与云端双向状态收敛模式（converge）。
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { z } from 'zod';
import {
  BACKUP_MAX_ZIP_BYTES,
  backupItemSchema,
  contentFingerprint,
  planBackupRestore,
  planMirrorFiles,
  type BackupKind,
  type BackupMaterialItem,
  type ExistingBackupRef,
} from './kb-backup';
import { cleanCategory } from './knowledge';
import { conflictSchema, type Conflict } from './knowledge-conflict';
import {
  SYNC_TOMBSTONE_LIMIT,
  findMatchingTombstone,
  mergeSyncTombstones,
  normalizeTombstoneKey,
  syncTombstoneSchema,
  type SyncTombstone,
} from './sync-tombstones';
import { WORKFLOW_STATUSES } from './task-tree';
import { stepSchema, upgradeState, type WorkflowStep } from './workbench-engine';
import { stepSkillsOf } from './sop-skill';
import { skillRefKey } from './skills';

export const WORKSPACE_BUNDLE_JSON_PATH = '.xiansuo/workspace-bundle.json';
export const WORKSPACE_BUNDLE_MAX_BYTES = Math.max(BACKUP_MAX_ZIP_BYTES, 150 * 1024 * 1024);
// 单批云同步未压缩 JSON 上限（140 KB 中文文本 gzip 后约 40–50 KB，既不触发隧道 HTTP/2 流控中断，也保证小工作台 1 批直达）。
export const DEFAULT_SYNC_CHUNK_BYTES = 140_000;

export type SyncMode = 'converge' | 'append_only';

export interface PlanImportOptions {
  mode?: SyncMode;
  syncSince?: string | null;
  now?: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
export function isSyncRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname) && u.pathname === '/api/sync/oauth-callback';
  } catch {
    return false;
  }
}

// 兼容内置浏览器拦截回跳 localhost 时的兜底：从完整回跳链接或查询串提取 code 与 state（仍走完整 PKCE + state 核验）。
export function parseManualCloudSyncCallback(raw: string): { code: string; state: string } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('请先粘贴云端授权页复制的授权链接');
  let params: URLSearchParams;
  if (/^https?:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      throw new Error('授权链接格式不正确，请完整复制后再粘贴');
    }
    params = u.searchParams;
  } else {
    params = new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed);
  }
  const err = params.get('error');
  if (err) throw new Error('你已取消本次授权，如需连接请重新点击授权。');
  const code = (params.get('code') ?? '').trim();
  const state = (params.get('state') ?? '').trim();
  if (!code || !state) {
    throw new Error('未在粘贴内容中找到完整的授权链接参数（缺少 code 或 state）');
  }
  return { code, state };
}

export const bundleMaterialSchema = backupItemSchema.extend({
  proposed_category: z.string().max(130).nullable().optional().default(null),
  deleted_at: z.string().max(64).nullable().optional().default(null),
});

export const bundlePlaybookVersionSchema = z.object({
  version: z.number().int().min(1),
  steps: z.array(stepSchema).default([]),
  change_note: z.string().max(400).default(''),
  created_at: z.string().max(64).default(''),
});

export const bundlePlaybookSchema = z.object({
  id: z.string().max(80).default(''),
  title: z.string().trim().min(1).max(160),
  purpose: z.string().max(600).default(''),
  status: z.enum(['trial', 'fixed']).default('trial'),
  current_version: z.number().int().min(1).default(1),
  revision: z.number().int().min(0).default(0),
  updated_at: z.string().max(64).default(''),
  versions: z.array(bundlePlaybookVersionSchema).min(1).max(50),
});

export const bundleSkillSchema = z.object({
  id: z.string().max(80).default(''),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(400).default(''),
  content: z.string().min(1).max(60_000),
  updated_at: z.string().max(64).default(''),
});

export const bundleMemorySchema = z.object({
  id: z.string().max(80).default(''),
  rule: z.string().trim().min(1).max(600),
  said: z.string().max(2000).default(''),
  rationale: z.string().max(600).default(''),
  status: z.enum(['pending', 'confirmed', 'adopted', 'dismissed']).default('pending'),
  confirmed_at: z.string().max(64).nullable().default(null),
  enabled: z.boolean().default(true),
  target: z.enum(['preference', 'sop', 'knowledge', 'skill']).default('preference'),
  category: z.string().max(40).default('其他'),
  playbook_title: z.string().max(160).default(''),
  step_title: z.string().max(120).default(''),
  target_ref: z.string().max(200).default(''),
  source: z.string().max(40).default('sync'),
  evidence: z.unknown().nullable().default(null),
  updated_at: z.string().max(64).default(''),
});

export const bundleTaskSchema = z.object({
  id: z.string().max(80).default(''),
  title: z.string().trim().min(1).max(200),
  state: z.unknown(),
  revision: z.number().int().min(0).default(0),
  project: z.string().max(80).default(''),
  priority: z.enum(['high', 'medium', 'low']).default('medium'),
  horizon: z.enum(['short', 'medium', 'long']).default('short'),
  playbook_title: z.string().max(160).default(''),
  created_at: z.string().max(64).default(''),
  updated_at: z.string().max(64).default(''),
});

export const bundleResultSchema = z.object({
  id: z.string().max(80).default(''),
  task_id: z.string().max(80).default(''),
  task_title: z.string().max(200).default(''),
  title: z.string().trim().min(1).max(200),
  kind: z.string().max(40).default('文档'),
  summary: z.string().max(600).default(''),
  content: z.string().max(120_000).default(''),
  created_at: z.string().max(64).default(''),
});

export const bundleTaskMetaEntrySchema = z.object({
  parentId: z.string().uuid().nullable().optional(),
  startAt: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/).nullable().optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/).nullable().optional(),
  workflowStatus: z.enum(WORKFLOW_STATUSES).nullable().optional(),
  fanOutOrigin: z.object({
    sourceTaskId: z.string().uuid(),
    sourceStepId: z.string().min(1).max(80),
    sourceItemId: z.string().min(1).max(80),
  }).nullable().optional(),
  updatedAt: z.string().max(40).nullable().optional(),
});

export type BundleTaskMetaEntry = z.infer<typeof bundleTaskMetaEntrySchema>;

export const workspaceBundleSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string().max(64),
  sourceEdition: z.enum(['local', 'cloud', 'wechat', 'unknown']).default('unknown'),
  deviceLabel: z.string().max(80).default(''),
  folders: z.array(z.string().max(130)).max(300).default([]),
  materials: z.array(bundleMaterialSchema).max(6000).default([]),
  trashedMaterials: z.array(bundleMaterialSchema).max(6000).default([]),
  playbooks: z.array(bundlePlaybookSchema).max(300).default([]),
  skills: z.array(bundleSkillSchema).max(200).default([]),
  memories: z.array(bundleMemorySchema).max(2000).default([]),
  tasks: z.array(bundleTaskSchema).max(2000).default([]),
  results: z.array(bundleResultSchema).max(3000).default([]),
  conflicts: z.array(conflictSchema).max(200).default([]),
  conflictMutedPairs: z.array(z.string().max(180)).max(200).default([]),
  dupOk: z.array(z.string().max(80)).max(500).default([]),
  taskMeta: z.record(z.string().max(80), bundleTaskMetaEntrySchema).default({}),
  tombstones: z.array(syncTombstoneSchema).max(SYNC_TOMBSTONE_LIMIT).default([]),
});

export type WorkspaceBundle = z.infer<typeof workspaceBundleSchema>;
export type BundleMaterial = z.infer<typeof bundleMaterialSchema>;
export type BundlePlaybook = z.infer<typeof bundlePlaybookSchema>;
export type BundlePlaybookVersion = z.infer<typeof bundlePlaybookVersionSchema>;
export type BundleSkill = z.infer<typeof bundleSkillSchema>;
export type BundleMemory = z.infer<typeof bundleMemorySchema>;
export type BundleTask = z.infer<typeof bundleTaskSchema>;
export type BundleResult = z.infer<typeof bundleResultSchema>;

export interface ExistingMaterialRef extends ExistingBackupRef {
  alias?: string;
  real_name?: string;
  proposed_category?: string | null;
  updated_at?: string;
  deleted_at?: string | null;
}

export interface ExistingPlaybookRef {
  id: string;
  title: string;
  stepsFingerprint: string;
  purpose?: string;
  status?: 'trial' | 'fixed';
  current_version?: number;
  revision?: number;
  updated_at?: string;
  versions?: { version: number; stepsFingerprint: string; created_at?: string }[];
}

export interface ExistingSkillRef {
  id: string;
  name: string;
  contentFingerprint: string;
  description?: string;
  content?: string;
  updated_at?: string;
}

export interface ExistingMemoryRef {
  id?: string;
  rule: string;
  target: string;
  status: string;
  said?: string;
  rationale?: string;
  category?: string;
  playbook_title?: string;
  step_title?: string;
  target_ref?: string;
  confirmed_at?: string | null;
  enabled?: boolean;
  updated_at?: string;
}

export interface ExistingTaskRef {
  id: string;
  title: string;
  fingerprint: string;
  revision?: number;
  updated_at?: string;
  project?: string;
  priority?: 'high' | 'medium' | 'low';
  horizon?: 'short' | 'medium' | 'long';
}

export interface ExistingWorkspaceState {
  folders: string[];
  materials: ExistingMaterialRef[];
  trashedMaterials?: ExistingMaterialRef[];
  playbooks: ExistingPlaybookRef[];
  skills: ExistingSkillRef[];
  memories: ExistingMemoryRef[];
  tasks: ExistingTaskRef[];
  results: { title: string; taskTitle: string; fingerprint: string }[];
  conflicts: Conflict[];
  conflictMutedPairs?: string[];
  dupOk?: string[];
  taskMeta?: Record<string, BundleTaskMetaEntry>;
  tombstones?: SyncTombstone[];
}

export interface CategoryMergeStats {
  added: number;
  updated: number;
  deleted: number;
  skipped: number;
  renamed: number;
}

export interface WorkspaceImportPreview {
  materials: CategoryMergeStats;
  foldersAdded: number;
  playbooks: CategoryMergeStats;
  skills: CategoryMergeStats;
  memories: CategoryMergeStats;
  tasks: CategoryMergeStats;
  results: CategoryMergeStats;
  conflicts: CategoryMergeStats;
  totalAdded: number;
  totalUpdated: number;
  totalDeleted: number;
  totalSkipped: number;
}

export interface MaterialUpdatePlan {
  id: string;
  title?: string;
  category?: string;
  proposed_category?: string | null;
  content?: string;
  alias?: string;
  real_name?: string;
  source?: string;
  deleted_at?: string | null;
  updated_at: string;
  isRestore?: boolean;
}

export interface PlaybookUpdatePlan {
  id: string;
  purpose: string;
  status: 'trial' | 'fixed';
  current_version: number;
  revision: number;
  expectedRevision: number;
  versionsToInsert: BundlePlaybookVersion[];
}

export interface SkillUpdatePlan {
  id: string;
  name: string;
  description: string;
  content: string;
  updated_at: string;
}

export interface MemoryUpdatePlan {
  id: string;
  rule: string;
  said: string;
  rationale: string;
  status: 'pending' | 'confirmed' | 'adopted' | 'dismissed';
  confirmed_at: string | null;
  enabled: boolean;
  category: string;
  playbook_title: string;
  step_title: string;
  target_ref: string;
  updated_at: string;
}

export interface TaskUpdatePlan {
  id: string;
  title: string;
  state: unknown;
  revision: number;
  expectedRevision: number;
  project: string;
  priority: 'high' | 'medium' | 'low';
  horizon: 'short' | 'medium' | 'long';
  playbook_title: string;
  updated_at: string;
}

export interface PlannedWorkspaceImport {
  preview: WorkspaceImportPreview;
  foldersToAdd: string[];
  materialsToInsert: BundleMaterial[];
  materialsToUpdate: MaterialUpdatePlan[];
  playbooksToInsert: BundlePlaybook[];
  playbooksToUpdate: PlaybookUpdatePlan[];
  playbookIdsToDelete: string[];
  skillsToInsert: BundleSkill[];
  skillsToUpdate: SkillUpdatePlan[];
  skillIdsToDelete: string[];
  memoriesToInsert: BundleMemory[];
  memoriesToUpdate: MemoryUpdatePlan[];
  memoryIdsToDelete: string[];
  tasksToInsert: BundleTask[];
  tasksToUpdate: TaskUpdatePlan[];
  taskIdsToDelete: string[];
  taskIdRemap: Record<string, string>;
  resultsToInsert: BundleResult[];
  conflictsToAdd: Conflict[];
  conflictsToUpdate: Conflict[];
  conflictMutedPairsToAdd: string[];
  dupOkToAdd: string[];
  taskMetaToMerge: Record<string, BundleTaskMetaEntry>;
  tombstonesMerged: SyncTombstone[];
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const isStructuredSourceKey = (source: string) => /^(feishu|tmeet|getnote):/i.test(source.trim());

function parseMs(iso?: string | null): number {
  if (!iso) return 0;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : 0;
}

function isTrueConcurrentEdit(existingAt?: string | null, incomingAt?: string | null, syncSince?: string | null): boolean {
  const since = parseMs(syncSince);
  if (since <= 0) return false;
  return parseMs(existingAt) > since && parseMs(incomingAt) > since;
}

export function playbookStepsFingerprint(steps: (Pick<WorkflowStep, 'title'> & Partial<Pick<WorkflowStep, 'detail' | 'skill' | 'skills' | 'fanOut'>>)[]): string {
  return contentFingerprint(
    steps
      .map((s) => {
        const sk = stepSkillsOf(s).map(skillRefKey).join(',');
        const fo = s.fanOut?.enabled ? `${s.fanOut.targetMode}:${s.fanOut.targetPlaybookTitle}:${s.fanOut.targetSkills.map(skillRefKey).join(',')}:${s.fanOut.extractSchedule ? 1 : 0}` : '';
        return `${s.title.trim()}|${(s.detail ?? '').trim()}|${sk}|${fo}`;
      })
      .join('\n'),
  );
}

export function taskIdentityFingerprint(title: string, state: unknown): string {
  const st = upgradeState(state);
  return contentFingerprint(`${norm(title)}|${norm(st.input || title)}|${st.steps.length}`);
}

export function resultIdentityFingerprint(title: string, content: string): string {
  return contentFingerprint(`${norm(title)}|${content.trim()}`);
}

export function conflictKey(c: Pick<Conflict, 'a' | 'b'>): string {
  const left = `${norm(c.a.title)}|${norm(c.a.quote)}`;
  const right = `${norm(c.b.title)}|${norm(c.b.quote)}`;
  return left <= right ? `${left}::${right}` : `${right}::${left}`;
}

export function countPreviewChanges(p: WorkspaceImportPreview | null | undefined): number {
  if (!p) return 0;
  return (p.totalAdded ?? 0) + (p.totalUpdated ?? 0) + (p.totalDeleted ?? 0) + (p.foldersAdded ?? 0);
}

function uniqueCopyTitle(base: string, existingSet: Set<string>, suffix = '（同步副本）'): string {
  let candidate = `${base.slice(0, 140)}${suffix}`;
  let idx = 2;
  while (existingSet.has(norm(candidate))) {
    candidate = `${base.slice(0, 134)}${suffix}${idx}`;
    idx += 1;
  }
  existingSet.add(norm(candidate));
  return candidate;
}

function latestPlaybookMs(pb: Pick<BundlePlaybook, 'updated_at' | 'versions'>): number {
  let max = parseMs(pb.updated_at);
  for (const v of pb.versions) max = Math.max(max, parseMs(v.created_at));
  return max;
}

function latestExistingPlaybookMs(pb: ExistingPlaybookRef): number {
  let max = parseMs(pb.updated_at);
  for (const v of pb.versions ?? []) max = Math.max(max, parseMs(v.created_at));
  return max;
}

// 记忆偏好单调状态机判定：绝不把人已经确认/写入/不要了的意见退回 pending。
function shouldIncomingMemoryWin(ex: ExistingMemoryRef, inc: BundleMemory): boolean {
  const exSt = ex.status;
  const incSt = inc.status;
  if (exSt === 'pending' && incSt !== 'pending') return true;
  if (incSt === 'pending' && exSt !== 'pending') return false;
  if (exSt === 'confirmed' && incSt === 'adopted') return true;
  if (exSt === 'adopted' && incSt === 'confirmed') return false;
  if (exSt !== 'dismissed' && incSt === 'dismissed') {
    return parseMs(inc.updated_at) >= parseMs(ex.updated_at);
  }
  if (exSt === 'dismissed' && incSt !== 'dismissed') {
    return parseMs(inc.updated_at) > parseMs(ex.updated_at);
  }
  // 同状态：仅当 incoming 更新时间更晚且内容有实质变化才更新
  if (parseMs(inc.updated_at) <= parseMs(ex.updated_at)) return false;
  return (
    inc.rule.trim() !== ex.rule.trim()
    || (inc.said ?? '') !== (ex.said ?? '')
    || (inc.rationale ?? '') !== (ex.rationale ?? '')
    || (inc.category ?? '其他') !== (ex.category ?? '其他')
    || (inc.playbook_title ?? '') !== (ex.playbook_title ?? '')
    || (inc.step_title ?? '') !== (ex.step_title ?? '')
    || (inc.target_ref ?? '') !== (ex.target_ref ?? '')
    || (inc.confirmed_at ?? null) !== (ex.confirmed_at ?? null)
    || inc.enabled !== (ex.enabled ?? true)
  );
}

function taskMetaEqual(a?: BundleTaskMetaEntry, b?: BundleTaskMetaEntry): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    (a.parentId ?? null) === (b.parentId ?? null)
    && (a.startAt ?? null) === (b.startAt ?? null)
    && (a.dueDate ?? null) === (b.dueDate ?? null)
    && (a.workflowStatus ?? null) === (b.workflowStatus ?? null)
    && (a.fanOutOrigin?.sourceTaskId ?? null) === (b.fanOutOrigin?.sourceTaskId ?? null)
    && (a.fanOutOrigin?.sourceStepId ?? null) === (b.fanOutOrigin?.sourceStepId ?? null)
    && (a.fanOutOrigin?.sourceItemId ?? null) === (b.fanOutOrigin?.sourceItemId ?? null)
  );
}

export function planWorkspaceBundleImport(
  incoming: WorkspaceBundle,
  existing: ExistingWorkspaceState,
  opts: PlanImportOptions = {},
): PlannedWorkspaceImport {
  const mode: SyncMode = opts.mode ?? 'append_only';
  const syncSince = opts.syncSince ?? null;
  const now = opts.now ?? new Date().toISOString();
  const isConverge = mode === 'converge';

  const existingTombstones = existing.tombstones ?? [];
  const incomingTombstones = incoming.tombstones ?? [];
  const tombstonesMerged = isConverge
    ? mergeSyncTombstones(existingTombstones, incomingTombstones, now)
    : existingTombstones;

  // 1. 文件夹与知识库资料
  const existingFolders = new Set(existing.folders.map((f) => cleanCategory(f)).filter(Boolean));
  const foldersToAdd: string[] = [];
  for (const f of incoming.folders) {
    const clean = cleanCategory(f);
    if (clean && !existingFolders.has(clean)) {
      existingFolders.add(clean);
      foldersToAdd.push(clean);
    }
  }

  let materialsToInsert: BundleMaterial[] = [];
  const materialsToUpdate: MaterialUpdatePlan[] = [];
  let matSkipped = 0;
  let matRenamed = 0;
  let matUpdated = 0;
  let matDeleted = 0;

  if (!isConverge) {
    const matPlan = planBackupRestore(incoming.materials, existing.materials, 'keep_both');
    const existingTitleSet = new Set(existing.materials.map((m) => `${m.kind}:${norm(m.title)}`));
    matRenamed = matPlan.conflicts;
    matSkipped = matPlan.skipped;
    materialsToInsert = matPlan.toInsert.map((item) => {
      const base = bundleMaterialSchema.parse(item);
      const k = `${base.kind}:${norm(base.title)}`;
      if (existingTitleSet.has(k)) {
        matRenamed += 1;
        const nextTitle = `${base.title.slice(0, 108)}（同步副本）`;
        existingTitleSet.add(`${base.kind}:${norm(nextTitle)}`);
        return { ...base, id: '', title: nextTitle };
      }
      existingTitleSet.add(k);
      return base;
    });
  } else {
    const allExistingMats: ExistingMaterialRef[] = [
      ...existing.materials.map((m) => ({ ...m, deleted_at: m.deleted_at ?? null })),
      ...(existing.trashedMaterials ?? []).map((m) => ({ ...m, deleted_at: m.deleted_at ?? now })),
    ];
    const byId = new Map<string, ExistingMaterialRef>();
    const byPath = new Map<string, ExistingMaterialRef>();
    const bySource = new Map<string, ExistingMaterialRef>();
    const byCatTitle = new Map<string, ExistingMaterialRef>();
    const titleCounts = new Map<string, number>();
    const byUniqueTitle = new Map<string, ExistingMaterialRef>();
    const existingTitleSet = new Set<string>();

    for (const ref of allExistingMats) {
      if (ref.id) byId.set(ref.id, ref);
      if (ref.path?.trim()) byPath.set(`${ref.kind}\0${ref.path.trim().toLowerCase()}`, ref);
      if (ref.source && isStructuredSourceKey(ref.source)) bySource.set(`${ref.kind}\0${ref.source.trim().toLowerCase()}`, ref);
      byCatTitle.set(`${ref.kind}\0${cleanCategory(ref.category)}\0${norm(ref.title)}`, ref);
      const tk = `${ref.kind}\0${norm(ref.title)}`;
      titleCounts.set(tk, (titleCounts.get(tk) ?? 0) + 1);
      existingTitleSet.add(norm(ref.title));
    }
    for (const ref of allExistingMats) {
      const tk = `${ref.kind}\0${norm(ref.title)}`;
      if (titleCounts.get(tk) === 1) byUniqueTitle.set(tk, ref);
    }

    const matchExistingMaterial = (item: BundleMaterial): ExistingMaterialRef | undefined =>
      (item.id ? byId.get(item.id) : undefined)
      ?? (item.path?.trim() ? byPath.get(`${item.kind}\0${item.path.trim().toLowerCase()}`) : undefined)
      ?? (item.source && isStructuredSourceKey(item.source) ? bySource.get(`${item.kind}\0${item.source.trim().toLowerCase()}`) : undefined)
      ?? byCatTitle.get(`${item.kind}\0${cleanCategory(item.category)}\0${norm(item.title)}`)
      ?? byUniqueTitle.get(`${item.kind}\0${norm(item.title)}`);

    const updatedMatIds = new Set<string>();
    const conflictSuffix = incoming.deviceLabel ? `（${incoming.deviceLabel} 冲突副本）` : '（冲突副本）';

    // 1a. 活跃资料收敛
    for (const inc of incoming.materials) {
      const ex = matchExistingMaterial(inc);
      const tomb = findMatchingTombstone(tombstonesMerged, 'material', inc.id, `${inc.kind}:${norm(inc.title)}`);
      if (!ex) {
        if (tomb && parseMs(tomb.deletedAt) > parseMs(inc.updated_at)) {
          matSkipped += 1;
          continue;
        }
        materialsToInsert.push(inc);
        existingTitleSet.add(norm(inc.title));
        continue;
      }

      if (updatedMatIds.has(ex.id)) {
        matSkipped += 1;
        continue;
      }

      // 情况 A：本端在回收站，远端是活跃的 -> 仅当远端修改时间严格晚于本端删除时间才恢复
      if (ex.deleted_at) {
        if (parseMs(inc.updated_at) > parseMs(ex.deleted_at)) {
          updatedMatIds.add(ex.id);
          matUpdated += 1;
          materialsToUpdate.push({
            id: ex.id,
            title: inc.title,
            category: cleanCategory(inc.category),
            proposed_category: inc.proposed_category ?? null,
            content: inc.content,
            alias: inc.alias,
            real_name: inc.real_name,
            source: inc.source || ex.source,
            deleted_at: null,
            updated_at: inc.updated_at || now,
            isRestore: true,
          });
        } else {
          matSkipped += 1;
        }
        continue;
      }

      // 情况 B：两端均为活跃资料
      const exFp = ex.fingerprint ?? contentFingerprint(ex.content);
      const incFp = contentFingerprint(inc.content);
      const sameContent = exFp === incFp;
      const sameMeta =
        ex.title.trim() === inc.title.trim()
        && cleanCategory(ex.category) === cleanCategory(inc.category)
        && (ex.alias ?? '') === (inc.alias ?? '')
        && (ex.real_name ?? '') === (inc.real_name ?? '');
      const exProp = ex.proposed_category?.trim() ? cleanCategory(ex.proposed_category) : null;
      const incProp = inc.proposed_category?.trim() ? cleanCategory(inc.proposed_category) : null;
      const sameProp = exProp === incProp;

      if (sameContent && sameMeta && sameProp) {
        matSkipped += 1;
        continue;
      }

      const exMs = parseMs(ex.updated_at);
      const incMs = parseMs(inc.updated_at);

      // 真并发离线正文冲突保护：保留较新版原地更新，旧版存为带标记的冲突副本（绝不丢字）
      if (!sameContent && isTrueConcurrentEdit(ex.updated_at, inc.updated_at, syncSince)) {
        updatedMatIds.add(ex.id);
        if (incMs >= exMs) {
          matUpdated += 1;
          materialsToUpdate.push({
            id: ex.id,
            title: inc.title,
            category: cleanCategory(inc.category),
            proposed_category: incProp,
            content: inc.content,
            alias: inc.alias,
            real_name: inc.real_name,
            updated_at: inc.updated_at || now,
          });
          matRenamed += 1;
          materialsToInsert.push(
            bundleMaterialSchema.parse({
              id: '',
              kind: ex.kind,
              title: uniqueCopyTitle(ex.title, existingTitleSet, conflictSuffix).slice(0, 120),
              category: cleanCategory(ex.category),
              proposed_category: null,
              content: ex.content,
              source: ex.source || '跨端并发冲突备份',
              path: '',
              alias: ex.alias ?? '',
              real_name: ex.real_name ?? '',
              updated_at: ex.updated_at || now,
            }),
          );
        } else {
          matRenamed += 1;
          materialsToInsert.push(
            bundleMaterialSchema.parse({
              ...inc,
              id: '',
              path: '',
              title: uniqueCopyTitle(inc.title, existingTitleSet, conflictSuffix).slice(0, 120),
              proposed_category: null,
            }),
          );
        }
        continue;
      }

      // 分类建议已审定单调收敛：仅当对端时间不早于本端（或本端无时间戳）时才清除旧建议，绝不抹掉更新的 AI 分类建议
      const settledProposalWins =
        Boolean(exProp) && !incProp && (exMs === 0 || incMs >= exMs);

      if (incMs > exMs) {
        updatedMatIds.add(ex.id);
        matUpdated += 1;
        materialsToUpdate.push({
          id: ex.id,
          title: inc.title,
          category: cleanCategory(inc.category),
          proposed_category: incProp,
          content: inc.content,
          alias: inc.alias,
          real_name: inc.real_name,
          updated_at: inc.updated_at || now,
        });
      } else if (settledProposalWins) {
        updatedMatIds.add(ex.id);
        matUpdated += 1;
        materialsToUpdate.push({
          id: ex.id,
          category: cleanCategory(inc.category) || cleanCategory(ex.category),
          proposed_category: null,
          updated_at: exMs >= incMs ? (ex.updated_at || now) : (inc.updated_at || now),
        });
      } else {
        matSkipped += 1;
      }
    }

    // 1b. 远端回收站软删除传播到本端活跃资料
    for (const trashed of incoming.trashedMaterials ?? []) {
      const ex = matchExistingMaterial(trashed);
      if (!ex || ex.deleted_at || updatedMatIds.has(ex.id)) {
        matSkipped += 1;
        continue;
      }
      const delAt = trashed.deleted_at || trashed.updated_at || now;
      if (parseMs(delAt) >= parseMs(ex.updated_at)) {
        updatedMatIds.add(ex.id);
        matDeleted += 1;
        materialsToUpdate.push({
          id: ex.id,
          deleted_at: delAt,
          updated_at: delAt,
        });
      } else {
        matSkipped += 1;
      }
    }

    // 1c. 彻底删除墓碑传播（移入回收站，安全可恢复）
    for (const ex of existing.materials) {
      if (ex.deleted_at || updatedMatIds.has(ex.id)) continue;
      const tomb = findMatchingTombstone(incomingTombstones, 'material', ex.id, `${ex.kind}:${norm(ex.title)}`);
      if (tomb && parseMs(tomb.deletedAt) > parseMs(ex.updated_at)) {
        updatedMatIds.add(ex.id);
        matDeleted += 1;
        materialsToUpdate.push({
          id: ex.id,
          deleted_at: tomb.deletedAt,
          updated_at: tomb.deletedAt,
        });
      }
    }
  }

  // 2. 业务 SOP（converge 模式按版本链合并与固化单调收敛；append_only 保持副本保护）
  const playbooksToInsert: BundlePlaybook[] = [];
  const playbooksToUpdate: PlaybookUpdatePlan[] = [];
  const playbookIdsToDelete: string[] = [];
  let pbSkipped = 0;
  let pbRenamed = 0;
  let pbUpdated = 0;
  let pbDeleted = 0;

  if (!isConverge) {
    const pbTitles = new Set(existing.playbooks.map((p) => norm(p.title)));
    const pbExact = new Set(existing.playbooks.map((p) => `${norm(p.title)}::${p.stepsFingerprint}`));
    for (const pb of incoming.playbooks) {
      const cur = pb.versions.find((v) => v.version === pb.current_version) ?? pb.versions[pb.versions.length - 1]!;
      const fp = playbookStepsFingerprint(cur.steps);
      const exactKey = `${norm(pb.title)}::${fp}`;
      if (pbExact.has(exactKey)) {
        pbSkipped += 1;
        continue;
      }
      let nextTitle = pb.title;
      if (pbTitles.has(norm(pb.title))) {
        nextTitle = uniqueCopyTitle(pb.title, pbTitles);
        pbRenamed += 1;
      } else {
        pbTitles.add(norm(pb.title));
      }
      pbExact.add(`${norm(nextTitle)}::${fp}`);
      playbooksToInsert.push({ ...pb, id: nextTitle === pb.title ? pb.id : '', title: nextTitle });
    }
  } else {
    const pbById = new Map(existing.playbooks.map((p) => [p.id, p]));
    const pbByTitle = new Map(existing.playbooks.map((p) => [norm(p.title), p]));
    const touchedPbIds = new Set<string>();

    for (const pb of incoming.playbooks) {
      const ex = (pb.id ? pbById.get(pb.id) : undefined) ?? pbByTitle.get(norm(pb.title));
      const tomb = findMatchingTombstone(tombstonesMerged, 'playbook', pb.id, norm(pb.title));
      if (!ex) {
        if (tomb && parseMs(tomb.deletedAt) > latestPlaybookMs(pb)) {
          pbSkipped += 1;
          continue;
        }
        playbooksToInsert.push(pb);
        continue;
      }
      if (touchedPbIds.has(ex.id)) {
        pbSkipped += 1;
        continue;
      }

      const exCurVer = ex.current_version ?? 1;
      const exStatus = ex.status ?? 'trial';
      const exRev = ex.revision ?? 0;
      const exPurpose = ex.purpose ?? '';
      const exVersions = ex.versions?.length
        ? ex.versions
        : [{ version: exCurVer, stepsFingerprint: ex.stepsFingerprint, created_at: ex.updated_at ?? '' }];

      const exVerMap = new Map(exVersions.map((v) => [v.version, v]));
      const existingStepFps = new Set(exVersions.map((v) => v.stepsFingerprint));
      let maxVer = Math.max(exCurVer, pb.current_version, ...exVersions.map((v) => v.version), ...pb.versions.map((v) => v.version));
      const versionsToInsert: BundlePlaybookVersion[] = [];
      let bumpedVersion = 0;

      for (const v of pb.versions) {
        const hit = exVerMap.get(v.version);
        const incFp = playbookStepsFingerprint(v.steps);
        if (!hit) {
          versionsToInsert.push(v);
          existingStepFps.add(incFp);
        } else if (
          v.version === pb.current_version
          && incFp !== hit.stepsFingerprint
          && !existingStepFps.has(incFp)
        ) {
          // 仅当当前生效版本的步骤内容尚未保留在任何历史版本中时才自动升一版，避免历史旧版往返引发无限升版
          maxVer += 1;
          bumpedVersion = maxVer;
          existingStepFps.add(incFp);
          versionsToInsert.push({
            ...v,
            version: maxVer,
            change_note: v.change_note ? `${v.change_note}（跨端并发升版）` : '跨端并发修改自动升版',
          });
        }
      }

      let nextVer = exCurVer;
      let nextStatus: 'trial' | 'fixed' = exStatus;
      let nextPurpose = exPurpose;

      if (bumpedVersion > 0) {
        nextVer = bumpedVersion;
        nextStatus = 'trial';
        nextPurpose = latestPlaybookMs(pb) > latestExistingPlaybookMs(ex) ? (pb.purpose || exPurpose) : exPurpose;
      } else if (pb.current_version > exCurVer) {
        nextVer = pb.current_version;
        nextStatus = pb.status;
        nextPurpose = pb.purpose || exPurpose;
      } else if (pb.current_version < exCurVer) {
        nextVer = exCurVer;
        nextStatus = exStatus;
        nextPurpose = exPurpose;
      } else {
        // 同版本号：试跑 -> 已固化单调收敛
        nextVer = exCurVer;
        nextStatus = exStatus === 'fixed' || pb.status === 'fixed' ? 'fixed' : 'trial';
        if (pb.purpose && pb.purpose !== exPurpose && (pb.revision > exRev || latestPlaybookMs(pb) > latestExistingPlaybookMs(ex))) {
          nextPurpose = pb.purpose;
        }
      }

      const nextRev = Math.max(exRev, pb.revision) + (bumpedVersion > 0 ? 1 : 0);
      const changed =
        versionsToInsert.length > 0
        || nextVer !== exCurVer
        || nextStatus !== exStatus
        || nextPurpose !== exPurpose
        || nextRev > exRev;

      if (changed) {
        touchedPbIds.add(ex.id);
        pbUpdated += 1;
        playbooksToUpdate.push({
          id: ex.id,
          purpose: nextPurpose,
          status: nextStatus,
          current_version: nextVer,
          revision: nextRev,
          expectedRevision: exRev,
          versionsToInsert,
        });
      } else {
        pbSkipped += 1;
      }
    }

    // 传播删除墓碑（跳过刚刚由更新数据刷新过的记录）
    for (const ex of existing.playbooks) {
      if (touchedPbIds.has(ex.id)) continue;
      const tomb = findMatchingTombstone(incomingTombstones, 'playbook', ex.id, norm(ex.title));
      if (tomb && parseMs(tomb.deletedAt) > latestExistingPlaybookMs(ex)) {
        playbookIdsToDelete.push(ex.id);
        pbDeleted += 1;
      }
    }
  }

  // 3. Skills
  const skillsToInsert: BundleSkill[] = [];
  const skillsToUpdate: SkillUpdatePlan[] = [];
  const skillIdsToDelete: string[] = [];
  let skillSkipped = 0;
  let skillRenamed = 0;
  let skillUpdated = 0;
  let skillDeleted = 0;

  if (!isConverge) {
    const skillNames = new Set(existing.skills.map((s) => norm(s.name)));
    const skillExact = new Set(existing.skills.map((s) => `${norm(s.name)}::${s.contentFingerprint}`));
    for (const sk of incoming.skills) {
      const fp = contentFingerprint(sk.content);
      const exactKey = `${norm(sk.name)}::${fp}`;
      if (skillExact.has(exactKey)) {
        skillSkipped += 1;
        continue;
      }
      let nextName = sk.name;
      if (skillNames.has(norm(sk.name))) {
        nextName = uniqueCopyTitle(sk.name, skillNames);
        skillRenamed += 1;
      } else {
        skillNames.add(norm(sk.name));
      }
      skillExact.add(`${norm(nextName)}::${fp}`);
      skillsToInsert.push({ ...sk, id: nextName === sk.name ? sk.id : '', name: nextName });
    }
  } else {
    const skById = new Map(existing.skills.map((s) => [s.id, s]));
    const skByName = new Map(existing.skills.map((s) => [norm(s.name), s]));
    const existingSkillNames = new Set(existing.skills.map((s) => norm(s.name)));
    const conflictSuffix = incoming.deviceLabel ? `（${incoming.deviceLabel} 冲突副本）` : '（冲突副本）';
    const touchedSkillIds = new Set<string>();

    for (const sk of incoming.skills) {
      const ex = (sk.id ? skById.get(sk.id) : undefined) ?? skByName.get(norm(sk.name));
      const tomb = findMatchingTombstone(tombstonesMerged, 'skill', sk.id, norm(sk.name));
      if (!ex) {
        if (tomb && parseMs(tomb.deletedAt) > parseMs(sk.updated_at)) {
          skillSkipped += 1;
          continue;
        }
        skillsToInsert.push(sk);
        existingSkillNames.add(norm(sk.name));
        continue;
      }
      if (touchedSkillIds.has(ex.id)) {
        skillSkipped += 1;
        continue;
      }

      const incFp = contentFingerprint(sk.content);
      const sameContent = incFp === ex.contentFingerprint;
      const sameDesc = (sk.description ?? '').trim() === (ex.description ?? '').trim();
      const sameName = sk.name.trim() === ex.name.trim();
      if (sameContent && sameDesc && sameName) {
        skillSkipped += 1;
        continue;
      }

      const exMs = parseMs(ex.updated_at);
      const incMs = parseMs(sk.updated_at);

      if (!sameContent && isTrueConcurrentEdit(ex.updated_at, sk.updated_at, syncSince)) {
        touchedSkillIds.add(ex.id);
        if (incMs >= exMs) {
          skillUpdated += 1;
          skillsToUpdate.push({
            id: ex.id,
            name: sk.name,
            description: sk.description,
            content: sk.content,
            updated_at: sk.updated_at || now,
          });
          if (ex.content) {
            skillRenamed += 1;
            skillsToInsert.push({
              id: '',
              name: uniqueCopyTitle(ex.name, existingSkillNames, conflictSuffix).slice(0, 120),
              description: ex.description ?? '',
              content: ex.content,
              updated_at: ex.updated_at || now,
            });
          }
        } else {
          skillRenamed += 1;
          skillsToInsert.push({
            ...sk,
            id: '',
            name: uniqueCopyTitle(sk.name, existingSkillNames, conflictSuffix).slice(0, 120),
          });
        }
        continue;
      }

      if (incMs > exMs) {
        touchedSkillIds.add(ex.id);
        skillUpdated += 1;
        skillsToUpdate.push({
          id: ex.id,
          name: sk.name,
          description: sk.description,
          content: sk.content,
          updated_at: sk.updated_at || now,
        });
      } else {
        skillSkipped += 1;
      }
    }

    for (const ex of existing.skills) {
      if (touchedSkillIds.has(ex.id)) continue;
      const tomb = findMatchingTombstone(incomingTombstones, 'skill', ex.id, norm(ex.name));
      if (tomb && parseMs(tomb.deletedAt) > parseMs(ex.updated_at)) {
        skillIdsToDelete.push(ex.id);
        skillDeleted += 1;
      }
    }
  }

  // 4. 写作偏好与调优意见（单调状态机收敛）
  const memoriesToInsert: BundleMemory[] = [];
  const memoriesToUpdate: MemoryUpdatePlan[] = [];
  const memoryIdsToDelete: string[] = [];
  let memSkipped = 0;
  let memUpdated = 0;
  let memDeleted = 0;

  if (!isConverge) {
    const memKeys = new Set(existing.memories.map((m) => `${m.target}::${norm(m.rule)}`));
    for (const m of incoming.memories) {
      const k = `${m.target}::${norm(m.rule)}`;
      if (memKeys.has(k)) {
        memSkipped += 1;
        continue;
      }
      memKeys.add(k);
      memoriesToInsert.push(m);
    }
  } else {
    const memById = new Map<string, ExistingMemoryRef>();
    const memByKey = new Map<string, ExistingMemoryRef>();
    for (const m of existing.memories) {
      if (m.id) memById.set(m.id, m);
      memByKey.set(`${m.target}::${norm(m.rule)}`, m);
    }
    const touchedMemKeys = new Set<string>();

    for (const m of incoming.memories) {
      const naturalKey = `${m.target}::${norm(m.rule)}`;
      const ex = (m.id ? memById.get(m.id) : undefined) ?? memByKey.get(naturalKey);
      const tomb = findMatchingTombstone(tombstonesMerged, 'memory', m.id, naturalKey);
      if (!ex) {
        if (tomb && parseMs(tomb.deletedAt) > parseMs(m.updated_at)) {
          memSkipped += 1;
          continue;
        }
        if (touchedMemKeys.has(naturalKey)) {
          memSkipped += 1;
          continue;
        }
        touchedMemKeys.add(naturalKey);
        memoriesToInsert.push(m);
        continue;
      }
      const exIdentity = ex.id || naturalKey;
      if (touchedMemKeys.has(exIdentity)) {
        memSkipped += 1;
        continue;
      }
      if (ex.id && shouldIncomingMemoryWin(ex, m)) {
        touchedMemKeys.add(exIdentity);
        memUpdated += 1;
        // 保留胜出方真实的 updated_at（绝不捏造当前时间覆盖第三端更晚的 dismissed）
        const resolvedUpdatedAt = m.updated_at || ex.updated_at || now;
        memoriesToUpdate.push({
          id: ex.id,
          rule: m.rule,
          said: m.said || ex.said || '',
          rationale: m.rationale || ex.rationale || '',
          status: m.status,
          confirmed_at:
            m.confirmed_at
            ?? ex.confirmed_at
            ?? (m.status === 'confirmed' || m.status === 'adopted' ? resolvedUpdatedAt : null),
          enabled: m.status === 'dismissed' ? false : m.enabled,
          category: m.category || ex.category || '其他',
          playbook_title: m.playbook_title || ex.playbook_title || '',
          step_title: m.step_title || ex.step_title || '',
          target_ref: m.target_ref || ex.target_ref || '',
          updated_at: resolvedUpdatedAt,
        });
      } else {
        memSkipped += 1;
      }
    }

    for (const ex of existing.memories) {
      if (!ex.id) continue;
      if (touchedMemKeys.has(ex.id)) continue;
      const tomb = findMatchingTombstone(incomingTombstones, 'memory', ex.id, `${ex.target}::${norm(ex.rule)}`);
      if (tomb && parseMs(tomb.deletedAt) > parseMs(ex.updated_at)) {
        memoryIdsToDelete.push(ex.id);
        memDeleted += 1;
      }
    }
  }

  // 5. 任务清单（非示例）与 taskMeta
  const tasksToInsert: BundleTask[] = [];
  const tasksToUpdate: TaskUpdatePlan[] = [];
  const taskIdsToDelete: string[] = [];
  const taskIdRemap: Record<string, string> = {};
  let taskSkipped = 0;
  let taskUpdated = 0;
  let taskDeleted = 0;

  if (!isConverge) {
    const taskFps = new Set(existing.tasks.map((t) => t.fingerprint));
    for (const t of incoming.tasks) {
      const fp = taskIdentityFingerprint(t.title, t.state);
      if (taskFps.has(fp)) {
        taskSkipped += 1;
        continue;
      }
      taskFps.add(fp);
      tasksToInsert.push(t);
    }
  } else {
    const taskById = new Map(existing.tasks.map((t) => [t.id, t]));
    const taskByFp = new Map(existing.tasks.map((t) => [t.fingerprint, t]));
    const titleCounts = new Map<string, number>();
    for (const t of existing.tasks) titleCounts.set(norm(t.title), (titleCounts.get(norm(t.title)) ?? 0) + 1);
    const taskByUniqueTitle = new Map<string, ExistingTaskRef>();
    for (const t of existing.tasks) {
      if (titleCounts.get(norm(t.title)) === 1) taskByUniqueTitle.set(norm(t.title), t);
    }
    const touchedTaskIds = new Set<string>();

    for (const t of incoming.tasks) {
      const fp = taskIdentityFingerprint(t.title, t.state);
      const ex = (t.id ? taskById.get(t.id) : undefined) ?? taskByFp.get(fp) ?? taskByUniqueTitle.get(norm(t.title));
      const tomb = findMatchingTombstone(tombstonesMerged, 'task', t.id, norm(t.title));
      if (!ex) {
        if (tomb && parseMs(tomb.deletedAt) > parseMs(t.updated_at)) {
          taskSkipped += 1;
          continue;
        }
        tasksToInsert.push(t);
        continue;
      }
      if (t.id) taskIdRemap[t.id] = ex.id;
      if (touchedTaskIds.has(ex.id)) {
        taskSkipped += 1;
        continue;
      }
      const exRev = ex.revision ?? 0;
      const incRev = t.revision ?? 0;
      const incWins =
        incRev > exRev
        || (incRev === exRev && parseMs(t.updated_at) > parseMs(ex.updated_at));
      if (incWins) {
        touchedTaskIds.add(ex.id);
        taskUpdated += 1;
        tasksToUpdate.push({
          id: ex.id,
          title: t.title,
          state: t.state,
          revision: Math.max(exRev, incRev),
          expectedRevision: exRev,
          project: t.project,
          priority: t.priority,
          horizon: t.horizon,
          playbook_title: t.playbook_title,
          updated_at: t.updated_at || now,
        });
      } else {
        taskSkipped += 1;
      }
    }

    for (const ex of existing.tasks) {
      if (touchedTaskIds.has(ex.id)) continue;
      const tomb = findMatchingTombstone(incomingTombstones, 'task', ex.id, norm(ex.title));
      if (tomb && parseMs(tomb.deletedAt) > parseMs(ex.updated_at)) {
        taskIdsToDelete.push(ex.id);
        taskDeleted += 1;
      }
    }
  }

  // 6. 成果记录（不可变交付物，按标题+正文指纹幂等去重）
  const resultFps = new Set(existing.results.map((r) => r.fingerprint));
  const resultsToInsert: BundleResult[] = [];
  let resultSkipped = 0;
  for (const r of incoming.results) {
    const fp = resultIdentityFingerprint(r.title, r.content);
    if (resultFps.has(fp)) {
      resultSkipped += 1;
      continue;
    }
    resultFps.add(fp);
    resultsToInsert.push(r);
  }

  // 7. 知识冲突裁决（单调收敛：open < resolved | ignored）、忽略名单与 taskMeta
  const conflictByKey = new Map(existing.conflicts.map((c) => [conflictKey(c), c]));
  const conflictsToAdd: Conflict[] = [];
  const conflictsToUpdate: Conflict[] = [];
  let conflictSkipped = 0;
  let conflictUpdated = 0;

  for (const c of incoming.conflicts) {
    const k = conflictKey(c);
    const ex = conflictByKey.get(k);
    if (!ex) {
      conflictByKey.set(k, c);
      conflictsToAdd.push(c);
      continue;
    }
    if (!isConverge) {
      conflictSkipped += 1;
      continue;
    }
    const exOpen = ex.status === 'open';
    const incOpen = c.status === 'open';
    const shouldUpdate =
      (exOpen && !incOpen)
      || (!exOpen && !incOpen && (c.status !== ex.status || c.keep !== ex.keep || c.note !== ex.note) && parseMs(c.at) > parseMs(ex.at));
    if (shouldUpdate) {
      const merged: Conflict = { ...ex, status: c.status, keep: c.keep, note: c.note, at: c.at || now };
      conflictByKey.set(k, merged);
      conflictsToUpdate.push(merged);
      conflictUpdated += 1;
    } else {
      conflictSkipped += 1;
    }
  }

  const existingMuted = new Set(existing.conflictMutedPairs ?? []);
  const conflictMutedPairsToAdd = (incoming.conflictMutedPairs ?? []).filter((p) => p && !existingMuted.has(p));

  const existingDupOk = new Set(existing.dupOk ?? []);
  const dupOkToAdd = (incoming.dupOk ?? []).filter((p) => p && !existingDupOk.has(p));

  const existingTaskMeta = existing.taskMeta ?? {};
  const taskMetaToMerge: Record<string, BundleTaskMetaEntry> = {};
  if (incoming.taskMeta) {
    const updatedTaskSet = new Set(tasksToUpdate.map((t) => t.id));
    for (const [rawTid, rawEntry] of Object.entries(incoming.taskMeta)) {
      const tid = taskIdRemap[rawTid] ?? rawTid;
      const mappedParent = rawEntry.parentId ? (taskIdRemap[rawEntry.parentId] ?? rawEntry.parentId) : rawEntry.parentId;
      const mappedOrigin = rawEntry.fanOutOrigin
        ? {
            ...rawEntry.fanOutOrigin,
            sourceTaskId: taskIdRemap[rawEntry.fanOutOrigin.sourceTaskId] ?? rawEntry.fanOutOrigin.sourceTaskId,
          }
        : rawEntry.fanOutOrigin;
      const entry: BundleTaskMetaEntry = {
        ...rawEntry,
        ...(mappedParent !== undefined ? { parentId: mappedParent } : {}),
        ...(mappedOrigin !== undefined ? { fanOutOrigin: mappedOrigin } : {}),
      };
      const cur = existingTaskMeta[tid];
      if (!cur) {
        taskMetaToMerge[tid] = entry;
      } else if (isConverge) {
        const entryNewer = parseMs(entry.updatedAt) > parseMs(cur.updatedAt);
        if ((updatedTaskSet.has(tid) || entryNewer) && !taskMetaEqual(cur, entry)) {
          taskMetaToMerge[tid] = entry;
        }
      }
    }
  }

  const preview: WorkspaceImportPreview = {
    materials: { added: materialsToInsert.length, updated: matUpdated, deleted: matDeleted, skipped: matSkipped, renamed: matRenamed },
    foldersAdded: foldersToAdd.length,
    playbooks: { added: playbooksToInsert.length, updated: pbUpdated, deleted: pbDeleted, skipped: pbSkipped, renamed: pbRenamed },
    skills: { added: skillsToInsert.length, updated: skillUpdated, deleted: skillDeleted, skipped: skillSkipped, renamed: skillRenamed },
    memories: { added: memoriesToInsert.length, updated: memUpdated, deleted: memDeleted, skipped: memSkipped, renamed: 0 },
    tasks: { added: tasksToInsert.length, updated: taskUpdated, deleted: taskDeleted, skipped: taskSkipped, renamed: 0 },
    results: { added: resultsToInsert.length, updated: 0, deleted: 0, skipped: resultSkipped, renamed: 0 },
    conflicts: { added: conflictsToAdd.length, updated: conflictUpdated, deleted: 0, skipped: conflictSkipped, renamed: 0 },
    totalAdded:
      materialsToInsert.length
      + playbooksToInsert.length
      + skillsToInsert.length
      + memoriesToInsert.length
      + tasksToInsert.length
      + resultsToInsert.length
      + conflictsToAdd.length,
    totalUpdated: matUpdated + pbUpdated + skillUpdated + memUpdated + taskUpdated + conflictUpdated,
    totalDeleted: matDeleted + pbDeleted + skillDeleted + memDeleted + taskDeleted,
    totalSkipped: matSkipped + pbSkipped + skillSkipped + memSkipped + taskSkipped + resultSkipped + conflictSkipped,
  };

  return {
    preview,
    foldersToAdd,
    materialsToInsert,
    materialsToUpdate,
    playbooksToInsert,
    playbooksToUpdate,
    playbookIdsToDelete,
    skillsToInsert,
    skillsToUpdate,
    skillIdsToDelete,
    memoriesToInsert,
    memoriesToUpdate,
    memoryIdsToDelete,
    tasksToInsert,
    tasksToUpdate,
    taskIdsToDelete,
    taskIdRemap,
    resultsToInsert,
    conflictsToAdd,
    conflictsToUpdate,
    conflictMutedPairsToAdd,
    dupOkToAdd,
    taskMetaToMerge,
    tombstonesMerged,
  };
}

export function buildWorkspaceBundleZip(bundle: WorkspaceBundle): Uint8Array {
  const valid = workspaceBundleSchema.parse(bundle);
  const files: Record<string, Uint8Array> = {
    [WORKSPACE_BUNDLE_JSON_PATH]: strToU8(JSON.stringify(valid, null, 2)),
  };
  // 顺带放一份人类可读的 knowledge/ Markdown 镜像（仅活跃资料），方便直接解压浏览
  const planned = planMirrorFiles(valid.materials as BackupMaterialItem[], valid.folders, valid.exportedAt);
  for (const f of planned.files) {
    files[`knowledge/${f.relPath}`] = strToU8(f.content);
  }
  return zipSync(files, { level: 6 });
}

export function parseWorkspaceBundleZip(zipBytes: Uint8Array): WorkspaceBundle {
  if (!zipBytes.byteLength) throw new Error('压缩包为空');
  if (zipBytes.byteLength > WORKSPACE_BUNDLE_MAX_BYTES) {
    throw new Error('压缩包超过 150 MB 上限');
  }
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zipBytes);
  } catch {
    throw new Error('无法解压该文件，请确认选择的是有效的 .xiansuo.zip 整库包');
  }
  const raw = entries[WORKSPACE_BUNDLE_JSON_PATH];
  if (!raw) {
    throw new Error('压缩包内缺少 .xiansuo/workspace-bundle.json（如需导入旧版纯知识库 ZIP，请去「知识库」板块导入）');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(strFromU8(raw));
  } catch {
    throw new Error('整库包索引 JSON 损坏，无法导入');
  }
  return workspaceBundleSchema.parse(parsed);
}

function emptyBundleChunk(base: WorkspaceBundle): WorkspaceBundle {
  return {
    version: base.version,
    exportedAt: base.exportedAt,
    sourceEdition: base.sourceEdition,
    deviceLabel: base.deviceLabel,
    folders: [],
    materials: [],
    trashedMaterials: [],
    playbooks: [],
    skills: [],
    memories: [],
    tasks: [],
    results: [],
    conflicts: [],
    conflictMutedPairs: [],
    dupOk: [],
    taskMeta: {},
    tombstones: [],
  };
}

// 按依赖顺序（目录/墓碑/冲突 -> SOP -> Skill -> 活跃与回收站资料 -> 偏好 -> 任务 -> 排期元数据 -> 成果）切分为安全小批次。
export function splitWorkspaceBundleIntoChunks(
  bundle: WorkspaceBundle,
  maxChunkBytes = DEFAULT_SYNC_CHUNK_BYTES,
): WorkspaceBundle[] {
  const budget = Math.max(4096, Math.floor(maxChunkBytes));
  if (strToU8(JSON.stringify(bundle)).byteLength <= budget) return [bundle];

  const baseBytes = strToU8(JSON.stringify(emptyBundleChunk(bundle))).byteLength;
  const chunks: WorkspaceBundle[] = [];
  let current = emptyBundleChunk(bundle);
  let currentBytes = baseBytes;
  let currentCount = 0;

  const flush = () => {
    if (currentCount > 0) {
      chunks.push(current);
      current = emptyBundleChunk(bundle);
      currentBytes = baseBytes;
      currentCount = 0;
    }
  };

  const appendItems = <
    K extends
      | 'folders'
      | 'tombstones'
      | 'conflictMutedPairs'
      | 'dupOk'
      | 'conflicts'
      | 'playbooks'
      | 'skills'
      | 'materials'
      | 'trashedMaterials'
      | 'memories'
      | 'tasks'
      | 'results',
  >(
    key: K,
    items: WorkspaceBundle[K],
  ) => {
    for (const item of items) {
      const itemBytes = strToU8(JSON.stringify(item)).byteLength + 1;
      if (currentCount > 0 && currentBytes + itemBytes > budget) {
        flush();
      }
      (current[key] as unknown[]).push(item);
      currentBytes += itemBytes;
      currentCount += 1;
    }
  };

  appendItems('folders', bundle.folders);
  appendItems('tombstones', bundle.tombstones ?? []);
  appendItems('conflictMutedPairs', bundle.conflictMutedPairs ?? []);
  appendItems('dupOk', bundle.dupOk ?? []);
  appendItems('conflicts', bundle.conflicts);
  appendItems('playbooks', bundle.playbooks);
  appendItems('skills', bundle.skills);
  appendItems('materials', bundle.materials);
  appendItems('trashedMaterials', bundle.trashedMaterials ?? []);
  appendItems('memories', bundle.memories);
  appendItems('tasks', bundle.tasks);
  for (const [tid, meta] of Object.entries(bundle.taskMeta ?? {})) {
    const entryBytes = strToU8(JSON.stringify({ [tid]: meta })).byteLength + 1;
    if (currentCount > 0 && currentBytes + entryBytes > budget) flush();
    current.taskMeta[tid] = meta;
    currentBytes += entryBytes;
    currentCount += 1;
  }
  appendItems('results', bundle.results);
  flush();

  return chunks.length ? chunks : [emptyBundleChunk(bundle)];
}

export function mergeWorkspaceImportPreviews(list: WorkspaceImportPreview[]): WorkspaceImportPreview {
  const zero = (): CategoryMergeStats => ({ added: 0, updated: 0, deleted: 0, skipped: 0, renamed: 0 });
  const out: WorkspaceImportPreview = {
    materials: zero(),
    foldersAdded: 0,
    playbooks: zero(),
    skills: zero(),
    memories: zero(),
    tasks: zero(),
    results: zero(),
    conflicts: zero(),
    totalAdded: 0,
    totalUpdated: 0,
    totalDeleted: 0,
    totalSkipped: 0,
  };
  for (const p of list) {
    for (const k of ['materials', 'playbooks', 'skills', 'memories', 'tasks', 'results', 'conflicts'] as const) {
      out[k].added += p[k].added;
      out[k].updated += p[k].updated ?? 0;
      out[k].deleted += p[k].deleted ?? 0;
      out[k].skipped += p[k].skipped;
      out[k].renamed += p[k].renamed;
    }
    out.foldersAdded += p.foldersAdded;
    out.totalAdded += p.totalAdded;
    out.totalUpdated += p.totalUpdated ?? 0;
    out.totalDeleted += p.totalDeleted ?? 0;
    out.totalSkipped += p.totalSkipped;
  }
  return out;
}
