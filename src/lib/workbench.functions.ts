// 工作台 Web RPC 薄适配层（Phase 1b）：
// 仅保留 auth 中间件（requireUser）与 Zod 入参校验，全部领域规则与持久化均委托给 4 个深模块：
// - TaskRepo / TaskExecution（任务仓储、轻量列表、乐观锁、布局快照、扇出与状态推进）
// - MethodologyStore（SOP 隔离加载、全量版本、创建/改版/固化/回滚/采纳/转 Skill）
// - KnowledgeRepository（唯一文档写入、路径碰撞、软删/恢复/彻底删除）
// - TuningStore（偏好记忆增删改与审定结算）
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/integrations/supabase/types';
import { skillViewPrefSchema, sopViewPrefSchema } from './board-filters';
import { isPrimaryDeviceEngine, stripBridgeSecrets } from './device-bridge';
import { MAX_CHARS, MAX_FILES, cleanCategory } from './knowledge';
import { MEMORY_CATEGORIES } from './memory-preferences';
import { REMARK_LIMIT, remarkInputSchema } from './remark-graph';
import { requireUser } from './require-user';
import { kbShape } from './settings-shape';
import { skillRefSchema } from './skills';
import { SYSTEM_SOP_DEFS } from './system-default-sops';
import { DATETIME_RE, layoutChangeSchema, tasksViewPrefSchema } from './task-tree';
import { dropResultItem, imageRefSchema, stepSchema, upgradeState, userActionSchema } from './workbench-engine';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const MATERIAL_COLUMNS = 'id,owner_id,kind,category,title,content,alias,real_name,source,path,proposed_category,task_id,created_at,updated_at,deleted_at';
const MAX_MATERIAL_ROWS = MAX_FILES + 500;
const MANUAL = '手动调整';

export type MaterialRow = {
  id: string; owner_id: string; kind: string; category: string; title: string; content: string;
  alias: string; real_name: string; source: string; path: string; proposed_category: string | null;
  task_id: string | null; created_at: string; updated_at: string; deleted_at: string | null;
};

type Db = SupabaseClient<Database>;

export const getWorkspace = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ offset: z.number().int().nonnegative().default(0) }).parse(d))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    const [
      { listTasksLightweight },
      { loadBusinessPlaybooksWithSteps, seedSystemDefaults },
      { listMaterialsForWorkspaceSelfhost, selfDbUserId },
    ] = await Promise.all([
      import('./task-repo.server'),
      import('./methodology-store.server'),
      import('./selfhost-db.server'),
    ]);

    const selfUid = selfDbUserId(db);
    const loadWorkspaceMaterials = async (
      deleted: boolean,
    ): Promise<{ data: MaterialRow[] | null; error: { message: string } | null }> => {
      if (selfUid) {
        try {
          const rows = await listMaterialsForWorkspaceSelfhost(selfUid, deleted, MAX_MATERIAL_ROWS);
          return { data: rows as unknown as MaterialRow[], error: null };
        } catch (e) {
          return { data: null, error: { message: e instanceof Error ? e.message : '读取资料失败' } };
        }
      }
      const q = db.from('workbench_materials').select(MATERIAL_COLUMNS);
      const r = deleted
        ? await q.not('deleted_at' as never, 'is', null).order('deleted_at' as never, { ascending: false }).limit(MAX_MATERIAL_ROWS)
        : await q.is('deleted_at' as never, null).order('created_at', { ascending: true }).limit(MAX_MATERIAL_ROWS);
      return { data: (r.data ?? []) as unknown as MaterialRow[], error: r.error };
    };

    const [taskPage, resultsRes, loadedSops, settingsRes, activeMatsRes, chatRes, memoriesRes, trashedMatsRes] = await Promise.all([
      listTasksLightweight(db, context.userId, { offset: data.offset, limit: 50, withCount: true }),
      db.from('workbench_results').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(data.offset, data.offset + 49),
      loadBusinessPlaybooksWithSteps(db, context.userId, { includeSystemVersions: true }),
      db.from('workbench_settings').select('*').maybeSingle(),
      loadWorkspaceMaterials(false),
      db.from('workbench_chat_messages').select('id,surface,role,content,suggestions,created_at').is('task_id', null).order('created_at', { ascending: false }).limit(200),
      db.from('workbench_memories').select('*').order('updated_at', { ascending: false }).limit(200),
      loadWorkspaceMaterials(true),
    ]);

    for (const r of [resultsRes, settingsRes, activeMatsRes, chatRes, memoriesRes, trashedMatsRes]) {
      if (r.error) throw new Error(r.error.message);
    }

    const activeMats = (activeMatsRes.data ?? []).map((m) =>
      m.kind === 'knowledge' && m.content.length > 240 ? { ...m, content: m.content.slice(0, 240) } : m,
    );
    const trashedMats = (trashedMatsRes.data ?? []).map((m) =>
      m.kind === 'knowledge' && m.content.length > 240 ? { ...m, content: m.content.slice(0, 240) } : m,
    );

    let playbooks = loadedSops.allPlaybooks;
    let versions = loadedSops.versions;
    let settingsRow = settingsRes.data;
    let rawKb = settingsRow ? kbShape.parse(settingsRow.kb) : null;

    if (data.offset === 0) {
      const sysMap = rawKb?.systemDefaultSops;
      const pbIdSet = new Set(playbooks.map((p) => p.id));
      const missingSys = SYSTEM_SOP_DEFS.some((def) => {
        const id = sysMap?.[def.key];
        return !id || (playbooks.length < 200 && !pbIdSet.has(id));
      });
      if (missingSys) {
        const ensured = await seedSystemDefaults(db, context.userId, playbooks, settingsRow?.kb ?? {});
        if (ensured.createdPlaybooks.length) playbooks = [...ensured.createdPlaybooks, ...playbooks];
        if (ensured.createdVersions.length) {
          versions = [...(ensured.createdVersions as unknown as typeof versions), ...versions];
        }
        rawKb = ensured.updatedKb;
        if (!settingsRow) {
          const refreshed = await db.from('workbench_settings').select('*').maybeSingle();
          if (!refreshed.error && refreshed.data) settingsRow = refreshed.data;
        }
      }
      void import('./agent-snapshot.server').then(({ refreshLocalAgentSnapshotSafe }) => refreshLocalAgentSnapshotSafe(db)).catch(() => undefined);
      void import('./task-execution.server').then(({ reapStaleWorkAndJobs }) => reapStaleWorkAndJobs({ db, userId: context.userId })).catch(() => undefined);
    }

    const safeKb = rawKb ? { ...rawKb, bridge: stripBridgeSecrets(rawKb.bridge) } : null;
    return {
      tasks: taskPage.tasks.map((t) => ({ ...t, state: json(t.state) })) as unknown as Database['public']['Tables']['workbench_tasks']['Row'][],
      results: resultsRes.data ?? [],
      playbooks,
      versions,
      settings: settingsRow ? { ...settingsRow, kb: json(safeKb) } : null,
      // 知识库文件正文留在云端，页面只拿开头用于识别和搜索。
      materials: activeMats,
      taskCount: taskPage.count ?? 0,
      resultCount: resultsRes.count ?? 0,
      chat: (chatRes.data ?? []).reverse().map((m) => ({
        id: m.id,
        surface: m.surface,
        role: m.role,
        content: m.content,
        suggestions: z.array(z.string()).catch([]).parse(m.suggestions),
        created_at: m.created_at,
      })),
      memories: memoriesRes.data ?? [],
      trashedMaterials: trashedMats,
    };
  });

// 轻量工作台水位戳：跨标签页、跨设备同步或外部 Agent 改库后，仅凭摘要变化即可决定是否刷新。
export const getWorkspaceWatermark = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }) => {
  const { computeWorkspaceWatermark } = await import('./workspace-bundle.server');
  const watermark = await computeWorkspaceWatermark(context.supabase);
  return { watermark };
});

// 单任务完整详情：返回未剥离配图（state.images / keptImages / outputs[].items[].images）的完整任务行及其名下成果，
// 供任务执行页补全真实配图，并支持超出首屏 50 条的任务深链直达。
export const getTaskDetail = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    const { getTask } = await import('./task-repo.server');
    const [detail, resultsRes] = await Promise.all([
      getTask(db, context.userId, data.id, { includeMeta: false }),
      db
        .from('workbench_results')
        .select('*')
        .eq('task_id', data.id)
        .order('created_at', { ascending: false })
        .limit(200),
    ]);
    if (!detail) return null;
    if (resultsRes.error) throw new Error(resultsRes.error.message || '读取任务成果失败');
    return {
      task: {
        ...detail.row,
        state: json(detail.state),
      } as unknown as Database['public']['Tables']['workbench_tasks']['Row'],
      results: (resultsRes.data ?? []) as Database['public']['Tables']['workbench_results']['Row'][],
    };
  });

export const createTask = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      input: z.string().min(1).max(20000),
      playbookId: z.string().max(80).nullable().default(null),
      sample: z.boolean().default(false),
      materialIds: z.array(z.string().uuid()).max(20).default([]),
      images: z.array(imageRefSchema).max(3).default([]),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { createTask: createTaskInRepo } = await import('./task-repo.server');
    const created = await createTaskInRepo(context.supabase, context.userId, {
      input: data.input,
      playbookId: data.playbookId,
      sample: data.sample,
      materialIds: data.materialIds,
      images: data.images,
    });
    if (!data.sample) {
      void import('./task-execution.server')
        .then(({ triggerServerTaskProgression }) =>
          triggerServerTaskProgression({ db: context.supabase, userId: context.userId }, created.row.id),
        )
        .catch(() => undefined);
    }
    return created.row as unknown as Database['public']['Tables']['workbench_tasks']['Row'];
  });

export const mutateTask = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      id: z.string().uuid(),
      revision: z.number().int().nonnegative(),
      action: userActionSchema,
      remarks: z.array(remarkInputSchema).max(REMARK_LIMIT).default([]),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { applyEngineActionWithMeta, tickTaskToRest, triggerServerTaskProgression } = await import('./task-execution.server');
    const committed = await applyEngineActionWithMeta(context.supabase, context.userId, data.id, data.action, 'human', {
      expectedRevision: data.revision,
      fileOutputs: true,
    });
    if (!committed.changed) {
      return { ...committed.row, state: json(committed.state) } as unknown as Database['public']['Tables']['workbench_tasks']['Row'];
    }
    if (
      !committed.state.sample &&
      (data.action.type === 'back' ||
        data.action.type === 'redo' ||
        data.action.type === 'editItem' ||
        data.action.type === 'resolve')
    ) {
      const [{ log }, { recordMetricEvent }, { recordInteractionEvent }] = await Promise.all([
        import('./log.server'),
        import('./observability.server'),
        import('./telemetry.server'),
      ]);
      if (data.action.type === 'back') {
        const stepCount = committed.state.steps.length;
        log('info', 'ux.task.back', { stepCount });
        recordMetricEvent('ux_back', { route: '/tasks/:id' });
        void recordInteractionEvent({
          event: 'ux.task.back',
          route: '/tasks/:id',
          ok: true,
          meta: { backs: 1, count: stepCount },
        }).catch(() => undefined);
      } else if (data.action.type === 'redo') {
        log('info', 'ux.task.redo', {});
        recordMetricEvent('ux_redo', { route: '/tasks/:id' });
        void recordInteractionEvent({
          event: 'ux.task.redo',
          route: '/tasks/:id',
          ok: true,
          meta: { redos: 1 },
        }).catch(() => undefined);
      } else if (data.action.type === 'editItem') {
        log('info', 'ux.task.manual_edit', {});
        recordMetricEvent('ux_manual_edit', { route: '/tasks/:id' });
        void recordInteractionEvent({
          event: 'ux.task.manual_edit',
          route: '/tasks/:id',
          ok: true,
          meta: { edited: 1 },
        }).catch(() => undefined);
      } else if (data.action.type === 'resolve') {
        const actionId = data.action.id;
        const confirmedStep = committed.state.steps.find((st) => `confirm-${st.id}` === actionId);
        const confirmedOutput = confirmedStep
          ? committed.state.outputs.find((o) => o.stepId === confirmedStep.id)
          : undefined;
        if (confirmedStep && confirmedOutput) {
          const redoMarker = `重做「${confirmedStep.title}」`;
          const redosForStep = committed.state.activity.filter((a) => a.text.includes(redoMarker)).length;
          const editedCards = confirmedOutput.items.filter((i) => i.original !== undefined).length;
          const firstPass = editedCards === 0 && !confirmedOutput.edited && redosForStep === 0;
          log('info', 'ux.step.confirm', { firstPass, edited: editedCards, redos: redosForStep });
          if (firstPass) {
            recordMetricEvent('ux_first_pass', { route: '/tasks/:id' });
          }
          void recordInteractionEvent({
            event: 'ux.step.confirm',
            route: '/tasks/:id',
            ok: true,
            meta: { firstPass, edited: editedCards, redos: redosForStep },
          }).catch(() => undefined);
        }
      }
    }
    if (data.remarks.length && !committed.state.sample) {
      const { saveRemarks } = await import('./remarks.server');
      await saveRemarks(context.supabase, context.userId, data.id, committed.state, data.remarks);
    }

    let finalState = committed.state;
    let finalRev = committed.revision;
    if (!finalState.sample && !finalState.paused && finalState.status === 'running') {
      const rested = await tickTaskToRest(
        { db: context.supabase, userId: context.userId },
        data.id,
        { maxTicks: 5, dispatchDevice: false, allowBuiltinBackground: false },
      );
      if (rested.state) {
        finalState = rested.state;
        finalRev = rested.revision;
      }
    }

    if (
      !finalState.sample &&
      !finalState.paused &&
      (data.action.type === 'start' ||
        data.action.type === 'resolve' ||
        data.action.type === 'resume' ||
        data.action.type === 'redo' ||
        data.action.type === 'tick' ||
        data.action.type === 'reunderstand' ||
        data.action.type === 'answer')
    ) {
      triggerServerTaskProgression(
        { db: context.supabase, userId: context.userId },
        data.id,
        { allowBuiltinBackground: false },
      );
    }

    return {
      ...committed.row,
      state: json(finalState),
      revision: finalRev,
    } as unknown as Database['public']['Tables']['workbench_tasks']['Row'];
  });

const saveSkillProposalInput = z.object({
  proposalId: z.string().max(60).optional(),
  name: z.string().min(1).max(120),
  content: z.string().min(1).max(12000),
  stepIds: z.array(z.string().max(80)).max(20).default([]),
});

export const adoptSop = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      taskId: z.string().uuid(),
      revision: z.number().int().nonnegative(),
      mode: z.enum(['new', 'version', 'original', 'skill', 'save_skills']),
      title: z.string().max(120).default(''),
      targetId: z.string().uuid().optional(),
      force: z.boolean().default(false),
      saveSkills: z.array(saveSkillProposalInput).max(6).default([]),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { adoptSop: adoptSopInStore } = await import('./methodology-store.server');
    const res = await adoptSopInStore(context.supabase, context.userId, data);
    return {
      similar: res.similar,
      row: res.row ? { id: res.row.id, state: res.row.state, revision: res.row.revision } : null,
    };
  });

// 在知识库里手动加一个空的分类（文件夹），给产出物留位置。
export const addKnowledgeFolder = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ path: z.string().min(1).max(130) }).parse(d))
  .handler(async ({ data, context }) => {
    const path = cleanCategory(data.path);
    if (!path) throw new Error('分类名称不能为空');
    const { mutateKb } = await import('./kb-settings.server');
    const added = await mutateKb(
      context.supabase,
      context.userId,
      (kb) => {
        if (kb.folders.includes(path)) return { result: false };
        if (kb.folders.length >= 200) throw new Error('手动加的分类太多了，先整理一下再加');
        return { patch: { folders: [...kb.folders, path] }, result: true };
      },
      { errorMessage: '没有建成功，请重试' },
    );
    if (added) {
      const { mirrorIfLocal } = await import('./kb-mirror.server');
      await mirrorIfLocal(context.supabase, context.userId);
    }
    return { path };
  });

export const saveSettings = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      composer: z.string().max(20000).optional(),
      last_task_id: z.string().uuid().nullable().optional(),
      demo_mode: z.boolean().optional(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const r = await context.supabase.from('workbench_settings').upsert({
      owner_id: context.userId,
      updated_at: new Date().toISOString(),
      ...(data.composer !== undefined ? { composer: data.composer } : {}),
      ...(data.last_task_id !== undefined ? { last_task_id: data.last_task_id } : {}),
      ...(data.demo_mode !== undefined ? { demo_mode: data.demo_mode } : {}),
    });
    if (r.error) throw new Error(r.error.message);
    return { ok: true };
  });

export const saveResult = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      id: z.string().uuid(),
      content: z.string().max(60000),
      expectedContent: z.string().max(60000).optional(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    if (data.expectedContent !== undefined) {
      const cur = await context.supabase.from('workbench_results').select('content').eq('id', data.id).single();
      if (cur.error) throw new Error('没找到这份成果');
      if (cur.data.content !== data.expectedContent) throw new Error('这份成果已在其他页面更新，请刷新后再修改');
    }
    const r = await context.supabase.from('workbench_results').update({ content: data.content }).eq('id', data.id).select().single();
    if (r.error) throw new Error('没找到这份成果');
    return r.data;
  });

const materialInput = z.object({
  kind: z.enum(['business', 'client', 'knowledge']),
  source: z.string().max(200).optional(),
  path: z.string().max(300).default(''),
  category: z.string().max(130).default(''),
  title: z.string().min(1).max(120),
  content: z.string().max(40000),
  alias: z.string().max(40).default(''),
  real_name: z.string().max(40).default(''),
});

export const saveMaterial = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    materialInput.extend({ id: z.string().uuid().optional(), expectedUpdatedAt: z.string().optional() }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    const written = await KnowledgeRepository.writeDoc(
      context.supabase,
      context.userId,
      {
        ...(data.id ? { id: data.id } : {}),
        kind: data.kind,
        title: data.title,
        category: data.category,
        content: data.content,
        path: data.path,
        ...(data.source !== undefined ? { source: data.source } : {}),
        alias: data.alias,
        real_name: data.real_name,
        ...(data.expectedUpdatedAt ? { expectedUpdatedAt: data.expectedUpdatedAt } : {}),
        mode: 'create_new',
      },
      { onPathConflict: 'update', allowEmptyContent: true },
    );
    const rowRes = await context.supabase
      .from('workbench_materials')
      .select(MATERIAL_COLUMNS)
      .eq('id', written.id)
      .single();
    if (rowRes.error || !rowRes.data) throw new Error('资料没有保存成功，请重试');
    return rowRes.data as unknown as MaterialRow;
  });

export const deleteMaterial = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    await KnowledgeRepository.softDelete(context.supabase, context.userId, { ids: [data.id] });
    return { ok: true };
  });

export const importMaterials = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      source: z.string().max(200),
      rows: z
        .array(
          z.object({
            title: z.string().min(1).max(120),
            content: z.string().min(1).max(40000),
            alias: z.string().max(40),
            real_name: z.string().max(40),
            raw: z.record(z.string().max(300), z.string().max(20000)),
          }),
        )
        .min(1)
        .max(200),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    const res = await KnowledgeRepository.saveBatch(
      context.supabase,
      context.userId,
      data.rows.map((row) => ({
        kind: 'client' as const,
        title: row.title,
        content: row.content,
        alias: row.alias,
        real_name: row.real_name,
        raw: row.raw,
        source: data.source,
      })),
      { onPathConflict: 'clear', recordFolders: false },
    );
    return { count: res.items.length };
  });

export const getMaterialRaw = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const r = await context.supabase.from('workbench_materials').select('raw').eq('id', data.id).single();
    if (r.error) throw new Error('没找到这份资料');
    return { raw: z.record(z.string(), z.string()).nullable().catch(null).parse(r.data.raw) };
  });

export const getReview = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const r = await context.supabase
      .from('workbench_events')
      .select('action,detail,created_at')
      .eq('task_id', data.id)
      .order('created_at', { ascending: false })
      .limit(200);
    if (r.error) throw new Error(r.error.message);
    return r.data;
  });

export const changePlaybook = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      id: z.string().uuid().optional(),
      revision: z.number().int().default(0),
      title: z.string().min(1).max(120),
      purpose: z.string().max(500).optional(),
      steps: z.array(stepSchema).min(1).max(20),
      note: z.string().max(2000),
      rollback: z.number().int().positive().optional(),
      fix: z.boolean().optional(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const store = await import('./methodology-store.server');
    const db = context.supabase;
    if (!data.id) {
      const created = await store.createPlaybook(db, context.userId, {
        title: data.title,
        purpose: data.purpose,
        steps: data.steps,
        note: data.note,
        allowSimilar: true,
      });
      if (!created.created) throw new Error('SOP 没有存成功，请重试');
      return created.playbook;
    }
    if (data.fix) {
      return store.fixPlaybookVersion(db, context.userId, data.id, data.revision);
    }
    if (data.rollback) {
      return store.rollbackPlaybookVersion(db, context.userId, data.id, data.revision, data.rollback);
    }
    const saved = await store.saveDraftSteps(db, context.userId, {
      playbookId: data.id,
      revision: data.revision,
      steps: data.steps,
      note: data.note,
      ...(data.purpose !== undefined ? { purpose: data.purpose } : {}),
    });
    return { id: saved.id, current_version: saved.version };
  });

// 打开本地工作区后，把读到的文字文件对应进知识库：同一路径的文件更新内容，新文件新增。只存文字，不存文件本身。
export const syncKnowledge = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      workspace: z.string().max(200),
      files: z
        .array(
          z.object({
            path: z.string().min(1).max(500),
            title: z.string().min(1).max(120),
            content: z.string().min(1).max(MAX_CHARS),
            category: z.string().max(130),
          }),
        )
        .min(1)
        .max(100),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    const dedup = new Map<string, (typeof data.files)[number]>();
    for (const f of data.files) {
      const cleanContent = f.content.replace(/\u0000/g, '').trim();
      if (!cleanContent) continue;
      dedup.set(f.path, { ...f, title: f.title.replace(/\u0000/g, '').trim() || '未命名', content: cleanContent });
    }
    const batch = [...dedup.values()];
    if (!batch.length) return { added: 0, updated: 0 };

    const existing = await db
      .from('workbench_materials')
      .select('id,path,source')
      .eq('kind', 'knowledge')
      .is('deleted_at' as never, null)
      .in('path', batch.map((f) => f.path));
    if (existing.error) throw new Error('读取知识库失败，请重试');
    const existingByPath = new Map(existing.data.map((m) => [m.path, m]));
    const scopedPrefix = data.workspace.trim() ? `${data.workspace.trim()}/` : 'folder/';
    const resolvedMap = new Map<string, (typeof batch)[number]>();
    for (const f of batch) {
      const hit = existingByPath.get(f.path);
      const next = !hit || hit.source === data.workspace ? f : { ...f, path: `${scopedPrefix}${f.path}`.slice(0, 500) };
      resolvedMap.set(next.path, next);
    }

    const { KnowledgeRepository } = await import('./knowledge-store.server');
    const res = await KnowledgeRepository.saveBatch(
      db,
      context.userId,
      [...resolvedMap.values()].map((f) => ({
        kind: 'knowledge' as const,
        path: f.path,
        title: f.title,
        content: f.content,
        category: f.category,
        source: data.workspace,
      })),
      { onPathConflict: 'update', preserveTitleOnPathMatch: true, recordFolders: false },
    );
    return { added: res.added, updated: res.updated };
  });

export const setWorkspaceName = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      workspace: z.string().min(1).max(200),
      merge: z.object({ root: z.string().max(200), prefix: z.string().max(300) }).optional(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    if (data.merge) {
      const old = await db
        .from('workbench_materials')
        .select('id,path')
        .eq('kind', 'knowledge')
        .eq('source', data.merge.root)
        .neq('path', '')
        .is('deleted_at' as never, null)
        .limit(MAX_MATERIAL_ROWS);
      if (old.error) throw new Error('读取已连接的文件夹失败，请重试');
      const now = new Date().toISOString();
      for (const m of old.data) {
        const r = await db
          .from('workbench_materials')
          .update({ path: `${data.merge.prefix}${m.path}`.slice(0, 500), source: data.workspace, updated_at: now })
          .eq('id', m.id);
        if (r.error) throw new Error('合并文件夹没有完成，请再连接一次');
      }
    }
    const { mutateKb } = await import('./kb-settings.server');
    await mutateKb(db, context.userId, (kb) => {
      let roots = kb.roots.length ? kb.roots : kb.workspace ? [kb.workspace] : [];
      if (data.merge) roots = roots.filter((x) => x !== data.merge?.root);
      if (!roots.includes(data.workspace)) roots = [...roots, data.workspace].slice(-30);
      return { patch: { roots, workspace: data.workspace }, result: undefined };
    });
    return { ok: true };
  });

export const moveKnowledge = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid(), category: z.string().max(130), proposal: z.boolean() }).parse(d))
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    await KnowledgeRepository.moveOrRenamePath(context.supabase, context.userId, {
      kind: 'move_file',
      id: data.id,
      category: data.category,
      proposal: data.proposal,
    });
    return { ok: true };
  });

export const settleKnowledge = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ accept: z.boolean() }).parse(d))
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    await KnowledgeRepository.moveOrRenamePath(context.supabase, context.userId, {
      kind: 'settle_proposals',
      accept: data.accept,
    });
    return { ok: true };
  });

export const searchKnowledge = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ q: z.string().min(2).max(60) }).parse(d))
  .handler(async ({ data, context }) => {
    const q = data.q.replace(/[,()%_\\"*]/g, ' ').trim();
    if (q.length < 2) return [];
    const r = await context.supabase
      .from('workbench_materials')
      .select('id,content')
      .is('deleted_at' as never, null)
      .or(`title.ilike.%${q}%,path.ilike.%${q}%,content.ilike.%${q}%`)
      .limit(30);
    if (r.error) throw new Error('搜索没有成功，请重试');
    return r.data.map((m) => {
      const at = m.content.indexOf(q);
      return { id: m.id, snippet: at >= 0 ? m.content.slice(Math.max(0, at - 30), at + 60).replace(/\s+/g, ' ') : '' };
    });
  });

export const changeTaskLayout = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ changes: z.array(layoutChangeSchema).min(1).max(2000), reason: z.string().max(200).default(MANUAL) }).parse(d))
  .handler(async ({ data, context }) => {
    const { changeTaskLayout: changeLayoutInRepo } = await import('./task-repo.server');
    const res = await changeLayoutInRepo(context.supabase, context.userId, data.changes, { reason: data.reason || MANUAL });
    return { changed: res.changed };
  });

export const saveViewPrefs = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ board: z.enum(['tasks', 'playbooks', 'skills']), pref: z.unknown().nullable() }).parse(d))
  .handler(async ({ data, context }) => {
    const { mutateKb } = await import('./kb-settings.server');
    const nextPrefs = await mutateKb(
      context.supabase,
      context.userId,
      (kb) => {
        const next = { ...kb.viewPrefs };
        if (data.pref === null) {
          delete next[data.board];
        } else if (data.board === 'tasks') {
          next.tasks = tasksViewPrefSchema.parse(data.pref);
        } else if (data.board === 'playbooks') {
          next.playbooks = sopViewPrefSchema.parse(data.pref);
        } else {
          next.skills = skillViewPrefSchema.parse(data.pref);
        }
        return { patch: { viewPrefs: next }, result: next };
      },
      { errorMessage: '展示规则没有保存成功，请重试' },
    );
    return { viewPrefs: nextPrefs };
  });

export const listLayoutBackups = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }) => {
  const r = await context.supabase
    .from('workbench_task_layout_backups')
    .select('id,reason,created_at,snapshot')
    .order('created_at', { ascending: false })
    .limit(20);
  if (r.error) throw new Error('读取备份失败，请重试');
  return r.data.map((b) => ({
    id: b.id,
    reason: b.reason,
    created_at: b.created_at,
    count: Array.isArray(b.snapshot) ? b.snapshot.length : 0,
  }));
});

export const restoreLayout = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { restoreTaskLayout } = await import('./task-repo.server');
    const res = await restoreTaskLayout(context.supabase, context.userId, data.id);
    return { changed: res.changed };
  });

export const clearChat = createServerFn({ method: 'POST' }).middleware([requireUser]).handler(async ({ context }) => {
  const r = await context.supabase.from('workbench_chat_messages').delete().eq('owner_id', context.userId);
  if (r.error) throw new Error('没有清空成功，请重试');
  const { mutateKb } = await import('./kb-settings.server');
  await mutateKb(context.supabase, context.userId, (kb) => (kb.chatSessions.length ? { patch: { chatSessions: [] }, result: undefined } : { result: undefined })).catch(() => undefined);
  return { ok: true };
});

export const deleteTasks = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(200), withFiles: z.boolean().default(false) }).parse(d))
  .handler(async ({ data, context }) => {
    const { deleteTasks: deleteTasksInRepo } = await import('./task-repo.server');
    const res = await deleteTasksInRepo(context.supabase, context.userId, data.ids, { withFiles: data.withFiles });
    return { count: res.count };
  });

export const deleteResult = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    const res = await db.from('workbench_results').select('id,task_id,title').eq('id', data.id).single();
    if (res.error) throw new Error('没找到这份成果');
    const task = res.data.task_id ? await db.from('workbench_tasks').select('*').eq('id', res.data.task_id).maybeSingle() : { data: null };
    const prev = task.data ? upgradeState(task.data.state) : null;
    const next = prev ? dropResultItem(prev, res.data.title) : null;
    const changed = !!task.data && !!next && next !== prev;
    const r = await db.rpc(
      'delete_workbench_result',
      changed ? { p_id: data.id, p_task_id: task.data!.id, p_revision: task.data!.revision, p_state: json(next) } : { p_id: data.id },
    );
    if (r.error) throw new Error(r.error.message.includes('其他页面') ? r.error.message : '删除失败，请重试');
    return { task: changed ? { ...task.data!, state: json(next), revision: r.data } : null };
  });

export const deletePlaybook = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { deletePlaybook: deletePlaybookInStore } = await import('./methodology-store.server');
    await deletePlaybookInStore(context.supabase, context.userId, data.id);
    return { ok: true };
  });

export const restoreSystemDefaultSopFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ key: z.enum(['knowledge', 'sop', 'tasks', 'audit']) }).parse(d))
  .handler(async ({ data, context }) => {
    const { restoreSystemDefaultSop } = await import('./system-default-sops.server');
    return restoreSystemDefaultSop(context.supabase, context.userId, data.key);
  });

export const deleteMaterials = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(MAX_MATERIAL_ROWS) }).parse(d))
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    const res = await KnowledgeRepository.softDelete(context.supabase, context.userId, { ids: data.ids });
    return { count: res.count };
  });

export const deleteCategory = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ path: z.string().min(1).max(130) }).parse(d))
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    const res = await KnowledgeRepository.softDelete(context.supabase, context.userId, { categoryPath: data.path });
    return { count: res.count };
  });

export const restoreMaterials = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(MAX_MATERIAL_ROWS) }).parse(d))
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    return KnowledgeRepository.restoreFromTrash(context.supabase, context.userId, data.ids);
  });

export const purgeMaterials = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(MAX_MATERIAL_ROWS) }).parse(d))
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    return KnowledgeRepository.purgeDeleted(context.supabase, context.userId, { ids: data.ids });
  });

export const emptyTrash = createServerFn({ method: 'POST' }).middleware([requireUser]).handler(async ({ context }) => {
  const { KnowledgeRepository } = await import('./knowledge-store.server');
  return KnowledgeRepository.purgeDeleted(context.supabase, context.userId);
});

export const createKnowledgeFile = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      title: z.string().trim().min(1).max(120),
      content: z.string().trim().min(1).max(MAX_CHARS),
      category: z.string().max(130).default(''),
      source: z.string().trim().max(200).default(''),
      path: z.string().trim().max(300).default(''),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    const written = await KnowledgeRepository.writeDoc(
      context.supabase,
      context.userId,
      {
        kind: 'knowledge',
        title: data.title,
        content: data.content,
        category: data.category,
        source: data.source || '手动新建',
        path: data.path,
        mode: 'create_new',
      },
      { onPathConflict: 'suffix' },
    );
    const rowRes = await context.supabase
      .from('workbench_materials')
      .select(MATERIAL_COLUMNS)
      .eq('id', written.id)
      .single();
    if (rowRes.error || !rowRes.data) throw new Error('文件没有保存成功，请重试');
    return rowRes.data as unknown as MaterialRow;
  });

export const suggestKnowledgePlacement = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ title: z.string().trim().max(120).default(''), content: z.string().trim().min(1).max(8000) }).parse(d))
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    const [st, ms] = await Promise.all([
      db.from('workbench_settings').select('kb').maybeSingle(),
      db.from('workbench_materials').select('category').eq('kind', 'knowledge').is('deleted_at' as never, null).limit(500),
    ]);
    const kb = kbShape.parse(st.data?.kb ?? {});
    const { knownPaths } = await import('./knowledge');
    const catRows = (ms.data ?? []) as unknown as { category: string }[];
    const existing = knownPaths(catRows.map((m) => m.category), kb.folders);
    const { runL3Json } = await import('./cognitive-l3.server');
    const schema = z.object({
      category: z.string().min(1).max(130),
      isNewFolder: z.boolean().default(false),
      reason: z.string().min(1).max(180),
      alternatives: z.array(z.string().min(1).max(130)).max(3).default([]),
    });
    const jsonSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['category', 'isNewFolder', 'reason', 'alternatives'],
      properties: {
        category: { type: 'string' },
        isNewFolder: { type: 'boolean' },
        reason: { type: 'string' },
        alternatives: { type: 'array', items: { type: 'string' } },
      },
    };
    const l3 = await runL3Json(
      { db, userId: context.userId },
      {
        name: 'knowledge_suggest_placement',
        system: '你是知识库整理助手。根据用户刚写的标题和内容，结合已有文件夹列表，给出最合适的归档文件夹路径（用“/”分隔，最多4层）。优先使用已有文件夹；如果确实不适合任何已有文件夹，可以建议新建一个清晰简短的文件夹路径，并把 isNewFolder 设为 true。只给简洁客观的理由，不要编造事实。',
        user: { 已有文件夹: existing, 标题: data.title || '未命名', 内容: data.content.slice(0, 3000) },
        schema: jsonSchema,
        parse: (v) => schema.parse(v),
      },
    );
    if (!l3.ok) {
      const category = existing[0] || '未分类';
      return {
        category,
        isNewFolder: false,
        reason: l3.reason,
        alternatives: existing.slice(1, 3),
      };
    }
    const out = l3.data;
    const category = cleanCategory(out.category) || '未分类';
    const alternatives = [...new Set(out.alternatives.map(cleanCategory).filter((x) => x && x !== category))].slice(0, 3);
    return { category, isNewFolder: !existing.includes(category), reason: out.reason, alternatives };
  });

export const wipeMyData = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ confirm: z.literal('删除全部') }).parse(d))
  .handler(async ({ context }) => {
    const r = await context.supabase.rpc('wipe_workbench_data');
    if (r.error) throw new Error('没有清空成功，什么都没有删，请重试');
    return { ok: true };
  });

export const getMaterialText = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const r = await context.supabase.from('workbench_materials').select('content,updated_at').eq('id', data.id).single();
    if (r.error) throw new Error('没找到这份文件');
    return { content: r.data.content, updated_at: r.data.updated_at };
  });

export const saveMaterialText = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      id: z.string().uuid(),
      content: z.string().min(1).max(MAX_CHARS),
      title: z.string().trim().min(1).max(120).optional(),
      category: z.string().max(130).optional(),
      expectedUpdatedAt: z.string().optional(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { KnowledgeRepository } = await import('./knowledge-store.server');
    await KnowledgeRepository.writeDoc(context.supabase, context.userId, {
      id: data.id,
      kind: 'knowledge',
      content: data.content,
      ...(data.title !== undefined ? { title: data.title } : {}),
      ...(data.category !== undefined ? { category: data.category } : {}),
      ...(data.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: data.expectedUpdatedAt } : {}),
    });
    return { ok: true };
  });

export const saveMemory = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      id: z.string().uuid().optional(),
      playbookId: z.string().uuid().nullable().optional(),
      playbookTitle: z.string().max(120).optional(),
      stepId: z.string().max(80).optional(),
      stepTitle: z.string().max(120).optional(),
      category: z.string().max(40).default('表达语气'),
      rule: z.string().min(2).max(600),
      rationale: z.string().max(600).optional(),
      enabled: z.boolean().optional(),
      signal: z.enum(['positive', 'negative']).optional(),
      exemplarRef: z.string().max(160).optional(),
      exemplarSnippet: z.string().max(800).optional(),
      taskId: z.string().uuid().nullable().optional(),
      target: z.enum(['preference', 'sop', 'knowledge', 'skill']).optional(),
      status: z.enum(['pending', 'confirmed']).optional(),
      said: z.string().max(2000).optional(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { saveManualMemory } = await import('./tuning-store.server');
    return saveManualMemory(context.supabase, context.userId, data);
  });

export const settleMemory = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      id: z.string().uuid(),
      status: z.enum(['pending', 'confirmed', 'dismissed']).optional(),
      enabled: z.boolean().optional(),
      rule: z.string().min(2).max(600).optional(),
      category: z.enum(MEMORY_CATEGORIES).optional(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { settleTuningItem } = await import('./tuning-store.server');
    const db = context.supabase;
    if (data.status === 'confirmed') {
      return (await settleTuningItem(db, context.userId, { id: data.id, action: 'confirm', rule: data.rule, category: data.category })).memory;
    }
    if (data.status === 'dismissed') {
      return (await settleTuningItem(db, context.userId, { id: data.id, action: 'dismiss' })).memory;
    }
    if (data.status === 'pending') {
      return (await settleTuningItem(db, context.userId, { id: data.id, action: 'restore' })).memory;
    }
    if (data.enabled !== undefined && data.rule === undefined && data.category === undefined) {
      return (await settleTuningItem(db, context.userId, { id: data.id, action: 'toggle', enabled: data.enabled })).memory;
    }
    const patch: Database['public']['Tables']['workbench_memories']['Update'] = { updated_at: new Date().toISOString() };
    if (data.enabled !== undefined) patch.enabled = data.enabled;
    if (data.rule !== undefined) patch.rule = data.rule.trim();
    if (data.category !== undefined) patch.category = data.category;
    const r = await db.from('workbench_memories').update(patch).eq('id', data.id).select('*').single();
    if (r.error) throw new Error('没有更新成功，请重试');
    return r.data;
  });

export const adoptMemoryToSop = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      id: z.string().uuid(),
      playbookId: z.string().uuid().optional(),
      newSopTitle: z.string().trim().min(1).max(120).optional(),
      rule: z.string().min(2).max(600).optional(),
      category: z.enum(MEMORY_CATEGORIES).optional(),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { adoptMemoryToSop: adoptMemoryToSopInStore } = await import('./methodology-store.server');
    return adoptMemoryToSopInStore(context.supabase, context.userId, data);
  });

export const deleteMemory = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { deleteTuningItem } = await import('./tuning-store.server');
    return deleteTuningItem(context.supabase, context.userId, data.id);
  });

export const convertPlaybookToSkill = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      playbookId: z.string().uuid(),
      skillName: z.string().max(120).optional(),
      removeSop: z.boolean().default(false),
      overwrite: z.boolean().default(false),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { convertPlaybookToSkill: convertInStore } = await import('./methodology-store.server');
    return convertInStore(context.supabase, context.userId, data);
  });

const fanOutItemInputSchema = z.object({
  itemId: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  body: z.string().max(60000),
  startAt: z.string().regex(DATETIME_RE).nullable().optional(),
  dueDate: z.string().regex(DATETIME_RE).nullable().optional(),
});

export const dispatchFanOutChildren = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({
      sourceTaskId: z.string().uuid(),
      stepId: z.string().min(1).max(80),
      targetMode: z.enum(['sop', 'skill']).default('sop'),
      targetPlaybookId: z.string().uuid().nullable().optional(),
      targetSkills: z.array(skillRefSchema).max(6).default([]),
      inheritProject: z.boolean().default(true),
      inheritPriority: z.boolean().default(true),
      items: z.array(fanOutItemInputSchema).min(1).max(30),
    }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { dispatchFanOutChildren: dispatchInRepo } = await import('./task-repo.server');
    return dispatchInRepo(context.supabase, context.userId, data.sourceTaskId, {
      stepId: data.stepId,
      targetMode: data.targetMode,
      targetPlaybookId: data.targetPlaybookId,
      targetSkills: data.targetSkills,
      inheritProject: data.inheritProject,
      inheritPriority: data.inheritPriority,
      items: data.items,
    });
  });

export const batchStartChildTasks = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ parentTaskId: z.string().uuid(), childIds: z.array(z.string().uuid()).min(1).max(30) }).parse(d))
  .handler(async ({ data, context }) => {
    const { batchStartChildTasks: batchStartInRepo } = await import('./task-repo.server');
    const res = await batchStartInRepo(context.supabase, context.userId, data.parentTaskId, data.childIds);
    if (res.startedIds.length > 0) {
      void import('./task-execution.server')
        .then(({ triggerServerTaskProgression }) => {
          for (const cid of res.startedIds) {
            triggerServerTaskProgression({ db: context.supabase, userId: context.userId }, cid, { allowBuiltinBackground: true });
          }
        })
        .catch(() => undefined);
    }
    return {
      startedIds: res.startedIds,
      skipped: res.skipped.map(({ id, title, reason }) => ({ id, title, reason })),
    };
  });
