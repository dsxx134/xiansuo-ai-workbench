// 全工作台快照包（Workspace Bundle）纯规则编排入口：
// 覆盖 6 类核心业务资产（知识库/目录、SOP 与版本历史、账号 Skills、写作偏好与调优、非示例任务与成果、知识冲突裁决）与删除墓碑，
// 严格排除 API Key、登录会话、设备密钥与临时缓存；
// 支持离线 .xiansuo.zip 的保守只增不删模式（append_only）与云端双向状态收敛模式（converge）。
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { planMirrorFiles, type BackupMaterialItem } from './kb-backup';
import {
  bundlePrimaryEngineSchema,
  exportPrimaryEngineForBundle,
  planPrimaryEngineMerge,
  resolveSyncedPrimaryEngine,
  type BundlePrimaryEngine,
} from './bundle-planners';
import {
  isSyncRedirectUri,
  parseManualCloudSyncCallback,
} from './oauth-callback';
import { planAllSyncEntities } from './sync/registry';
import {
  DEFAULT_SYNC_CHUNK_BYTES,
  MEMORY_SOURCE_ALLOWLIST,
  SyncConflictError,
  WORKSPACE_BUNDLE_JSON_PATH,
  WORKSPACE_BUNDLE_MAX_BYTES,
  bundleMaterialSchema,
  bundleMemorySchema,
  bundlePlaybookSchema,
  bundlePlaybookVersionSchema,
  bundleResultSchema,
  bundleSkillSchema,
  bundleTaskMetaEntrySchema,
  bundleTaskSchema,
  conflictKey,
  playbookStepsFingerprint,
  resultIdentityFingerprint,
  sanitizeMemorySource,
  taskIdentityFingerprint,
  workspaceBundleSchema,
  type BundleMaterial,
  type BundleMemory,
  type BundlePlaybook,
  type BundlePlaybookVersion,
  type BundleResult,
  type BundleSkill,
  type BundleTask,
  type BundleTaskMetaEntry,
  type CategoryMergeStats,
  type ExistingMaterialRef,
  type ExistingMemoryRef,
  type ExistingPlaybookRef,
  type ExistingSkillRef,
  type ExistingTaskRef,
  type ExistingWorkspaceState,
  type MaterialUpdatePlan,
  type MemoryTarget,
  type MemoryUpdatePlan,
  type PlanImportOptions,
  type PlannedWorkspaceImport,
  type PlaybookUpdatePlan,
  type SkillUpdatePlan,
  type SyncMode,
  type TaskUpdatePlan,
  type WorkspaceBundle,
  type WorkspaceImportPreview,
} from './sync/types';

export {
  bundlePrimaryEngineSchema,
  exportPrimaryEngineForBundle,
  planPrimaryEngineMerge,
  resolveSyncedPrimaryEngine,
  type BundlePrimaryEngine,
};

export {
  isSyncRedirectUri,
  parseManualCloudSyncCallback,
};

export {
  DEFAULT_SYNC_CHUNK_BYTES,
  MEMORY_SOURCE_ALLOWLIST,
  SyncConflictError,
  WORKSPACE_BUNDLE_JSON_PATH,
  WORKSPACE_BUNDLE_MAX_BYTES,
  bundleMaterialSchema,
  bundleMemorySchema,
  bundlePlaybookSchema,
  bundlePlaybookVersionSchema,
  bundleResultSchema,
  bundleSkillSchema,
  bundleTaskMetaEntrySchema,
  bundleTaskSchema,
  conflictKey,
  playbookStepsFingerprint,
  resultIdentityFingerprint,
  sanitizeMemorySource,
  taskIdentityFingerprint,
  workspaceBundleSchema,
  type BundleMaterial,
  type BundleMemory,
  type BundlePlaybook,
  type BundlePlaybookVersion,
  type BundleResult,
  type BundleSkill,
  type BundleTask,
  type BundleTaskMetaEntry,
  type CategoryMergeStats,
  type ExistingMaterialRef,
  type ExistingMemoryRef,
  type ExistingPlaybookRef,
  type ExistingSkillRef,
  type ExistingTaskRef,
  type ExistingWorkspaceState,
  type MaterialUpdatePlan,
  type MemoryTarget,
  type MemoryUpdatePlan,
  type PlanImportOptions,
  type PlannedWorkspaceImport,
  type PlaybookUpdatePlan,
  type SkillUpdatePlan,
  type SyncMode,
  type TaskUpdatePlan,
  type WorkspaceBundle,
  type WorkspaceImportPreview,
};

export function countPreviewChanges(p: WorkspaceImportPreview | null | undefined): number {
  if (!p) return 0;
  return (p.totalAdded ?? 0) + (p.totalUpdated ?? 0) + (p.totalDeleted ?? 0) + (p.foldersAdded ?? 0);
}

export function planWorkspaceBundleImport(
  incoming: WorkspaceBundle,
  existing: ExistingWorkspaceState,
  opts: PlanImportOptions = {},
): PlannedWorkspaceImport {
  return planAllSyncEntities(existing, incoming, opts);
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

// 按依赖顺序（目录/冲突 -> Skill -> SOP -> 活跃与回收站资料 -> 偏好 -> 任务(含对应 taskMeta) -> 成果 -> 剩余孤儿 taskMeta 与删除墓碑）切分为安全小批次：
// 1. 确保 SOP 内的步骤 Skill 引用在多批次同步时永远能先找到已入库的 Skill；
// 2. 每个任务的 taskMeta 与该任务同片发送，确保 taskIdRemap / updatedTaskIds 在跨分片时连贯；
// 3. 删除墓碑统一置于最终分片（全部实体分片之后），防止第 1 批墓碑误删第 2+ 批才到达的新建/更新实体。
export function splitWorkspaceBundleIntoChunks(
  bundle: WorkspaceBundle,
  maxChunkBytes = DEFAULT_SYNC_CHUNK_BYTES,
): WorkspaceBundle[] {
  const budget = Math.max(4096, Math.floor(maxChunkBytes));
  if (strToU8(JSON.stringify(bundle)).byteLength <= budget) return [bundle];

  const baseBytes = strToU8(JSON.stringify(emptyBundleChunk(bundle))).byteLength;
  const chunks: WorkspaceBundle[] = [];
  let current = emptyBundleChunk(bundle);
  if (bundle.primaryEngine) {
    current.primaryEngine = bundle.primaryEngine;
  }
  let currentBytes = baseBytes;
  let currentCount = bundle.primaryEngine ? 1 : 0;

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
      | 'skills'
      | 'playbooks'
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
  appendItems('conflictMutedPairs', bundle.conflictMutedPairs ?? []);
  appendItems('dupOk', bundle.dupOk ?? []);
  appendItems('conflicts', bundle.conflicts);
  appendItems('skills', bundle.skills);
  appendItems('playbooks', bundle.playbooks);
  appendItems('materials', bundle.materials);
  appendItems('trashedMaterials', bundle.trashedMaterials ?? []);
  appendItems('memories', bundle.memories);

  const allTaskMeta = bundle.taskMeta ?? {};
  const attachedTaskMetaKeys = new Set<string>();
  for (const t of bundle.tasks) {
    const meta =
      t.id && Object.prototype.hasOwnProperty.call(allTaskMeta, t.id)
        ? allTaskMeta[t.id]
        : undefined;
    const taskBytes = strToU8(JSON.stringify(t)).byteLength + 1;
    const metaBytes = meta ? strToU8(JSON.stringify({ [t.id]: meta })).byteLength + 1 : 0;
    if (currentCount > 0 && currentBytes + taskBytes + metaBytes > budget) {
      flush();
    }
    current.tasks.push(t);
    currentBytes += taskBytes;
    currentCount += 1;
    if (meta) {
      current.taskMeta[t.id] = meta;
      attachedTaskMetaKeys.add(t.id);
      currentBytes += metaBytes;
      currentCount += 1;
    }
  }

  appendItems('results', bundle.results);

  const orphanTaskMeta = Object.entries(allTaskMeta).filter(([tid]) => !attachedTaskMetaKeys.has(tid));
  const tombstones = bundle.tombstones ?? [];
  if (orphanTaskMeta.length > 0 || tombstones.length > 0) {
    const tailBytes =
      orphanTaskMeta.reduce((acc, [tid, meta]) => acc + strToU8(JSON.stringify({ [tid]: meta })).byteLength + 1, 0)
      + tombstones.reduce((acc, item) => acc + strToU8(JSON.stringify(item)).byteLength + 1, 0);
    if (currentCount > 0 && currentBytes + tailBytes > budget) {
      flush();
    }
    for (const [tid, meta] of orphanTaskMeta) {
      const entryBytes = strToU8(JSON.stringify({ [tid]: meta })).byteLength + 1;
      if (currentCount > 0 && currentBytes + entryBytes > budget) flush();
      current.taskMeta[tid] = meta;
      currentBytes += entryBytes;
      currentCount += 1;
    }
    if (tombstones.length > 0) {
      const tombBytes = tombstones.reduce((acc, item) => acc + strToU8(JSON.stringify(item)).byteLength + 1, 0);
      if (currentCount > 0 && currentBytes + tombBytes > budget) {
        flush();
      }
      appendItems('tombstones', tombstones);
    }
  }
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
