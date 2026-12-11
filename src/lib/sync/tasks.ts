// 非示例任务同步适配器：依赖 playbooks 适配器填充 pbIdByNormTitle；更新任务时强制带 revision 乐观锁 + .select('id') 校验。
import { findMatchingTombstone } from '../sync-tombstones';
import { upgradeState } from '../workbench-engine';
import {
  SyncConflictError,
  asJson,
  isUuid,
  normSyncKey,
  parseMs,
  taskIdentityFingerprint,
  type BundleTask,
  type CategoryMergeStats,
  type ExistingTaskRef,
  type ExistingWorkspaceState,
  type LoadedWorkspaceSnapshot,
  type SyncApplyContext,
  type SyncEntityAdapter,
  type SyncPlanContext,
  type TaskUpdatePlan,
  type WorkspaceBundle,
} from './types';

export interface TasksPlan {
  tasksToInsert: BundleTask[];
  tasksToUpdate: TaskUpdatePlan[];
  taskIdsToDelete: string[];
  taskIdRemap: Record<string, string>;
  stats: CategoryMergeStats;
}

export const tasksAdapter: SyncEntityAdapter<BundleTask[], TasksPlan> = {
  kind: 'tasks',

  exportRecords(snapshot: LoadedWorkspaceSnapshot): BundleTask[] {
    return snapshot.tasks;
  },

  planDiff(local: ExistingWorkspaceState, remote: WorkspaceBundle, ctx: SyncPlanContext): TasksPlan {
    const tasksToInsert: BundleTask[] = [];
    const tasksToUpdate: TaskUpdatePlan[] = [];
    const taskIdsToDelete: string[] = [];
    const taskIdRemap: Record<string, string> = {};
    let skipped = 0;
    let updated = 0;
    let deleted = 0;

    if (!ctx.isConverge) {
      const taskFps = new Set(local.tasks.map((t) => t.fingerprint));
      for (const t of remote.tasks) {
        const fp = taskIdentityFingerprint(t.title, t.state);
        if (taskFps.has(fp)) {
          skipped += 1;
          continue;
        }
        taskFps.add(fp);
        tasksToInsert.push(t);
      }
    } else {
      const taskById = new Map(local.tasks.map((t) => [t.id, t]));
      const taskByFp = new Map(local.tasks.map((t) => [t.fingerprint, t]));
      const titleCounts = new Map<string, number>();
      for (const t of local.tasks) {
        titleCounts.set(normSyncKey(t.title), (titleCounts.get(normSyncKey(t.title)) ?? 0) + 1);
      }
      const taskByUniqueTitle = new Map<string, ExistingTaskRef>();
      for (const t of local.tasks) {
        if (titleCounts.get(normSyncKey(t.title)) === 1) taskByUniqueTitle.set(normSyncKey(t.title), t);
      }
      const touchedTaskIds = new Set<string>();

      for (const t of remote.tasks) {
        const fp = taskIdentityFingerprint(t.title, t.state);
        const ex =
          (t.id ? taskById.get(t.id) : undefined)
          ?? taskByFp.get(fp)
          ?? taskByUniqueTitle.get(normSyncKey(t.title));
        const tomb = findMatchingTombstone(ctx.tombstonesMerged, 'task', t.id, normSyncKey(t.title));
        if (!ex) {
          if (tomb && parseMs(tomb.deletedAt) > parseMs(t.updated_at)) {
            skipped += 1;
            continue;
          }
          tasksToInsert.push(t);
          continue;
        }
        if (t.id) {
          taskIdRemap[t.id] = ex.id;
          ctx.taskIdRemap[t.id] = ex.id;
        }
        if (touchedTaskIds.has(ex.id)) {
          skipped += 1;
          continue;
        }
        const exRev = ex.revision ?? 0;
        const incRev = t.revision ?? 0;
        const equalRevWins = incRev === exRev && parseMs(t.updated_at) > parseMs(ex.updated_at);
        const incWins = incRev > exRev || equalRevWins;
        if (incWins) {
          touchedTaskIds.add(ex.id);
          ctx.updatedTaskIds.add(ex.id);
          updated += 1;
          tasksToUpdate.push({
            id: ex.id,
            title: t.title,
            state: t.state,
            // 同 revision 按 updated_at 胜出时必须 revision + 1，防止旧标签页以原 exRev 静默覆盖收敛结果
            revision: equalRevWins ? exRev + 1 : Math.max(exRev, incRev),
            expectedRevision: exRev,
            project: t.project,
            priority: t.priority,
            horizon: t.horizon,
            playbook_title: t.playbook_title,
            updated_at: t.updated_at || ctx.now,
          });
        } else {
          skipped += 1;
        }
      }

      for (const ex of local.tasks) {
        if (touchedTaskIds.has(ex.id)) continue;
        const tomb = findMatchingTombstone(ctx.incomingTombstones, 'task', ex.id, normSyncKey(ex.title));
        if (tomb && parseMs(tomb.deletedAt) > parseMs(ex.updated_at)) {
          taskIdsToDelete.push(ex.id);
          deleted += 1;
        }
      }
    }

    return {
      tasksToInsert,
      tasksToUpdate,
      taskIdsToDelete,
      taskIdRemap,
      stats: {
        added: tasksToInsert.length,
        updated,
        deleted,
        skipped,
        renamed: 0,
      },
    };
  },

  async applyPlan(ctx: SyncApplyContext, plan: TasksPlan): Promise<void> {
    const { db, userId, loaded } = ctx;
    for (const [oldId, newId] of Object.entries(plan.taskIdRemap)) {
      ctx.taskIdByOldId.set(oldId, newId);
    }
    const existingTaskIds = new Set<string>();
    for (const [id, title] of loaded.taskTitleById) {
      ctx.taskIdByNormTitle.set(normSyncKey(title), id);
      existingTaskIds.add(id);
    }

    for (const t of plan.tasksToInsert) {
      const st = upgradeState(t.state);
      const mappedPbId = t.playbook_title ? (ctx.pbIdByNormTitle.get(normSyncKey(t.playbook_title)) ?? null) : null;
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
      if (t.id) ctx.taskIdByOldId.set(t.id, ins.data.id);
      ctx.taskIdByNormTitle.set(normSyncKey(t.title), ins.data.id);
    }

    for (const upd of plan.tasksToUpdate) {
      const st = upgradeState(upd.state);
      const mappedPbId = upd.playbook_title
        ? (ctx.pbIdByNormTitle.get(normSyncKey(upd.playbook_title)) ?? null)
        : null;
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
        .eq('revision', upd.expectedRevision)
        .select('id');
      if (r.error) throw new Error(`同步更新任务「${upd.title}」失败`);
      if (!r.data || r.data.length !== 1) {
        throw new SyncConflictError('task', upd.id, `任务「${upd.title}」已在其他页面变化，请刷新后重试同步`);
      }
    }

    if (plan.taskIdsToDelete.length) {
      const dr = await db.rpc('delete_workbench_tasks', { p_ids: plan.taskIdsToDelete, p_with_files: false });
      if (dr.error) throw new Error('同步清理已删除任务失败');
    }
  },
};
