// 业务 SOP 与版本链同步适配器：依赖 skills 适配器已完成 ID 映射；更新 SOP 时强制带 revision 乐观锁 + .select('id') 校验。
import { findMatchingTombstone } from '../sync-tombstones';
import { normalizeSteps } from '../workbench-engine';
import {
  SyncConflictError,
  asJson,
  isUuid,
  normSyncKey,
  parseMs,
  playbookStepsFingerprint,
  uniqueCopyTitle,
  type BundlePlaybook,
  type BundlePlaybookVersion,
  type CategoryMergeStats,
  type ExistingPlaybookRef,
  type ExistingWorkspaceState,
  type LoadedWorkspaceSnapshot,
  type PlaybookUpdatePlan,
  type SyncApplyContext,
  type SyncEntityAdapter,
  type SyncPlanContext,
  type WorkspaceBundle,
} from './types';

export interface PlaybooksPlan {
  playbooksToInsert: BundlePlaybook[];
  playbooksToUpdate: PlaybookUpdatePlan[];
  playbookIdsToDelete: string[];
  stats: CategoryMergeStats;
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

export const playbooksAdapter: SyncEntityAdapter<BundlePlaybook[], PlaybooksPlan> = {
  kind: 'playbooks',

  exportRecords(snapshot: LoadedWorkspaceSnapshot): BundlePlaybook[] {
    return snapshot.playbooks;
  },

  planDiff(local: ExistingWorkspaceState, remote: WorkspaceBundle, ctx: SyncPlanContext): PlaybooksPlan {
    const playbooksToInsert: BundlePlaybook[] = [];
    const playbooksToUpdate: PlaybookUpdatePlan[] = [];
    const playbookIdsToDelete: string[] = [];
    let skipped = 0;
    let renamed = 0;
    let updated = 0;
    let deleted = 0;

    if (!ctx.isConverge) {
      const pbTitles = new Set(local.playbooks.map((p) => normSyncKey(p.title)));
      const pbExact = new Set(local.playbooks.map((p) => `${normSyncKey(p.title)}::${p.stepsFingerprint}`));
      for (const pb of remote.playbooks) {
        const cur = pb.versions.find((v) => v.version === pb.current_version) ?? pb.versions[pb.versions.length - 1]!;
        const fp = playbookStepsFingerprint(cur.steps);
        const exactKey = `${normSyncKey(pb.title)}::${fp}`;
        if (pbExact.has(exactKey)) {
          skipped += 1;
          continue;
        }
        let nextTitle = pb.title;
        if (pbTitles.has(normSyncKey(pb.title))) {
          nextTitle = uniqueCopyTitle(pb.title, pbTitles);
          renamed += 1;
        } else {
          pbTitles.add(normSyncKey(pb.title));
        }
        pbExact.add(`${normSyncKey(nextTitle)}::${fp}`);
        playbooksToInsert.push({ ...pb, id: nextTitle === pb.title ? pb.id : '', title: nextTitle });
      }
    } else {
      const pbById = new Map(local.playbooks.map((p) => [p.id, p]));
      const pbByTitle = new Map(local.playbooks.map((p) => [normSyncKey(p.title), p]));
      const touchedPbIds = new Set<string>();

      for (const pb of remote.playbooks) {
        const ex = (pb.id ? pbById.get(pb.id) : undefined) ?? pbByTitle.get(normSyncKey(pb.title));
        const tomb = findMatchingTombstone(ctx.tombstonesMerged, 'playbook', pb.id, normSyncKey(pb.title));
        if (!ex) {
          if (tomb && parseMs(tomb.deletedAt) > latestPlaybookMs(pb)) {
            skipped += 1;
            continue;
          }
          playbooksToInsert.push(pb);
          continue;
        }
        if (touchedPbIds.has(ex.id)) {
          skipped += 1;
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
        let maxVer = Math.max(
          exCurVer,
          pb.current_version,
          ...exVersions.map((v) => v.version),
          ...pb.versions.map((v) => v.version),
        );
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
          if (
            pb.purpose
            && pb.purpose !== exPurpose
            && (pb.revision > exRev || latestPlaybookMs(pb) > latestExistingPlaybookMs(ex))
          ) {
            nextPurpose = pb.purpose;
          }
        }

        const mutated =
          versionsToInsert.length > 0
          || nextVer !== exCurVer
          || nextStatus !== exStatus
          || nextPurpose !== exPurpose;
        const baseRev = Math.max(exRev, pb.revision);
        // 同 revision 收敛产生实质变更（status/purpose/版本补齐）时必须 revision + 1，防止旧标签页以原 exRev 静默覆盖
        const nextRev = baseRev + (bumpedVersion > 0 || (mutated && baseRev === exRev) ? 1 : 0);
        const changed = mutated || nextRev > exRev;

        if (changed) {
          touchedPbIds.add(ex.id);
          updated += 1;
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
          skipped += 1;
        }
      }

      // 传播删除墓碑（跳过刚刚由更新数据刷新过的记录）
      for (const ex of local.playbooks) {
        if (touchedPbIds.has(ex.id)) continue;
        const tomb = findMatchingTombstone(ctx.incomingTombstones, 'playbook', ex.id, normSyncKey(ex.title));
        if (tomb && parseMs(tomb.deletedAt) > latestExistingPlaybookMs(ex)) {
          playbookIdsToDelete.push(ex.id);
          deleted += 1;
        }
      }
    }

    return {
      playbooksToInsert,
      playbooksToUpdate,
      playbookIdsToDelete,
      stats: {
        added: playbooksToInsert.length,
        updated,
        deleted,
        skipped,
        renamed,
      },
    };
  },

  async applyPlan(ctx: SyncApplyContext, plan: PlaybooksPlan): Promise<void> {
    const { db, userId, bundle, loaded } = ctx;
    const existingPbIds = new Set<string>();
    for (const [id, title] of loaded.pbTitleById) {
      ctx.pbIdByNormTitle.set(normSyncKey(title), id);
      existingPbIds.add(id);
    }
    for (const pb of bundle.playbooks) {
      const hit = ctx.pbIdByNormTitle.get(normSyncKey(pb.title));
      if (pb.id && hit) ctx.pbIdByOldId.set(pb.id, hit);
    }

    // 两阶段新增：先建 playbook 行汇总 pbIdByOldId，再落版本以便步骤里的 fanOut.targetPlaybookId 与 Skill ID 完整重映射
    const insertedPlaybooks: { pb: BundlePlaybook; newPbId: string }[] = [];
    for (const pb of plan.playbooksToInsert) {
      const keepId = isUuid(pb.id) && !existingPbIds.has(pb.id) ? pb.id : undefined;
      const ins = await db
        .from('workbench_playbooks')
        .insert({
          ...(keepId ? { id: keepId } : {}),
          owner_id: userId,
          title: pb.title,
          purpose: pb.purpose,
          status: pb.status,
          current_version: pb.current_version,
          revision: pb.revision,
        })
        .select('id')
        .single();
      if (ins.error || !ins.data) throw new Error(`导入 SOP《${pb.title}》失败`);
      const newPbId = ins.data.id;
      existingPbIds.add(newPbId);
      ctx.pbIdByNormTitle.set(normSyncKey(pb.title), newPbId);
      if (pb.id) ctx.pbIdByOldId.set(pb.id, newPbId);
      insertedPlaybooks.push({ pb, newPbId });
    }

    const remapSkillRef = (ref: { id: string; name: string } | { dir: string; name: string }) => {
      if ('dir' in ref) return ref;
      const mapped = ctx.skillIdByOldId.get(ref.id) ?? ctx.skillIdByNormName.get(normSyncKey(ref.name));
      return mapped ? { ...ref, id: mapped } : ref;
    };

    const remapVersionSteps = (rawSteps: BundlePlaybookVersion['steps']) => {
      const normList = rawSteps.length ? normalizeSteps(rawSteps) : rawSteps;
      return normList.map((st) => {
        const nextSkill = st.skill ? remapSkillRef(st.skill) : null;
        const nextSkills = st.skills?.length ? st.skills.map(remapSkillRef) : undefined;
        const nextFanOut = st.fanOut
          ? {
              ...st.fanOut,
              targetPlaybookId: st.fanOut.targetPlaybookId
                ? (ctx.pbIdByOldId.get(st.fanOut.targetPlaybookId)
                  ?? (st.fanOut.targetPlaybookTitle
                    ? ctx.pbIdByNormTitle.get(normSyncKey(st.fanOut.targetPlaybookTitle))
                    : undefined)
                  ?? st.fanOut.targetPlaybookId)
                : null,
              targetSkills: st.fanOut.targetSkills.map(remapSkillRef),
            }
          : undefined;
        return {
          ...st,
          skill: nextSkill,
          ...(nextSkills ? { skills: nextSkills } : {}),
          ...(nextFanOut ? { fanOut: nextFanOut } : {}),
        };
      });
    };

    for (const { pb, newPbId } of insertedPlaybooks) {
      const verRows = pb.versions.map((v) => ({
        owner_id: userId,
        playbook_id: newPbId,
        version: v.version,
        steps: asJson(remapVersionSteps(v.steps)),
        change_note: v.change_note || '全工作台同步导入',
        ...(v.created_at ? { created_at: v.created_at } : {}),
      }));
      const vr = await db.from('workbench_versions').insert(verRows);
      if (vr.error) throw new Error(`导入 SOP《${pb.title}》版本失败`);
    }

    // 3b. SOP 版本链原地升级与状态收敛（先过乐观 revision 校验 + .select('id') 占位，再插入缺失版本，避免冲突时残留孤儿版本）
    for (const upd of plan.playbooksToUpdate) {
      const pr = await db
        .from('workbench_playbooks')
        .update({
          purpose: upd.purpose,
          status: upd.status,
          current_version: upd.current_version,
          revision: upd.revision,
        })
        .eq('id', upd.id)
        .eq('revision', upd.expectedRevision)
        .select('id');
      if (pr.error) throw new Error('同步更新 SOP 状态失败');
      if (!pr.data || pr.data.length !== 1) {
        throw new SyncConflictError('playbook', upd.id, '做法已在其他页面变化，请刷新后重试同步');
      }
      if (upd.versionsToInsert.length) {
        const verRows = upd.versionsToInsert.map((v) => ({
          owner_id: userId,
          playbook_id: upd.id,
          version: v.version,
          steps: asJson(remapVersionSteps(v.steps)),
          change_note: v.change_note || '跨端同步版本',
          ...(v.created_at ? { created_at: v.created_at } : {}),
        }));
        const vr = await db.from('workbench_versions').insert(verRows);
        if (vr.error) {
          if (vr.error.code === '23505') {
            throw new SyncConflictError('playbook', upd.id, '做法版本已在其他页面变化，请刷新后重试同步');
          }
          throw new Error('同步 SOP 缺失版本失败');
        }
      }
    }

    if (plan.playbookIdsToDelete.length) {
      const dr = await db.from('workbench_playbooks').delete().in('id', plan.playbookIdsToDelete);
      if (dr.error) throw new Error('同步清理已删除 SOP 失败');
    }
  },
};
