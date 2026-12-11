// 工作台快照包（Workspace Bundle）同步实体类型、Zod Schema、冲突错误与 SyncEntityAdapter 接口契约。
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database, Json } from '@/integrations/supabase/types';
import {
  bundlePrimaryEngineSchema,
  type BundlePrimaryEngine,
} from '../bundle-planners';
import {
  BACKUP_MAX_ZIP_BYTES,
  backupItemSchema,
  contentFingerprint,
  type BackupKind,
  type ExistingBackupRef,
} from '../kb-backup';
import { conflictSchema, type Conflict } from '../knowledge-conflict';
import type { KbSettings } from '../settings-shape';
import { skillRefKey } from '../skills';
import { stepSkillsOf } from '../sop-skill';
import {
  SYNC_TOMBSTONE_LIMIT,
  syncTombstoneSchema,
  type SyncTombstone,
} from '../sync-tombstones';
import { WORKFLOW_STATUSES } from '../task-tree';
import { stepSchema, upgradeState, type WorkflowStep } from '../workbench-engine';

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

export class SyncConflictError extends Error {
  readonly status = 409;
  readonly code = 'SYNC_CONFLICT';
  readonly entity: 'playbook' | 'task';
  readonly entityId: string;

  constructor(entity: 'playbook' | 'task', entityId: string, message?: string) {
    super(
      message ??
        (entity === 'playbook'
          ? '做法已在其他页面变化，请刷新后重试同步'
          : '这件事已在其他页面变化，请刷新后重试同步'),
    );
    this.name = 'SyncConflictError';
    this.entity = entity;
    this.entityId = entityId;
  }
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

export type MemoryTarget = 'preference' | 'sop' | 'knowledge' | 'skill';

// 与数据库 workbench_memories_source_check 约束保持严格一致，绝不落库 'sync' 等非法值（防 23514）
export const MEMORY_SOURCE_ALLOWLIST = new Set([
  'ai_weekly',
  'manual',
  'task_tune',
  'chat',
  'task_step',
]);

export function sanitizeMemorySource(raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  return MEMORY_SOURCE_ALLOWLIST.has(trimmed) ? trimmed : 'manual';
}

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
  step_id: z.string().max(120).default(''),
  step_title: z.string().max(120).default(''),
  target_ref: z.string().max(200).default(''),
  source: z.string().max(40).default('manual').transform((s) => sanitizeMemorySource(s)),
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
  step_id: z.string().max(120).default(''),
  material_id: z.string().max(80).nullable().default(null),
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
  primaryEngine: bundlePrimaryEngineSchema.optional(),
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
  step_id?: string | null;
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
  primaryEngine?: BundlePrimaryEngine;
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
  target: MemoryTarget;
  category: string;
  playbook_title: string;
  step_id: string | null;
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
  primaryEngineToApply: BundlePrimaryEngine | null;
}

export interface LoadedMaterialRow {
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
}

export interface LoadedWorkspaceSnapshot {
  kb: KbSettings;
  allMaterials: LoadedMaterialRow[];
  rawMaterials: LoadedMaterialRow[];
  trashedRawMaterials: LoadedMaterialRow[];
  playbooks: BundlePlaybook[];
  skills: BundleSkill[];
  memories: BundleMemory[];
  tasks: BundleTask[];
  results: BundleResult[];
  existing: ExistingWorkspaceState;
  pbTitleById: Map<string, string>;
  taskTitleById: Map<string, string>;
}

export type SyncEntityKind =
  | 'materials'
  | 'skills'
  | 'playbooks'
  | 'memories'
  | 'tasks'
  | 'results'
  | 'kb_slices';

export interface SyncPlanContext {
  mode: SyncMode;
  isConverge: boolean;
  syncSince: string | null;
  now: string;
  existingTombstones: SyncTombstone[];
  incomingTombstones: SyncTombstone[];
  tombstonesMerged: SyncTombstone[];
  taskIdRemap: Record<string, string>;
  updatedTaskIds: Set<string>;
}

export type KbMutateFn = <T>(
  db: SupabaseClient<Database>,
  userId: string,
  mutator: (kb: KbSettings) => Promise<{ patch?: Partial<KbSettings>; result: T; touchUpdatedAt?: boolean }> | { patch?: Partial<KbSettings>; result: T; touchUpdatedAt?: boolean },
) => Promise<T>;

export interface SyncApplyContext {
  db: SupabaseClient<Database>;
  userId: string;
  bundle: WorkspaceBundle;
  loaded: LoadedWorkspaceSnapshot;
  mutateKb: KbMutateFn;
  takenPaths: Set<string>;
  materialIdByOldId: Map<string, string>;
  knownMaterialIds: Set<string>;
  skillIdByOldId: Map<string, string>;
  skillIdByNormName: Map<string, string>;
  pbIdByOldId: Map<string, string>;
  pbIdByNormTitle: Map<string, string>;
  taskIdByOldId: Map<string, string>;
  taskIdByNormTitle: Map<string, string>;
  settingsDirty: boolean;
}

export interface SyncEntityAdapter<TRecord, TPlan> {
  readonly kind: SyncEntityKind;
  exportRecords(snapshot: LoadedWorkspaceSnapshot): TRecord;
  planDiff(local: ExistingWorkspaceState, remote: WorkspaceBundle, ctx: SyncPlanContext): TPlan;
  applyPlan(ctx: SyncApplyContext, plan: TPlan): Promise<void>;
}

// 跨适配器共用的纯辅助函数
export const normSyncKey = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();
export const isStructuredSourceKey = (source: string): boolean => /^(feishu|tmeet|getnote):/i.test(source.trim());
export const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
export const asKind = (k: string): BackupKind => (k === 'business' || k === 'client' ? k : 'knowledge');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s?: string | null): s is string => Boolean(s && UUID_RE.test(s.trim()));

export function parseMs(iso?: string | null): number {
  if (!iso) return 0;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : 0;
}

export function isTrueConcurrentEdit(
  existingAt?: string | null,
  incomingAt?: string | null,
  syncSince?: string | null,
): boolean {
  const since = parseMs(syncSince);
  if (since <= 0) return false;
  return parseMs(existingAt) > since && parseMs(incomingAt) > since;
}

export function uniqueCopyTitle(base: string, existingSet: Set<string>, suffix = '（同步副本）'): string {
  let candidate = `${base.slice(0, 140)}${suffix}`;
  let idx = 2;
  while (existingSet.has(normSyncKey(candidate))) {
    candidate = `${base.slice(0, 134)}${suffix}${idx}`;
    idx += 1;
  }
  existingSet.add(normSyncKey(candidate));
  return candidate;
}

export function playbookStepsFingerprint(
  steps: (Pick<WorkflowStep, 'title'> & Partial<Pick<WorkflowStep, 'detail' | 'skill' | 'skills' | 'fanOut'>>)[],
): string {
  return contentFingerprint(
    steps
      .map((s) => {
        const sk = stepSkillsOf(s).map(skillRefKey).join(',');
        const fo = s.fanOut?.enabled
          ? `${s.fanOut.targetMode}:${s.fanOut.targetPlaybookTitle}:${s.fanOut.targetSkills.map(skillRefKey).join(',')}:${s.fanOut.extractSchedule ? 1 : 0}`
          : '';
        return `${s.title.trim()}|${(s.detail ?? '').trim()}|${sk}|${fo}`;
      })
      .join('\n'),
  );
}

export function taskIdentityFingerprint(title: string, state: unknown): string {
  const st = upgradeState(state);
  return contentFingerprint(`${normSyncKey(title)}|${normSyncKey(st.input || title)}|${st.steps.length}`);
}

export function resultIdentityFingerprint(title: string, content: string): string {
  return contentFingerprint(`${normSyncKey(title)}|${content.trim()}`);
}

export function conflictKey(c: Pick<Conflict, 'a' | 'b'>): string {
  const left = `${normSyncKey(c.a.title)}|${normSyncKey(c.a.quote)}`;
  const right = `${normSyncKey(c.b.title)}|${normSyncKey(c.b.quote)}`;
  return left <= right ? `${left}::${right}` : `${right}::${left}`;
}
