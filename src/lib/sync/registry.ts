// 同步实体适配器注册表：严格保持跨实体依赖顺序（materials / skills -> playbooks -> memories -> tasks -> results -> kb_slices）。
import { mergeSyncTombstones } from '../sync-tombstones';
import { kbSlicesAdapter, type KbSlicesPlan } from './kb-slices';
import { materialsAdapter, type MaterialsPlan } from './materials';
import { memoriesAdapter, type MemoriesPlan } from './memories';
import { playbooksAdapter, type PlaybooksPlan } from './playbooks';
import { resultsAdapter, type ResultsPlan } from './results';
import { skillsAdapter, type SkillsPlan } from './skills';
import { tasksAdapter, type TasksPlan } from './tasks';
import type {
  ExistingWorkspaceState,
  LoadedWorkspaceSnapshot,
  PlanImportOptions,
  PlannedWorkspaceImport,
  SyncApplyContext,
  SyncEntityAdapter,
  SyncEntityKind,
  SyncMode,
  SyncPlanContext,
  WorkspaceBundle,
  WorkspaceImportPreview,
} from './types';

// 严格执行顺序：
// 1. materials（收集 materialIdByOldId 供 results 引用）
// 2. skills（收集 skillIdByOldId / skillIdByNormName 供 playbooks 步骤引用）
// 3. playbooks（收集 pbIdByOldId / pbIdByNormTitle 供 memories 与 tasks 引用）
// 4. memories（使用 pbIdByNormTitle）
// 5. tasks（使用 pbIdByNormTitle，收集 taskIdByOldId / taskIdByNormTitle 供 results 与 kb_slices 引用）
// 6. results（使用 taskId* 与 materialIdByOldId）
// 7. kb_slices（使用 taskIdByOldId 落库 taskMeta、文件夹、冲突裁决、墓碑与 primaryEngine）
export const SYNC_ENTITY_ADAPTERS = [
  materialsAdapter,
  skillsAdapter,
  playbooksAdapter,
  memoriesAdapter,
  tasksAdapter,
  resultsAdapter,
  kbSlicesAdapter,
] as const;

export const SYNC_ADAPTER_BY_KIND: Record<SyncEntityKind, SyncEntityAdapter<unknown, unknown>> = {
  materials: materialsAdapter as SyncEntityAdapter<unknown, unknown>,
  skills: skillsAdapter as SyncEntityAdapter<unknown, unknown>,
  playbooks: playbooksAdapter as SyncEntityAdapter<unknown, unknown>,
  memories: memoriesAdapter as SyncEntityAdapter<unknown, unknown>,
  tasks: tasksAdapter as SyncEntityAdapter<unknown, unknown>,
  results: resultsAdapter as SyncEntityAdapter<unknown, unknown>,
  kb_slices: kbSlicesAdapter as SyncEntityAdapter<unknown, unknown>,
};

export function getSyncAdapter(kind: SyncEntityKind): SyncEntityAdapter<unknown, unknown> {
  return SYNC_ADAPTER_BY_KIND[kind];
}

export function exportAllSyncEntities(snapshot: LoadedWorkspaceSnapshot) {
  const matSet = materialsAdapter.exportRecords(snapshot);
  const skills = skillsAdapter.exportRecords(snapshot);
  const playbooks = playbooksAdapter.exportRecords(snapshot);
  const memories = memoriesAdapter.exportRecords(snapshot);
  const tasks = tasksAdapter.exportRecords(snapshot);
  const results = resultsAdapter.exportRecords(snapshot);
  const kbSlices = kbSlicesAdapter.exportRecords(snapshot);
  return {
    folders: kbSlices.folders,
    materials: matSet.materials,
    trashedMaterials: matSet.trashedMaterials,
    playbooks,
    skills,
    memories,
    tasks,
    results,
    conflicts: kbSlices.conflicts,
    conflictMutedPairs: kbSlices.conflictMutedPairs,
    dupOk: kbSlices.dupOk,
    taskMeta: kbSlices.taskMeta,
    tombstones: kbSlices.tombstones,
    primaryEngine: kbSlices.primaryEngine,
  };
}

export function planAllSyncEntities(
  local: ExistingWorkspaceState,
  remote: WorkspaceBundle,
  opts: PlanImportOptions = {},
): PlannedWorkspaceImport {
  const mode: SyncMode = opts.mode ?? 'append_only';
  const syncSince = opts.syncSince ?? null;
  const now = opts.now ?? new Date().toISOString();
  const isConverge = mode === 'converge';

  const existingTombstones = local.tombstones ?? [];
  const incomingTombstones = remote.tombstones ?? [];
  const tombstonesMerged = isConverge
    ? mergeSyncTombstones(existingTombstones, incomingTombstones, now)
    : existingTombstones;

  const ctx: SyncPlanContext = {
    mode,
    isConverge,
    syncSince,
    now,
    existingTombstones,
    incomingTombstones,
    tombstonesMerged,
    taskIdRemap: {},
    updatedTaskIds: new Set<string>(),
  };

  const plansByKind = new Map<SyncEntityKind, unknown>();
  for (const adapter of SYNC_ENTITY_ADAPTERS) {
    plansByKind.set(adapter.kind, adapter.planDiff(local, remote, ctx));
  }

  const matPlan = plansByKind.get('materials') as MaterialsPlan;
  const skillPlan = plansByKind.get('skills') as SkillsPlan;
  const pbPlan = plansByKind.get('playbooks') as PlaybooksPlan;
  const memPlan = plansByKind.get('memories') as MemoriesPlan;
  const taskPlan = plansByKind.get('tasks') as TasksPlan;
  const resPlan = plansByKind.get('results') as ResultsPlan;
  const kbPlan = plansByKind.get('kb_slices') as KbSlicesPlan;

  const preview: WorkspaceImportPreview = {
    materials: matPlan.stats,
    foldersAdded: kbPlan.foldersToAdd.length,
    playbooks: pbPlan.stats,
    skills: skillPlan.stats,
    memories: memPlan.stats,
    tasks: taskPlan.stats,
    results: resPlan.stats,
    conflicts: kbPlan.conflictStats,
    totalAdded:
      matPlan.stats.added
      + pbPlan.stats.added
      + skillPlan.stats.added
      + memPlan.stats.added
      + taskPlan.stats.added
      + resPlan.stats.added
      + kbPlan.conflictStats.added,
    totalUpdated:
      matPlan.stats.updated
      + pbPlan.stats.updated
      + skillPlan.stats.updated
      + memPlan.stats.updated
      + taskPlan.stats.updated
      + kbPlan.conflictStats.updated,
    totalDeleted:
      matPlan.stats.deleted
      + pbPlan.stats.deleted
      + skillPlan.stats.deleted
      + memPlan.stats.deleted
      + taskPlan.stats.deleted,
    totalSkipped:
      matPlan.stats.skipped
      + pbPlan.stats.skipped
      + skillPlan.stats.skipped
      + memPlan.stats.skipped
      + taskPlan.stats.skipped
      + resPlan.stats.skipped
      + kbPlan.conflictStats.skipped,
  };

  return {
    preview,
    foldersToAdd: kbPlan.foldersToAdd,
    materialsToInsert: matPlan.materialsToInsert,
    materialsToUpdate: matPlan.materialsToUpdate,
    playbooksToInsert: pbPlan.playbooksToInsert,
    playbooksToUpdate: pbPlan.playbooksToUpdate,
    playbookIdsToDelete: pbPlan.playbookIdsToDelete,
    skillsToInsert: skillPlan.skillsToInsert,
    skillsToUpdate: skillPlan.skillsToUpdate,
    skillIdsToDelete: skillPlan.skillIdsToDelete,
    memoriesToInsert: memPlan.memoriesToInsert,
    memoriesToUpdate: memPlan.memoriesToUpdate,
    memoryIdsToDelete: memPlan.memoryIdsToDelete,
    tasksToInsert: taskPlan.tasksToInsert,
    tasksToUpdate: taskPlan.tasksToUpdate,
    taskIdsToDelete: taskPlan.taskIdsToDelete,
    taskIdRemap: taskPlan.taskIdRemap,
    resultsToInsert: resPlan.resultsToInsert,
    conflictsToAdd: kbPlan.conflictsToAdd,
    conflictsToUpdate: kbPlan.conflictsToUpdate,
    conflictMutedPairsToAdd: kbPlan.conflictMutedPairsToAdd,
    dupOkToAdd: kbPlan.dupOkToAdd,
    taskMetaToMerge: kbPlan.taskMetaToMerge,
    tombstonesMerged: kbPlan.tombstonesMerged,
    primaryEngineToApply: kbPlan.primaryEngineToApply,
  };
}

export async function applyAllSyncEntities(
  ctx: SyncApplyContext,
  plan: PlannedWorkspaceImport,
): Promise<void> {
  const zeroStats = { added: 0, updated: 0, deleted: 0, skipped: 0, renamed: 0 };
  const plansByKind: Record<SyncEntityKind, unknown> = {
    materials: {
      materialsToInsert: plan.materialsToInsert,
      materialsToUpdate: plan.materialsToUpdate,
      stats: plan.preview.materials,
    } satisfies MaterialsPlan,
    skills: {
      skillsToInsert: plan.skillsToInsert,
      skillsToUpdate: plan.skillsToUpdate,
      skillIdsToDelete: plan.skillIdsToDelete,
      stats: plan.preview.skills,
    } satisfies SkillsPlan,
    playbooks: {
      playbooksToInsert: plan.playbooksToInsert,
      playbooksToUpdate: plan.playbooksToUpdate,
      playbookIdsToDelete: plan.playbookIdsToDelete,
      stats: plan.preview.playbooks,
    } satisfies PlaybooksPlan,
    memories: {
      memoriesToInsert: plan.memoriesToInsert,
      memoriesToUpdate: plan.memoriesToUpdate,
      memoryIdsToDelete: plan.memoryIdsToDelete,
      stats: plan.preview.memories,
    } satisfies MemoriesPlan,
    tasks: {
      tasksToInsert: plan.tasksToInsert,
      tasksToUpdate: plan.tasksToUpdate,
      taskIdsToDelete: plan.taskIdsToDelete,
      taskIdRemap: plan.taskIdRemap,
      stats: plan.preview.tasks,
    } satisfies TasksPlan,
    results: {
      resultsToInsert: plan.resultsToInsert,
      stats: plan.preview.results,
    } satisfies ResultsPlan,
    kb_slices: {
      foldersToAdd: plan.foldersToAdd,
      conflictsToAdd: plan.conflictsToAdd,
      conflictsToUpdate: plan.conflictsToUpdate,
      conflictMutedPairsToAdd: plan.conflictMutedPairsToAdd,
      dupOkToAdd: plan.dupOkToAdd,
      taskMetaToMerge: plan.taskMetaToMerge,
      tombstonesMerged: plan.tombstonesMerged,
      primaryEngineToApply: plan.primaryEngineToApply,
      conflictStats: plan.preview.conflicts ?? zeroStats,
    } satisfies KbSlicesPlan,
  };

  for (const adapter of SYNC_ENTITY_ADAPTERS) {
    const typedAdapter = adapter as SyncEntityAdapter<unknown, unknown>;
    await typedAdapter.applyPlan(ctx, plansByKind[adapter.kind]);
  }
}
