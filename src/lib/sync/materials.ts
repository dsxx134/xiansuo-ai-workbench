// 知识库与业务/客户资料同步适配器：支持 append_only 副本保护与 converge 双向状态收敛（含回收站软删、分类建议审定收敛与真并发冲突副本）。
import { contentFingerprint, planBackupRestore } from '../kb-backup';
import { cleanCategory } from '../knowledge';
import { findMatchingTombstone } from '../sync-tombstones';
import {
  asKind,
  bundleMaterialSchema,
  isStructuredSourceKey,
  isTrueConcurrentEdit,
  isUuid,
  normSyncKey,
  parseMs,
  uniqueCopyTitle,
  type BundleMaterial,
  type CategoryMergeStats,
  type ExistingMaterialRef,
  type ExistingWorkspaceState,
  type LoadedMaterialRow,
  type LoadedWorkspaceSnapshot,
  type MaterialUpdatePlan,
  type SyncApplyContext,
  type SyncEntityAdapter,
  type SyncPlanContext,
  type WorkspaceBundle,
} from './types';

export interface MaterialsRecordSet {
  materials: BundleMaterial[];
  trashedMaterials: BundleMaterial[];
}

export interface MaterialsPlan {
  materialsToInsert: BundleMaterial[];
  materialsToUpdate: MaterialUpdatePlan[];
  stats: CategoryMergeStats;
}

function toBundleMaterial(m: LoadedMaterialRow): BundleMaterial {
  return {
    id: m.id,
    kind: asKind(m.kind),
    title: m.title,
    category: cleanCategory(m.category ?? ''),
    proposed_category: m.proposed_category?.trim() ? cleanCategory(m.proposed_category) : null,
    content: m.content,
    source: m.source ?? '',
    path: m.path ?? '',
    alias: m.alias ?? '',
    real_name: m.real_name ?? '',
    updated_at: m.updated_at ?? '',
    deleted_at: m.deleted_at ?? null,
  };
}

export const materialsAdapter: SyncEntityAdapter<MaterialsRecordSet, MaterialsPlan> = {
  kind: 'materials',

  exportRecords(snapshot: LoadedWorkspaceSnapshot): MaterialsRecordSet {
    return {
      materials: snapshot.rawMaterials.filter((m) => m.content?.trim()).map(toBundleMaterial),
      trashedMaterials: snapshot.trashedRawMaterials.filter((m) => m.content?.trim()).map(toBundleMaterial),
    };
  },

  planDiff(local: ExistingWorkspaceState, remote: WorkspaceBundle, ctx: SyncPlanContext): MaterialsPlan {
    let materialsToInsert: BundleMaterial[] = [];
    const materialsToUpdate: MaterialUpdatePlan[] = [];
    let skipped = 0;
    let renamed = 0;
    let updated = 0;
    let deleted = 0;

    if (!ctx.isConverge) {
      const matPlan = planBackupRestore(remote.materials, local.materials, 'keep_both');
      const existingTitleSet = new Set(local.materials.map((m) => `${m.kind}:${normSyncKey(m.title)}`));
      renamed = matPlan.conflicts;
      skipped = matPlan.skipped;
      materialsToInsert = matPlan.toInsert.map((item) => {
        const base = bundleMaterialSchema.parse(item);
        const k = `${base.kind}:${normSyncKey(base.title)}`;
        if (existingTitleSet.has(k)) {
          renamed += 1;
          const nextTitle = `${base.title.slice(0, 108)}（同步副本）`;
          existingTitleSet.add(`${base.kind}:${normSyncKey(nextTitle)}`);
          return { ...base, id: '', title: nextTitle };
        }
        existingTitleSet.add(k);
        return base;
      });
    } else {
      const allExistingMats: ExistingMaterialRef[] = [
        ...local.materials.map((m) => ({ ...m, deleted_at: m.deleted_at ?? null })),
        ...(local.trashedMaterials ?? []).map((m) => ({ ...m, deleted_at: m.deleted_at ?? ctx.now })),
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
        if (ref.source && isStructuredSourceKey(ref.source)) {
          bySource.set(`${ref.kind}\0${ref.source.trim().toLowerCase()}`, ref);
        }
        byCatTitle.set(`${ref.kind}\0${cleanCategory(ref.category)}\0${normSyncKey(ref.title)}`, ref);
        const tk = `${ref.kind}\0${normSyncKey(ref.title)}`;
        titleCounts.set(tk, (titleCounts.get(tk) ?? 0) + 1);
        existingTitleSet.add(normSyncKey(ref.title));
      }
      for (const ref of allExistingMats) {
        const tk = `${ref.kind}\0${normSyncKey(ref.title)}`;
        if (titleCounts.get(tk) === 1) byUniqueTitle.set(tk, ref);
      }

      const matchExistingMaterial = (item: BundleMaterial): ExistingMaterialRef | undefined =>
        (item.id ? byId.get(item.id) : undefined)
        ?? (item.path?.trim() ? byPath.get(`${item.kind}\0${item.path.trim().toLowerCase()}`) : undefined)
        ?? (item.source && isStructuredSourceKey(item.source)
          ? bySource.get(`${item.kind}\0${item.source.trim().toLowerCase()}`)
          : undefined)
        ?? byCatTitle.get(`${item.kind}\0${cleanCategory(item.category)}\0${normSyncKey(item.title)}`)
        ?? byUniqueTitle.get(`${item.kind}\0${normSyncKey(item.title)}`);

      const updatedMatIds = new Set<string>();
      const conflictSuffix = remote.deviceLabel ? `（${remote.deviceLabel} 冲突副本）` : '（冲突副本）';

      // 1a. 活跃资料收敛
      for (const inc of remote.materials) {
        const ex = matchExistingMaterial(inc);
        const tomb = findMatchingTombstone(
          ctx.tombstonesMerged,
          'material',
          inc.id,
          `${inc.kind}:${normSyncKey(inc.title)}`,
        );
        if (!ex) {
          if (tomb && parseMs(tomb.deletedAt) > parseMs(inc.updated_at)) {
            skipped += 1;
            continue;
          }
          materialsToInsert.push(inc);
          existingTitleSet.add(normSyncKey(inc.title));
          continue;
        }

        if (updatedMatIds.has(ex.id)) {
          skipped += 1;
          continue;
        }

        // 情况 A：本端在回收站，远端是活跃的 -> 仅当远端修改时间严格晚于本端删除时间才恢复
        if (ex.deleted_at) {
          if (parseMs(inc.updated_at) > parseMs(ex.deleted_at)) {
            updatedMatIds.add(ex.id);
            updated += 1;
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
              updated_at: inc.updated_at || ctx.now,
              isRestore: true,
            });
          } else {
            skipped += 1;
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
          skipped += 1;
          continue;
        }

        const exMs = parseMs(ex.updated_at);
        const incMs = parseMs(inc.updated_at);

        // 真并发离线正文冲突保护：保留较新版原地更新，旧版存为带标记的冲突副本（绝不丢字）
        if (!sameContent && isTrueConcurrentEdit(ex.updated_at, inc.updated_at, ctx.syncSince)) {
          updatedMatIds.add(ex.id);
          if (incMs >= exMs) {
            updated += 1;
            materialsToUpdate.push({
              id: ex.id,
              title: inc.title,
              category: cleanCategory(inc.category),
              proposed_category: incProp,
              content: inc.content,
              alias: inc.alias,
              real_name: inc.real_name,
              updated_at: inc.updated_at || ctx.now,
            });
            renamed += 1;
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
                updated_at: ex.updated_at || ctx.now,
              }),
            );
          } else {
            renamed += 1;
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
        const settledProposalWins = Boolean(exProp) && !incProp && (exMs === 0 || incMs >= exMs);

        if (incMs > exMs) {
          updatedMatIds.add(ex.id);
          updated += 1;
          materialsToUpdate.push({
            id: ex.id,
            title: inc.title,
            category: cleanCategory(inc.category),
            proposed_category: incProp,
            content: inc.content,
            alias: inc.alias,
            real_name: inc.real_name,
            updated_at: inc.updated_at || ctx.now,
          });
        } else if (settledProposalWins) {
          updatedMatIds.add(ex.id);
          updated += 1;
          materialsToUpdate.push({
            id: ex.id,
            category: cleanCategory(inc.category) || cleanCategory(ex.category),
            proposed_category: null,
            updated_at: exMs >= incMs ? (ex.updated_at || ctx.now) : (inc.updated_at || ctx.now),
          });
        } else {
          skipped += 1;
        }
      }

      // 1b. 远端回收站软删除传播到本端活跃资料
      for (const trashed of remote.trashedMaterials ?? []) {
        const ex = matchExistingMaterial(trashed);
        if (!ex || ex.deleted_at || updatedMatIds.has(ex.id)) {
          skipped += 1;
          continue;
        }
        const delAt = trashed.deleted_at || trashed.updated_at || ctx.now;
        if (parseMs(delAt) >= parseMs(ex.updated_at)) {
          updatedMatIds.add(ex.id);
          deleted += 1;
          materialsToUpdate.push({
            id: ex.id,
            deleted_at: delAt,
            updated_at: delAt,
          });
        } else {
          skipped += 1;
        }
      }

      // 1c. 彻底删除墓碑传播（移入回收站，安全可恢复）
      for (const ex of local.materials) {
        if (ex.deleted_at || updatedMatIds.has(ex.id)) continue;
        const tomb = findMatchingTombstone(
          ctx.incomingTombstones,
          'material',
          ex.id,
          `${ex.kind}:${normSyncKey(ex.title)}`,
        );
        if (tomb && parseMs(tomb.deletedAt) > parseMs(ex.updated_at)) {
          updatedMatIds.add(ex.id);
          deleted += 1;
          materialsToUpdate.push({
            id: ex.id,
            deleted_at: tomb.deletedAt,
            updated_at: tomb.deletedAt,
          });
        }
      }
    }

    return {
      materialsToInsert,
      materialsToUpdate,
      stats: {
        added: materialsToInsert.length,
        updated,
        deleted,
        skipped,
        renamed,
      },
    };
  },

  async applyPlan(ctx: SyncApplyContext, plan: MaterialsPlan): Promise<void> {
    const { db, userId, loaded } = ctx;
    const existingMatIds = new Set(loaded.allMaterials.map((m) => m.id));

    for (let i = 0; i < plan.materialsToInsert.length; i += 40) {
      const batch = plan.materialsToInsert.slice(i, i + 40);
      const chunk = batch.map((item) => {
        let nextPath = item.path.trim();
        if (nextPath) {
          if (ctx.takenPaths.has(nextPath)) nextPath = '';
          else ctx.takenPaths.add(nextPath);
        }
        const keepId = isUuid(item.id) && !existingMatIds.has(item.id) ? item.id : undefined;
        if (keepId) existingMatIds.add(keepId);
        return {
          ...(keepId ? { id: keepId } : {}),
          owner_id: userId,
          kind: item.kind,
          title: item.title,
          category: cleanCategory(item.category),
          ...(item.proposed_category ? { proposed_category: cleanCategory(item.proposed_category) } : {}),
          content: item.content,
          source: item.source || '全工作台同步导入',
          path: nextPath,
          alias: item.alias,
          real_name: item.real_name,
          ...(item.updated_at ? { updated_at: item.updated_at } : {}),
        };
      });
      const r = await db.from('workbench_materials').insert(chunk).select('id');
      if (r.error) throw new Error('导入知识库资料失败，请重试');
      const insertedRows = r.data ?? [];
      batch.forEach((item, idx) => {
        const newId = insertedRows[idx]?.id ?? (isUuid(item.id) ? item.id : undefined);
        if (item.id && newId) ctx.materialIdByOldId.set(item.id, newId);
        if (newId) ctx.knownMaterialIds.add(newId);
        if (isUuid(item.id)) ctx.knownMaterialIds.add(item.id);
      });
    }

    const matById = new Map(loaded.allMaterials.map((m) => [m.id, m]));
    for (const upd of plan.materialsToUpdate) {
      const cur = matById.get(upd.id);
      const patch: Record<string, unknown> = { updated_at: upd.updated_at };
      if (upd.title !== undefined) patch['title'] = upd.title;
      if (upd.category !== undefined) patch['category'] = cleanCategory(upd.category);
      if (upd.proposed_category !== undefined) patch['proposed_category'] = upd.proposed_category;
      if (upd.content !== undefined) patch['content'] = upd.content;
      if (upd.alias !== undefined) patch['alias'] = upd.alias;
      if (upd.real_name !== undefined) patch['real_name'] = upd.real_name;
      if (upd.source !== undefined) patch['source'] = upd.source;
      if (upd.deleted_at !== undefined) patch['deleted_at'] = upd.deleted_at;
      // 从回收站恢复时如原 path 已被别的活跃资料占用，清空 path 避免撞唯一索引
      if (upd.isRestore && cur?.path && ctx.takenPaths.has(cur.path)) {
        patch['path'] = '';
      } else if (upd.isRestore && cur?.path) {
        ctx.takenPaths.add(cur.path);
      }
      const r = await db.from('workbench_materials').update(patch as never).eq('id', upd.id);
      if (r.error) throw new Error('同步更新知识库资料失败，请重试');
    }
  },
};
