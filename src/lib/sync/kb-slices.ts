// workbench_settings.kb 切片同步适配器：目录、知识冲突裁决、去重忽略名单、排期元数据（taskMeta）、墓碑与 primaryEngine。
import {
  exportPrimaryEngineForBundle,
  planPrimaryEngineMerge,
  resolveSyncedPrimaryEngine,
  type BundlePrimaryEngine,
} from '../bundle-planners';
import { cleanCategory } from '../knowledge';
import type { Conflict } from '../knowledge-conflict';
import { mergeSyncTombstones, type SyncTombstone } from '../sync-tombstones';
import {
  conflictKey,
  parseMs,
  type BundleTaskMetaEntry,
  type CategoryMergeStats,
  type ExistingWorkspaceState,
  type LoadedWorkspaceSnapshot,
  type SyncApplyContext,
  type SyncEntityAdapter,
  type SyncPlanContext,
  type WorkspaceBundle,
} from './types';

export interface KbSlicesRecordSet {
  folders: string[];
  conflicts: Conflict[];
  conflictMutedPairs: string[];
  dupOk: string[];
  taskMeta: Record<string, BundleTaskMetaEntry>;
  tombstones: SyncTombstone[];
  primaryEngine: BundlePrimaryEngine;
}

export interface KbSlicesPlan {
  foldersToAdd: string[];
  conflictsToAdd: Conflict[];
  conflictsToUpdate: Conflict[];
  conflictMutedPairsToAdd: string[];
  dupOkToAdd: string[];
  taskMetaToMerge: Record<string, BundleTaskMetaEntry>;
  tombstonesMerged: SyncTombstone[];
  primaryEngineToApply: BundlePrimaryEngine | null;
  conflictStats: CategoryMergeStats;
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

export const kbSlicesAdapter: SyncEntityAdapter<KbSlicesRecordSet, KbSlicesPlan> = {
  kind: 'kb_slices',

  exportRecords(snapshot: LoadedWorkspaceSnapshot): KbSlicesRecordSet {
    return {
      folders: snapshot.kb.folders,
      conflicts: snapshot.kb.conflicts,
      conflictMutedPairs: snapshot.kb.conflictMutedPairs,
      dupOk: snapshot.kb.dupOk,
      taskMeta: snapshot.kb.taskMeta,
      tombstones: snapshot.kb.syncTombstones,
      primaryEngine: exportPrimaryEngineForBundle(snapshot.kb.bridge.primaryEngine, snapshot.kb.bridge.devices),
    };
  },

  planDiff(local: ExistingWorkspaceState, remote: WorkspaceBundle, ctx: SyncPlanContext): KbSlicesPlan {
    // 目录新增
    const existingFolders = new Set(local.folders.map((f) => cleanCategory(f)).filter(Boolean));
    const foldersToAdd: string[] = [];
    for (const f of remote.folders) {
      const clean = cleanCategory(f);
      if (clean && !existingFolders.has(clean)) {
        existingFolders.add(clean);
        foldersToAdd.push(clean);
      }
    }

    // 知识冲突裁决（单调收敛：open < resolved | ignored）
    const conflictByKey = new Map(local.conflicts.map((c) => [conflictKey(c), c]));
    const conflictsToAdd: Conflict[] = [];
    const conflictsToUpdate: Conflict[] = [];
    let skipped = 0;
    let updated = 0;

    for (const c of remote.conflicts) {
      const k = conflictKey(c);
      const ex = conflictByKey.get(k);
      if (!ex) {
        conflictByKey.set(k, c);
        conflictsToAdd.push(c);
        continue;
      }
      if (!ctx.isConverge) {
        skipped += 1;
        continue;
      }
      const exOpen = ex.status === 'open';
      const incOpen = c.status === 'open';
      const shouldUpdate =
        (exOpen && !incOpen)
        || (!exOpen && !incOpen && (c.status !== ex.status || c.keep !== ex.keep || c.note !== ex.note) && parseMs(c.at) > parseMs(ex.at));
      if (shouldUpdate) {
        const merged: Conflict = { ...ex, status: c.status, keep: c.keep, note: c.note, at: c.at || ctx.now };
        conflictByKey.set(k, merged);
        conflictsToUpdate.push(merged);
        updated += 1;
      } else {
        skipped += 1;
      }
    }

    const existingMuted = new Set(local.conflictMutedPairs ?? []);
    const conflictMutedPairsToAdd = (remote.conflictMutedPairs ?? []).filter((p) => p && !existingMuted.has(p));

    const existingDupOk = new Set(local.dupOk ?? []);
    const dupOkToAdd = (remote.dupOk ?? []).filter((p) => p && !existingDupOk.has(p));

    const existingTaskMeta = local.taskMeta ?? {};
    const taskMetaToMerge: Record<string, BundleTaskMetaEntry> = {};
    if (remote.taskMeta) {
      for (const [rawTid, rawEntry] of Object.entries(remote.taskMeta)) {
        const tid = ctx.taskIdRemap[rawTid] ?? rawTid;
        const mappedParent = rawEntry.parentId
          ? (ctx.taskIdRemap[rawEntry.parentId] ?? rawEntry.parentId)
          : rawEntry.parentId;
        const mappedOrigin = rawEntry.fanOutOrigin
          ? {
              ...rawEntry.fanOutOrigin,
              sourceTaskId: ctx.taskIdRemap[rawEntry.fanOutOrigin.sourceTaskId] ?? rawEntry.fanOutOrigin.sourceTaskId,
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
        } else if (ctx.isConverge) {
          const entryNewer = parseMs(entry.updatedAt) > parseMs(cur.updatedAt);
          if ((ctx.updatedTaskIds.has(tid) || entryNewer) && !taskMetaEqual(cur, entry)) {
            taskMetaToMerge[tid] = entry;
          }
        }
      }
    }

    const primaryEngineToApply = planPrimaryEngineMerge(
      remote.primaryEngine,
      local.primaryEngine,
      ctx.isConverge ? 'converge' : 'append_only',
    );

    return {
      foldersToAdd,
      conflictsToAdd,
      conflictsToUpdate,
      conflictMutedPairsToAdd,
      dupOkToAdd,
      taskMetaToMerge,
      tombstonesMerged: ctx.tombstonesMerged,
      primaryEngineToApply,
      conflictStats: {
        added: conflictsToAdd.length,
        updated,
        deleted: 0,
        skipped,
        renamed: 0,
      },
    };
  },

  async applyPlan(ctx: SyncApplyContext, plan: KbSlicesPlan): Promise<void> {
    const { db, userId, loaded } = ctx;
    const remappedTaskMeta: Record<string, BundleTaskMetaEntry> = {};
    for (const [rawId, meta] of Object.entries(plan.taskMetaToMerge)) {
      const tid = ctx.taskIdByOldId.get(rawId) ?? rawId;
      const mappedParent = meta.parentId ? (ctx.taskIdByOldId.get(meta.parentId) ?? meta.parentId) : meta.parentId;
      const mappedOrigin = meta.fanOutOrigin
        ? {
            ...meta.fanOutOrigin,
            sourceTaskId: ctx.taskIdByOldId.get(meta.fanOutOrigin.sourceTaskId) ?? meta.fanOutOrigin.sourceTaskId,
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
      || tombstonesChanged
      || Boolean(plan.primaryEngineToApply);

    ctx.settingsDirty = ctx.settingsDirty || settingsDirty;
    if (!settingsDirty) return;

    await ctx.mutateKb(db, userId, (freshKb) => {
      const nextFolders = [...new Set([...freshKb.folders, ...plan.foldersToAdd])].slice(0, 300);
      const updateByKey = new Map(plan.conflictsToUpdate.map((c) => [conflictKey(c), c]));
      const updatedConflicts = freshKb.conflicts.map((c) => updateByKey.get(conflictKey(c)) ?? c);
      const existingConflictKeys = new Set(updatedConflicts.map(conflictKey));
      const newConflicts = plan.conflictsToAdd.filter((c) => !existingConflictKeys.has(conflictKey(c)));
      const nextConflicts = [...updatedConflicts, ...newConflicts].slice(0, 200);
      const nextMuted = [...new Set([...freshKb.conflictMutedPairs, ...plan.conflictMutedPairsToAdd])].slice(0, 200);
      const nextDupOk = [...new Set([...freshKb.dupOk, ...plan.dupOkToAdd])].slice(0, 500);
      const nextTaskMeta = { ...freshKb.taskMeta, ...remappedTaskMeta };
      const nextTombstones = mergeSyncTombstones(freshKb.syncTombstones, plan.tombstonesMerged);
      const nextBridge = plan.primaryEngineToApply
        ? {
            ...freshKb.bridge,
            primaryEngine: resolveSyncedPrimaryEngine(
              plan.primaryEngineToApply,
              freshKb.bridge.primaryEngine,
              freshKb.bridge.devices,
            ),
          }
        : freshKb.bridge;
      return {
        patch: {
          folders: nextFolders,
          conflicts: nextConflicts,
          conflictMutedPairs: nextMuted,
          dupOk: nextDupOk,
          taskMeta: nextTaskMeta,
          syncTombstones: nextTombstones,
          ...(plan.primaryEngineToApply ? { bridge: nextBridge } : {}),
        },
        result: undefined,
        touchUpdatedAt: true,
      };
    });
  },
};
