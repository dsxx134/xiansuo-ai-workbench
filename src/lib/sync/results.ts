// 历史成果同步适配器：严格晚于 tasks 与 materials 适配器落库，保留 step_id 与已重映射的 task_id / material_id。
import {
  isUuid,
  normSyncKey,
  resultIdentityFingerprint,
  type BundleResult,
  type CategoryMergeStats,
  type ExistingWorkspaceState,
  type LoadedWorkspaceSnapshot,
  type SyncApplyContext,
  type SyncEntityAdapter,
  type SyncPlanContext,
  type WorkspaceBundle,
} from './types';

export interface ResultsPlan {
  resultsToInsert: BundleResult[];
  stats: CategoryMergeStats;
}

export const resultsAdapter: SyncEntityAdapter<BundleResult[], ResultsPlan> = {
  kind: 'results',

  exportRecords(snapshot: LoadedWorkspaceSnapshot): BundleResult[] {
    return snapshot.results;
  },

  planDiff(local: ExistingWorkspaceState, remote: WorkspaceBundle, _ctx: SyncPlanContext): ResultsPlan {
    const resultFps = new Set(local.results.map((r) => r.fingerprint));
    const resultsToInsert: BundleResult[] = [];
    let skipped = 0;

    for (const r of remote.results) {
      const fp = resultIdentityFingerprint(r.title, r.content);
      if (resultFps.has(fp)) {
        skipped += 1;
        continue;
      }
      resultFps.add(fp);
      resultsToInsert.push(r);
    }

    return {
      resultsToInsert,
      stats: {
        added: resultsToInsert.length,
        updated: 0,
        deleted: 0,
        skipped,
        renamed: 0,
      },
    };
  },

  async applyPlan(ctx: SyncApplyContext, plan: ResultsPlan): Promise<void> {
    if (!plan.resultsToInsert.length) return;
    const { db, userId, loaded } = ctx;
    const existingResultIds = new Set(loaded.results.map((r) => r.id));

    for (let i = 0; i < plan.resultsToInsert.length; i += 40) {
      const chunk = plan.resultsToInsert.slice(i, i + 40).map((r) => {
        const linkedTaskId =
          (r.task_id ? ctx.taskIdByOldId.get(r.task_id) : undefined)
          ?? (r.task_title ? ctx.taskIdByNormTitle.get(normSyncKey(r.task_title)) : undefined)
          ?? null;
        const keepId = isUuid(r.id) && !existingResultIds.has(r.id) ? r.id : undefined;
        if (keepId) existingResultIds.add(keepId);
        const mappedMatId = r.material_id ? ctx.materialIdByOldId.get(r.material_id) : undefined;
        const linkedMaterialId =
          mappedMatId ?? (r.material_id && ctx.knownMaterialIds.has(r.material_id) ? r.material_id : null);
        return {
          ...(keepId ? { id: keepId } : {}),
          owner_id: userId,
          task_id: linkedTaskId,
          step_id: r.step_id ?? '',
          material_id: linkedMaterialId,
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
  },
};
