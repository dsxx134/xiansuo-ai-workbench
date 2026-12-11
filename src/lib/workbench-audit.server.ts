// 四板块治理自检服务端逻辑：
// - runWorkbenchAudit：纯只读扫描（零写操作，绝不擅自改动任何真实资产）
// - 以下处置函数均仅由机主在 UI 显式点击按钮触发（软删进回收站 / 改归记忆偏好 / 清理已删任务的残留 taskMeta / 一键转 Skill / 释放超时锁与归档滞留任务）。
import type { Json } from '@/integrations/supabase/types';
import type { Caller } from './caller.server';
import { isPrimaryDeviceEngine } from './device-bridge';
import { mutateKb, readKb } from './kb-settings.server';
import { PRESET_CATEGORIES, cleanCategory } from './knowledge';
import { loadBusinessPlaybooksWithSteps } from './methodology-store.server';
import { auditScopeKey, findActiveGovernanceTask } from './session-cascade';
import { kbShape } from './settings-shape';
import { applyTaskState, changeTaskLayout, createTask, deleteTasks, listTasksLightweight, renameTasks } from './task-repo.server';
import {
  buildAuditRepairTaskInput,
  buildWorkbenchAudit,
  type AuditBoard,
  type WorkbenchAuditReport,
} from './workbench-audit';
import { applyAction, upgradeState } from './workbench-engine';

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

export async function runWorkbenchAudit(caller: Caller): Promise<WorkbenchAuditReport> {
  const { db, userId } = caller;
  const [loadedPlaybooks, skillRes, matRes, memRes, lightTasks, stRes] = await Promise.all([
    loadBusinessPlaybooksWithSteps(db, userId, { includeSystemVersions: true }),
    db.from('workbench_skills').select('id,name,description,content').limit(200),
    db
      .from('workbench_materials')
      .select('id,kind,title,category,source,path,updated_at,task_id')
      .is('deleted_at', null)
      .limit(1500),
    db
      .from('workbench_memories')
      .select('id,rule,said,target,status,step_title,playbook_title')
      .in('status', ['pending', 'confirmed'])
      .limit(300),
    listTasksLightweight(db, userId, { limit: 500 }),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);

  if (skillRes.error || matRes.error || memRes.error) {
    throw new Error('读取工作台自检数据失败，请稍后重试');
  }

  const kb = kbShape.parse(stRes.data?.kb ?? {});

  const playbooks = loadedPlaybooks.allPlaybooks.map((p) => ({
    id: p.id,
    title: p.title,
    status: p.status,
    steps: loadedPlaybooks.versionMap.get(p.id)?.steps ?? [],
    isSystemDefault: loadedPlaybooks.systemSopIds.has(p.id),
  }));

  const materials = (matRes.data ?? [])
    .filter((m) => m.kind === 'knowledge')
    .map((m) => ({
      id: m.id,
      title: m.title,
      category: m.category,
      source: m.source,
      path: m.path,
      chars: 0,
      updatedAt: m.updated_at,
      kind: m.kind,
      taskId: m.task_id ?? null,
    }));

  const tasks = lightTasks.tasks.map((t) => ({
    id: t.id,
    title: t.title,
    state: t.state,
    updatedAt: t.updated_at,
    horizon: t.horizon,
  }));

  const liveTaskIds = new Set(tasks.map((t) => t.id));
  const auditTaskMeta: typeof kb.taskMeta = {};
  for (const [tid, meta] of Object.entries(kb.taskMeta)) {
    if (!meta) continue;
    const hasScheduleOrHierarchy = Boolean(
      meta.parentId || meta.startAt || meta.dueDate || meta.workflowStatus || meta.fanOutOrigin || meta.autoActivate,
    );
    if (liveTaskIds.has(tid) || hasScheduleOrHierarchy) {
      auditTaskMeta[tid] = meta;
    }
  }

  return buildWorkbenchAudit({
    playbooks,
    skills: skillRes.data ?? [],
    materials,
    extraFolders: kb.folders,
    memories: memRes.data ?? [],
    tasks,
    taskMeta: auditTaskMeta,
  });
}

// 机主显式点击：把误分到 SOP 的单句调优一键改归「记忆与偏好」。
export async function retargetMisroutedTunings(caller: Caller, ids: string[]): Promise<{ updated: number }> {
  const clean = [...new Set(ids)].filter(Boolean).slice(0, 50);
  if (!clean.length) return { updated: 0 };
  const now = new Date().toISOString();
  const res = await caller.db
    .from('workbench_memories')
    .update({ target: 'preference', target_ref: '', step_id: '', step_title: '', updated_at: now })
    .in('id', clean)
    .eq('target', 'sop')
    .select('id');
  if (res.error) throw new Error('调整调优归属失败，请重试');
  return { updated: (res.data ?? []).length };
}

// 机主显式点击：清理已删除任务遗留的孤儿 taskMeta 与断链 parentId（不碰任务正文）。
export async function cleanOrphanTaskMeta(caller: Caller): Promise<{ cleaned: number }> {
  const tasksRes = await caller.db.from('workbench_tasks').select('id').limit(2000);
  if (tasksRes.error) throw new Error('核对任务列表失败，请重试');
  // 任务数触达上限时不做截断误判，避免误删有效任务排期元数据
  if ((tasksRes.data ?? []).length >= 2000) return { cleaned: 0 };
  const alive = new Set((tasksRes.data ?? []).map((t) => t.id));
  const cleaned = await mutateKb(caller.db, caller.userId, (kb) => {
    const nextMeta: typeof kb.taskMeta = {};
    let count = 0;
    for (const [tid, entry] of Object.entries(kb.taskMeta)) {
      if (!alive.has(tid)) {
        count += 1;
        continue;
      }
      if (entry.parentId && !alive.has(entry.parentId)) {
        count += 1;
        const { parentId: _drop, ...rest } = entry;
        nextMeta[tid] = { ...rest, updatedAt: new Date().toISOString() };
      } else {
        nextMeta[tid] = entry;
      }
    }
    return count > 0 ? { patch: { taskMeta: nextMeta }, result: count, touchUpdatedAt: true } : { result: 0 };
  });
  return { cleaned };
}

// 机主显式点击：把同主题已被新版替代的旧文档移入知识库回收站（软删，随时可恢复）。
export async function supersedeOldKnowledgeDoc(caller: Caller, ids: string[]): Promise<{ trashed: number }> {
  const clean = [...new Set(ids)].filter(Boolean).slice(0, 50);
  if (!clean.length) return { trashed: 0 };
  const { KnowledgeRepository } = await import('./knowledge-store.server');
  const res = await KnowledgeRepository.softDelete(caller.db, caller.userId, { ids: clean });
  return { trashed: res.count };
}

// 机主显式点击：安全清理零文件的非预置空文件夹（二次核验确无活跃文件才从 kb.folders 移除，绝不删除任何资料）。
export async function cleanEmptyFolders(
  caller: Caller,
  paths?: string[],
): Promise<{ removed: string[] }> {
  const matRes = await caller.db
    .from('workbench_materials')
    .select('category')
    .eq('kind', 'knowledge')
    .is('deleted_at', null)
    .limit(2000);
  if (matRes.error) throw new Error('核对知识库目录失败，请重试');
  // 达到扫描上限时拒绝批量清理，防止截断误判
  if ((matRes.data ?? []).length >= 2000) return { removed: [] };

  const nonEmpty = new Set<string>();
  for (const row of matRes.data ?? []) {
    const cat = cleanCategory(row.category ?? '');
    if (!cat) continue;
    const segs = cat.split('/');
    for (let i = 1; i <= segs.length; i += 1) {
      nonEmpty.add(segs.slice(0, i).join('/'));
    }
  }
  const presetRoots = new Set<string>(PRESET_CATEGORIES);
  const targetSet = paths?.length ? new Set(paths.map((p) => cleanCategory(p)).filter(Boolean)) : null;

  const removed = await mutateKb(caller.db, caller.userId, (kb) => {
    const keep: string[] = [];
    const drop: string[] = [];
    for (const raw of kb.folders) {
      const f = cleanCategory(raw);
      if (!f) continue;
      const eligible = !presetRoots.has(f) && !nonEmpty.has(f) && (!targetSet || targetSet.has(f));
      if (eligible) drop.push(f);
      else keep.push(raw);
    }
    return drop.length > 0 ? { patch: { folders: keep }, result: drop, touchUpdatedAt: true } : { result: [] as string[] };
  });

  return { removed };
}

// 机主显式点击：将自检发现的单步 SOP 一键转为可复用 Skill（默认保留原 SOP 不删）。
export async function convertAuditSopToSkill(
  caller: Caller,
  input: { playbookId: string; skillName?: string | undefined; removeSop?: boolean | undefined; overwrite?: boolean | undefined },
): Promise<{ skillId: string; skillName: string; removedSop: boolean }> {
  const { convertPlaybookToSkill } = await import('./methodology-store.server');
  return convertPlaybookToSkill(caller.db, caller.userId, input);
}

// 机主显式点击：释放卡死的超时执行锁，或将长期滞留的未启动草稿/卡住任务安全归档为「已取消」（绝不自动执行、不物理删除正文）。
export async function cleanupStaleTasks(
  caller: Caller,
  input: { ids: string[]; mode: 'release_lock' | 'archive' },
): Promise<{ updated: number; releasedIds: string[]; archivedIds: string[] }> {
  const clean = [...new Set(input.ids)].filter(Boolean).slice(0, 50);
  if (!clean.length) return { updated: 0, releasedIds: [], archivedIds: [] };

  const rowsRes = await caller.db
    .from('workbench_tasks')
    .select('id,revision,state')
    .in('id', clean);
  if (rowsRes.error) throw new Error('读取待清理任务失败，请重试');

  const releasedIds: string[] = [];
  for (const row of rowsRes.data ?? []) {
    const st = upgradeState(row.state);
    if (st.sample || !st.working) continue;
    try {
      const next = applyAction(st, {
        type: 'fail',
        message: input.mode === 'archive'
          ? '已由机主在工作台自检手动归档并释放超时锁'
          : '已由机主在工作台自检手动释放超时锁，可随时继续或重跑',
      });
      const saved = await caller.db.rpc('apply_workbench_task', {
        p_id: row.id,
        p_revision: row.revision,
        p_state: asJson(next),
        p_action: 'fail',
        p_results: asJson([]),
      });
      if (!saved.error) releasedIds.push(row.id);
    } catch { /* ignore optimistic conflict */ }
  }

  const archivedIds: string[] = [];
  if (input.mode === 'archive') {
    const existingIds = (rowsRes.data ?? []).filter((r) => !upgradeState(r.state).sample).map((r) => r.id);
    if (existingIds.length) {
      const kb = await readKb(caller.db);
      const toArchive = existingIds.filter((tid) => kb.taskMeta[tid]?.workflowStatus !== 'canceled');
      if (toArchive.length) {
        const res = await changeTaskLayout(
          caller.db,
          caller.userId,
          toArchive.map((id) => ({ id, workflowStatus: 'canceled' as const })),
          { reason: '工作台自检归档' },
        );
        if (res.changed > 0) archivedIds.push(...toArchive);
      }
    }
  }

  return {
    updated: input.mode === 'archive' ? new Set([...releasedIds, ...archivedIds]).size : releasedIds.length,
    releasedIds,
    archivedIds,
  };
}

// 机主显式点击：按统一命名规范批量更正任务标题（仅改 title，绝不触碰状态、产出或版本号）。
export async function applyTaskTitleFixes(
  caller: Caller,
  items: readonly { id: string; title: string }[],
): Promise<{ updated: number; renamed: { id: string; title: string }[] }> {
  return renameTasks(caller.db, caller.userId, items);
}

// 机主显式点击：清理重复旧任务（保留最新项；若旧卡名下挂有活跃子任务先自动迁挂到保留项，绝不产生孤儿父引用）。
export async function cleanDuplicateTasks(
  caller: Caller,
  input: { ids: string[]; mode: 'archive' | 'delete'; reparentMap?: Record<string, string> | undefined },
): Promise<{ cleaned: number; reparented: number; mode: 'archive' | 'delete' }> {
  const clean = [...new Set(input.ids)].filter(Boolean).slice(0, 50);
  if (!clean.length) return { cleaned: 0, reparented: 0, mode: input.mode };

  let reparented = 0;
  const reparentMap = input.reparentMap ?? {};
  if (Object.keys(reparentMap).length > 0) {
    const kb = await readKb(caller.db);
    const cleanSet = new Set(clean);
    const childMoves: { id: string; parentId: string }[] = [];
    for (const [childId, meta] of Object.entries(kb.taskMeta)) {
      if (cleanSet.has(childId)) continue;
      const targetParent = meta?.parentId ? reparentMap[meta.parentId] : undefined;
      if (targetParent && targetParent !== childId && !cleanSet.has(targetParent)) {
        childMoves.push({ id: childId, parentId: targetParent });
      }
    }
    if (childMoves.length > 0) {
      const moved = await changeTaskLayout(caller.db, caller.userId, childMoves, {
        reason: '清理重复旧任务时自动迁移子任务至保留母卡',
      });
      reparented = moved.changed;
    }
  }

  if (input.mode === 'delete') {
    const res = await deleteTasks(caller.db, caller.userId, clean, { withFiles: false });
    return { cleaned: res.count, reparented, mode: 'delete' };
  }
  const res = await changeTaskLayout(
    caller.db,
    caller.userId,
    clean.map((id) => ({ id, workflowStatus: 'canceled' as const })),
    { reason: '工作台自检清理重复旧任务' },
  );
  return { cleaned: res.changed, reparented, mode: 'archive' };
}

export interface CreateAuditRepairTaskResult {
  taskId: string;
  title: string;
  currentScore: number;
  projectedScore: number;
  scoreGain: number;
  totalIssues: number;
  sopId: string;
  sopTitle: string;
  reused: boolean;
}

// 机主显式点击「一键按 SOP 修复」：
// 实时重算健康自检与预计提分，幂等确保「工作台健康治理与提分」默认 SOP 就绪；
// 同治理范围存在未完成活跃修复任务时直接复用既有任务卡与主 Session（不重复建卡、不新开会话）；
// 仅在无活跃任务或显式 forceNew 时才建新卡，严格停在 confirming（第 0 步对齐理解）等待机主确认，绝不自动执行破坏性操作。
export async function createAuditRepairTask(
  caller: Caller,
  opts?: { board?: AuditBoard | null | undefined; skipProgression?: boolean | undefined; forceNew?: boolean | undefined },
): Promise<CreateAuditRepairTaskResult> {
  const report = await runWorkbenchAudit(caller);
  const targetBoard = opts?.board ?? null;
  const issueCount = targetBoard ? report.counts[targetBoard] : report.totalIssues;
  if (issueCount <= 0) {
    throw new Error('当前范围内已达到满分状态，没有需要修复的健康问题');
  }

  const [{ ensureSystemDefaultSops, loadActiveSystemSopForSurface }, stRes, pbRes] = await Promise.all([
    import('./system-default-sops.server'),
    caller.db.from('workbench_settings').select('kb').maybeSingle(),
    caller.db.from('workbench_playbooks').select('*').order('created_at', { ascending: false }).limit(200),
  ]);
  if (pbRes.error) throw new Error('读取工作台默认 SOP 失败，请重试');

  await ensureSystemDefaultSops(
    caller.db,
    caller.userId,
    (pbRes.data ?? []) as Parameters<typeof ensureSystemDefaultSops>[2],
    stRes.data?.kb ?? {},
  );
  const activeSop = await loadActiveSystemSopForSurface(caller.db, 'audit');

  const brief = buildAuditRepairTaskInput(report, {
    board: targetBoard,
    sopTitle: activeSop.title,
    sopSteps: activeSop.steps,
  });

  const kbNow = await readKb(caller.db);
  const scopeKey = auditScopeKey(targetBoard);

  if (!opts?.forceNew) {
    const recentRes = await caller.db
      .from('workbench_tasks')
      .select('id,title,revision,state,updated_at')
      .order('updated_at', { ascending: false })
      .limit(120);
    if (!recentRes.error && recentRes.data?.length) {
      const candidates = recentRes.data.map((row) => ({
        id: row.id,
        title: row.title,
        revision: row.revision,
        updated_at: row.updated_at,
        state: upgradeState(row.state),
      }));
      const existing = findActiveGovernanceTask(candidates, kbNow.taskMeta, activeSop.id, targetBoard);
      if (existing) {
        if (kbNow.taskMeta[existing.id]?.auditScope !== scopeKey) {
          await mutateKb(
            caller.db,
            caller.userId,
            (freshKb) => ({
              patch: {
                taskMeta: {
                  ...freshKb.taskMeta,
                  [existing.id]: {
                    ...(freshKb.taskMeta[existing.id] ?? {}),
                    auditScope: scopeKey,
                    updatedAt: new Date().toISOString(),
                  },
                },
              },
              result: undefined,
              touchUpdatedAt: true,
            }),
            { errorMessage: '记录治理任务范围失败' },
          ).catch(() => undefined);
        }

        const topSummary = brief.projection.items
          .slice(0, 3)
          .map((it) => `${it.label} ${it.count} 项`)
          .join('、');
        const refreshNote = `最新自检复核：当前 ${brief.projection.currentScore} 分 → 预计 ${brief.projection.projectedScore} 分，待处理 ${issueCount} 项${topSummary ? `（重点：${topSummary}）` : ''}`;
        const lastSupplement = existing.state.supplements[existing.state.supplements.length - 1] ?? '';
        const lastAnswerLine = (existing.state.answer ?? '').split('\n').at(-1)?.trim() ?? '';
        const alreadyHasRefresh =
          existing.state.status === 'confirming'
            ? lastAnswerLine === refreshNote
            : lastSupplement === refreshNote;
        const inputMatchesLatest =
          existing.state.supplements.length === 0 &&
          !(existing.state.answer ?? '').trim() &&
          existing.state.input.includes(`当前健康度：${brief.projection.currentScore} / 100 分`) &&
          existing.state.input.includes(`共 ${issueCount} 项待处理`) &&
          existing.state.input.includes(`全部修复后预计：${brief.projection.projectedScore} / 100 分`);

        // 若任务当前正在运行（state.working 非空），绝不抢写 state，避免与活步执行产生版本锁冲突
        if (!existing.state.working && !alreadyHasRefresh && !inputMatchesLatest) {
          try {
            if (
              existing.state.status === 'confirming' ||
              existing.state.status === 'running' ||
              existing.state.status === 'waiting'
            ) {
              const action =
                existing.state.status === 'confirming'
                  ? { type: 'supplement' as const, value: refreshNote }
                  : { type: 'attach' as const, ids: [] as string[], note: refreshNote };
              const next = applyAction(existing.state, action);
              await applyTaskState(
                caller.db,
                caller.userId,
                existing.id,
                existing.revision,
                action.type,
                next,
                existing.state,
                { fileOutputs: false },
              );
            }
          } catch {
            // 复核备注为最佳努力补充，乐观锁冲突绝不阻断复用返回
          }
        }

        return {
          taskId: existing.id,
          title: existing.title,
          currentScore: brief.projection.currentScore,
          projectedScore: brief.projection.projectedScore,
          scoreGain: brief.projection.scoreGain,
          totalIssues: issueCount,
          sopId: activeSop.id,
          sopTitle: activeSop.title,
          reused: true,
        };
      }
    }
  }

  const created = await createTask(caller.db, caller.userId, {
    title: brief.title,
    input: brief.input,
    playbookId: activeSop.id || null,
    project: brief.project,
    priority: brief.priority,
    horizon: brief.horizon,
  });

  await mutateKb(
    caller.db,
    caller.userId,
    (freshKb) => ({
      patch: {
        taskMeta: {
          ...freshKb.taskMeta,
          [created.row.id]: {
            ...(freshKb.taskMeta[created.row.id] ?? {}),
            auditScope: scopeKey,
            updatedAt: new Date().toISOString(),
          },
        },
      },
      result: undefined,
      touchUpdatedAt: true,
    }),
    { errorMessage: '记录治理任务范围失败' },
  ).catch(() => undefined);

  // 主引擎为 Antigravity（device）时不并发触发内置推进，交由任务确认页经幂等桥接队列单次派发
  if (!opts?.skipProgression && !isPrimaryDeviceEngine(kbNow.bridge.primaryEngine)) {
    void import('./task-execution.server')
      .then(({ triggerServerTaskProgression }) => triggerServerTaskProgression(caller, created.row.id))
      .catch(() => undefined);
  }

  return {
    taskId: created.row.id,
    title: created.row.title,
    currentScore: brief.projection.currentScore,
    projectedScore: brief.projection.projectedScore,
    scoreGain: brief.projection.scoreGain,
    totalIssues: issueCount,
    sopId: activeSop.id,
    sopTitle: activeSop.title,
    reused: false,
  };
}
