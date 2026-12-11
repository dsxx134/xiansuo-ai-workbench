// Skills 同步适配器：严格早于 SOP 适配器落库，填充 skillIdByOldId / skillIdByNormName 供步骤引用重映射。
import { contentFingerprint } from '../kb-backup';
import { findMatchingTombstone } from '../sync-tombstones';
import {
  isTrueConcurrentEdit,
  isUuid,
  normSyncKey,
  parseMs,
  uniqueCopyTitle,
  type BundleSkill,
  type CategoryMergeStats,
  type ExistingWorkspaceState,
  type LoadedWorkspaceSnapshot,
  type SkillUpdatePlan,
  type SyncApplyContext,
  type SyncEntityAdapter,
  type SyncPlanContext,
  type WorkspaceBundle,
} from './types';

export interface SkillsPlan {
  skillsToInsert: BundleSkill[];
  skillsToUpdate: SkillUpdatePlan[];
  skillIdsToDelete: string[];
  stats: CategoryMergeStats;
}

export const skillsAdapter: SyncEntityAdapter<BundleSkill[], SkillsPlan> = {
  kind: 'skills',

  exportRecords(snapshot: LoadedWorkspaceSnapshot): BundleSkill[] {
    return snapshot.skills;
  },

  planDiff(local: ExistingWorkspaceState, remote: WorkspaceBundle, ctx: SyncPlanContext): SkillsPlan {
    const skillsToInsert: BundleSkill[] = [];
    const skillsToUpdate: SkillUpdatePlan[] = [];
    const skillIdsToDelete: string[] = [];
    let skipped = 0;
    let renamed = 0;
    let updated = 0;
    let deleted = 0;

    if (!ctx.isConverge) {
      const skillNames = new Set(local.skills.map((s) => normSyncKey(s.name)));
      const skillExact = new Set(local.skills.map((s) => `${normSyncKey(s.name)}::${s.contentFingerprint}`));
      for (const sk of remote.skills) {
        const fp = contentFingerprint(sk.content);
        const exactKey = `${normSyncKey(sk.name)}::${fp}`;
        if (skillExact.has(exactKey)) {
          skipped += 1;
          continue;
        }
        let nextName = sk.name;
        if (skillNames.has(normSyncKey(sk.name))) {
          nextName = uniqueCopyTitle(sk.name, skillNames);
          renamed += 1;
        } else {
          skillNames.add(normSyncKey(sk.name));
        }
        skillExact.add(`${normSyncKey(nextName)}::${fp}`);
        skillsToInsert.push({ ...sk, id: nextName === sk.name ? sk.id : '', name: nextName });
      }
    } else {
      const skById = new Map(local.skills.map((s) => [s.id, s]));
      const skByName = new Map(local.skills.map((s) => [normSyncKey(s.name), s]));
      const existingSkillNames = new Set(local.skills.map((s) => normSyncKey(s.name)));
      const conflictSuffix = remote.deviceLabel ? `（${remote.deviceLabel} 冲突副本）` : '（冲突副本）';
      const touchedSkillIds = new Set<string>();

      for (const sk of remote.skills) {
        const ex = (sk.id ? skById.get(sk.id) : undefined) ?? skByName.get(normSyncKey(sk.name));
        const tomb = findMatchingTombstone(ctx.tombstonesMerged, 'skill', sk.id, normSyncKey(sk.name));
        if (!ex) {
          if (tomb && parseMs(tomb.deletedAt) > parseMs(sk.updated_at)) {
            skipped += 1;
            continue;
          }
          skillsToInsert.push(sk);
          existingSkillNames.add(normSyncKey(sk.name));
          continue;
        }
        if (touchedSkillIds.has(ex.id)) {
          skipped += 1;
          continue;
        }

        const incFp = contentFingerprint(sk.content);
        const sameContent = incFp === ex.contentFingerprint;
        const sameDesc = (sk.description ?? '').trim() === (ex.description ?? '').trim();
        const sameName = sk.name.trim() === ex.name.trim();
        if (sameContent && sameDesc && sameName) {
          skipped += 1;
          continue;
        }

        const exMs = parseMs(ex.updated_at);
        const incMs = parseMs(sk.updated_at);

        if (!sameContent && isTrueConcurrentEdit(ex.updated_at, sk.updated_at, ctx.syncSince)) {
          touchedSkillIds.add(ex.id);
          if (incMs >= exMs) {
            updated += 1;
            skillsToUpdate.push({
              id: ex.id,
              name: sk.name,
              description: sk.description,
              content: sk.content,
              updated_at: sk.updated_at || ctx.now,
            });
            if (ex.content) {
              renamed += 1;
              skillsToInsert.push({
                id: '',
                name: uniqueCopyTitle(ex.name, existingSkillNames, conflictSuffix).slice(0, 120),
                description: ex.description ?? '',
                content: ex.content,
                updated_at: ex.updated_at || ctx.now,
              });
            }
          } else {
            renamed += 1;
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
          updated += 1;
          skillsToUpdate.push({
            id: ex.id,
            name: sk.name,
            description: sk.description,
            content: sk.content,
            updated_at: sk.updated_at || ctx.now,
          });
        } else {
          skipped += 1;
        }
      }

      for (const ex of local.skills) {
        if (touchedSkillIds.has(ex.id)) continue;
        const tomb = findMatchingTombstone(ctx.incomingTombstones, 'skill', ex.id, normSyncKey(ex.name));
        if (tomb && parseMs(tomb.deletedAt) > parseMs(ex.updated_at)) {
          skillIdsToDelete.push(ex.id);
          deleted += 1;
        }
      }
    }

    return {
      skillsToInsert,
      skillsToUpdate,
      skillIdsToDelete,
      stats: {
        added: skillsToInsert.length,
        updated,
        deleted,
        skipped,
        renamed,
      },
    };
  },

  async applyPlan(ctx: SyncApplyContext, plan: SkillsPlan): Promise<void> {
    const { db, userId, bundle, loaded } = ctx;
    const existingSkillIds = new Set(loaded.skills.map((s) => s.id));
    for (const s of loaded.skills) {
      ctx.skillIdByNormName.set(normSyncKey(s.name), s.id);
    }
    for (const sk of bundle.skills) {
      const targetId = ctx.skillIdByNormName.get(normSyncKey(sk.name));
      if (sk.id && targetId) ctx.skillIdByOldId.set(sk.id, targetId);
    }

    for (const sk of plan.skillsToInsert) {
      const keepId = isUuid(sk.id) && !existingSkillIds.has(sk.id) ? sk.id : undefined;
      const r = await db
        .from('workbench_skills')
        .insert({
          ...(keepId ? { id: keepId } : {}),
          owner_id: userId,
          name: sk.name,
          description: sk.description,
          content: sk.content,
          ...(sk.updated_at ? { updated_at: sk.updated_at } : {}),
        })
        .select('id')
        .single();
      if (r.error || !r.data) throw new Error(`导入 Skill《${sk.name}》失败`);
      existingSkillIds.add(r.data.id);
      ctx.skillIdByNormName.set(normSyncKey(sk.name), r.data.id);
      if (sk.id) ctx.skillIdByOldId.set(sk.id, r.data.id);
    }

    for (const upd of plan.skillsToUpdate) {
      const r = await db
        .from('workbench_skills')
        .update({
          name: upd.name,
          description: upd.description,
          content: upd.content,
          updated_at: upd.updated_at,
        })
        .eq('id', upd.id);
      if (r.error) throw new Error(`同步更新 Skill《${upd.name}》失败`);
      ctx.skillIdByNormName.set(normSyncKey(upd.name), upd.id);
    }

    if (plan.skillIdsToDelete.length) {
      const dr = await db.from('workbench_skills').delete().in('id', plan.skillIdsToDelete);
      if (dr.error) throw new Error('同步清理已删除 Skill 失败');
    }
  },
};
