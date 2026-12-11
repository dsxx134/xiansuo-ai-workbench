// 写作偏好与调优记忆同步适配器：单调状态机收敛，完整保留 target / step_id 且允许主动清空字段为 ''（绝不用 || 复活旧值）。
import { findMatchingTombstone } from '../sync-tombstones';
import {
  asJson,
  isUuid,
  normSyncKey,
  parseMs,
  sanitizeMemorySource,
  type BundleMemory,
  type CategoryMergeStats,
  type ExistingMemoryRef,
  type ExistingWorkspaceState,
  type LoadedWorkspaceSnapshot,
  type MemoryUpdatePlan,
  type SyncApplyContext,
  type SyncEntityAdapter,
  type SyncPlanContext,
  type WorkspaceBundle,
} from './types';

export interface MemoriesPlan {
  memoriesToInsert: BundleMemory[];
  memoriesToUpdate: MemoryUpdatePlan[];
  memoryIdsToDelete: string[];
  stats: CategoryMergeStats;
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
    || inc.target !== ex.target
    || (inc.category ?? '其他') !== (ex.category ?? '其他')
    || (inc.playbook_title ?? '') !== (ex.playbook_title ?? '')
    || (inc.step_id ?? '') !== (ex.step_id ?? '')
    || (inc.step_title ?? '') !== (ex.step_title ?? '')
    || (inc.target_ref ?? '') !== (ex.target_ref ?? '')
    || (inc.confirmed_at ?? null) !== (ex.confirmed_at ?? null)
    || inc.enabled !== (ex.enabled ?? true)
  );
}

export const memoriesAdapter: SyncEntityAdapter<BundleMemory[], MemoriesPlan> = {
  kind: 'memories',

  exportRecords(snapshot: LoadedWorkspaceSnapshot): BundleMemory[] {
    return snapshot.memories;
  },

  planDiff(local: ExistingWorkspaceState, remote: WorkspaceBundle, ctx: SyncPlanContext): MemoriesPlan {
    const memoriesToInsert: BundleMemory[] = [];
    const memoriesToUpdate: MemoryUpdatePlan[] = [];
    const memoryIdsToDelete: string[] = [];
    let skipped = 0;
    let updated = 0;
    let deleted = 0;

    if (!ctx.isConverge) {
      const memKeys = new Set(local.memories.map((m) => `${m.target}::${normSyncKey(m.rule)}`));
      for (const m of remote.memories) {
        const k = `${m.target}::${normSyncKey(m.rule)}`;
        if (memKeys.has(k)) {
          skipped += 1;
          continue;
        }
        memKeys.add(k);
        memoriesToInsert.push(m);
      }
    } else {
      const memById = new Map<string, ExistingMemoryRef>();
      const memByKey = new Map<string, ExistingMemoryRef>();
      for (const m of local.memories) {
        if (m.id) memById.set(m.id, m);
        memByKey.set(`${m.target}::${normSyncKey(m.rule)}`, m);
      }
      const touchedMemKeys = new Set<string>();

      for (const m of remote.memories) {
        const naturalKey = `${m.target}::${normSyncKey(m.rule)}`;
        const ex = (m.id ? memById.get(m.id) : undefined) ?? memByKey.get(naturalKey);
        const tomb = findMatchingTombstone(ctx.tombstonesMerged, 'memory', m.id, naturalKey);
        if (!ex) {
          if (tomb && parseMs(tomb.deletedAt) > parseMs(m.updated_at)) {
            skipped += 1;
            continue;
          }
          if (touchedMemKeys.has(naturalKey)) {
            skipped += 1;
            continue;
          }
          touchedMemKeys.add(naturalKey);
          memoriesToInsert.push(m);
          continue;
        }
        const exIdentity = ex.id || naturalKey;
        if (touchedMemKeys.has(exIdentity)) {
          skipped += 1;
          continue;
        }
        if (ex.id && shouldIncomingMemoryWin(ex, m)) {
          touchedMemKeys.add(exIdentity);
          updated += 1;
          // 保留胜出方真实的 updated_at（绝不捏造当前时间覆盖第三端更晚的 dismissed）
          const resolvedUpdatedAt = m.updated_at || ex.updated_at || ctx.now;
          memoriesToUpdate.push({
            id: ex.id,
            rule: m.rule,
            said: m.said ?? ex.said ?? '',
            rationale: m.rationale ?? ex.rationale ?? '',
            status: m.status,
            confirmed_at:
              m.confirmed_at
              ?? ex.confirmed_at
              ?? (m.status === 'confirmed' || m.status === 'adopted' ? resolvedUpdatedAt : null),
            enabled: m.status === 'dismissed' ? false : m.enabled,
            target: m.target,
            category: m.category ?? ex.category ?? '其他',
            playbook_title: m.playbook_title ?? ex.playbook_title ?? '',
            step_id: m.step_id ?? null,
            step_title: m.step_title ?? ex.step_title ?? '',
            target_ref: m.target_ref ?? ex.target_ref ?? '',
            updated_at: resolvedUpdatedAt,
          });
        } else {
          skipped += 1;
        }
      }

      for (const ex of local.memories) {
        if (!ex.id) continue;
        if (touchedMemKeys.has(ex.id)) continue;
        const tomb = findMatchingTombstone(
          ctx.incomingTombstones,
          'memory',
          ex.id,
          `${ex.target}::${normSyncKey(ex.rule)}`,
        );
        if (tomb && parseMs(tomb.deletedAt) > parseMs(ex.updated_at)) {
          memoryIdsToDelete.push(ex.id);
          deleted += 1;
        }
      }
    }

    return {
      memoriesToInsert,
      memoriesToUpdate,
      memoryIdsToDelete,
      stats: {
        added: memoriesToInsert.length,
        updated,
        deleted,
        skipped,
        renamed: 0,
      },
    };
  },

  async applyPlan(ctx: SyncApplyContext, plan: MemoriesPlan): Promise<void> {
    const { db, userId, loaded } = ctx;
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
            playbook_id: m.playbook_title ? (ctx.pbIdByNormTitle.get(normSyncKey(m.playbook_title)) ?? null) : null,
            playbook_title: m.playbook_title,
            step_id: m.step_id ?? '',
            step_title: m.step_title,
            target_ref: m.target_ref,
            source: sanitizeMemorySource(m.source),
            ...(m.evidence !== null && m.evidence !== undefined ? { evidence: asJson(m.evidence) } : {}),
            ...(m.updated_at ? { updated_at: m.updated_at } : {}),
          };
        });
        const r = await db.from('workbench_memories').insert(chunk);
        if (r.error) throw new Error('导入写作偏好与调优记录失败');
      }
    }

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
          target: upd.target,
          category: upd.category,
          playbook_id: upd.playbook_title ? (ctx.pbIdByNormTitle.get(normSyncKey(upd.playbook_title)) ?? null) : null,
          playbook_title: upd.playbook_title,
          step_id: upd.step_id ?? '',
          step_title: upd.step_title,
          target_ref: upd.target_ref,
          updated_at: upd.updated_at,
        })
        .eq('id', upd.id);
      if (r.error) throw new Error('同步更新写作偏好状态失败');
    }

    if (plan.memoryIdsToDelete.length) {
      const dr = await db.from('workbench_memories').delete().in('id', plan.memoryIdsToDelete);
      if (dr.error) throw new Error('同步清理已删除记忆失败');
    }
  },
};
