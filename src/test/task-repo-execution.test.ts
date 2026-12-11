import { describe, expect, it } from 'vitest';
import {
  applyAction,
  canBatchStartTask,
  initialTask,
  type TaskState,
  type WorkflowStep,
} from '@/lib/workbench-engine';
import {
  batchStartChildTasks,
  changeTaskLayout,
  commitTransition,
  createTask,
  deleteTasks,
  dispatchFanOutChildren,
  getTask,
  listTasksLightweight,
  restoreTaskLayout,
  stripHeavyTaskImages,
  TaskRevisionConflictError,
} from '@/lib/task-repo.server';
import {
  applyEngineAction,
  assembleReviseContext,
  assembleStepContext,
  assembleUnderstandContext,
  claimAndExecuteStep,
  claimAndExecuteUnderstand,
  reapStaleWorkAndJobs,
  tickTaskToRest,
} from '@/lib/task-execution.server';
import { kbShape } from '@/lib/settings-shape';

const USER = '00000000-0000-4000-8000-000000000001';
const SOP_ID = '11111111-1111-4111-8111-111111111111';
const SYS_SOP_ID = '99999999-9999-4999-8999-999999999999';
const PIC = { name: '配图.png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' };

const step = (id: string, o: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id,
  title: `步骤${id}`,
  detail: '说明',
  kind: 'work',
  requiresConfirmation: true,
  pauseOnQuestion: false,
  needs: [],
  output: '文档',
  ask: '',
  outputName: '',
  outputPath: '',
  skill: null,
  ...o,
});

function makeInMemoryDb(seed?: {
  tasks?: { id: string; title: string; state: TaskState; revision?: number; project?: string; priority?: string; horizon?: string }[];
  kb?: Record<string, unknown>;
  playbooks?: { id: string; owner_id?: string; title: string; purpose: string; status: string; current_version: number; revision: number; created_at: string }[];
  versions?: { id?: string; playbook_id: string; version: number; steps: WorkflowStep[]; created_at?: string }[];
  memories?: { id: string; playbook_id: string | null; target: string; category: string; rule: string; status: string; enabled: boolean; used_in: unknown; evidence: unknown }[];
}) {
  const tasks = new Map<string, Record<string, unknown>>();
  for (const t of seed?.tasks ?? []) {
    tasks.set(t.id, {
      id: t.id,
      owner_id: USER,
      title: t.title,
      project: t.project ?? '',
      priority: t.priority ?? 'medium',
      horizon: t.horizon ?? 'short',
      revision: t.revision ?? 1,
      state: t.state,
      created_at: '2026-12-09T00:00:00Z',
      updated_at: '2026-12-09T00:00:00Z',
    });
  }
  let kbRow: Record<string, unknown> = {
    owner_id: USER,
    kb: seed?.kb ?? {},
    updated_at: '2026-12-09T00:00:00Z',
  };
  const backups: Record<string, unknown>[] = [];
  const playbooks = seed?.playbooks ?? [];
  const versions = seed?.versions ?? [];
  const memories = seed?.memories ?? [];

  const query = (table: string) => {
    let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: unknown = null;
    let wantSingle: 'single' | 'maybe' | null = null;
    let rangeFrom = 0;
    let lim: number | null = null;
    const eqs: Record<string, unknown> = {};
    const ins: Record<string, unknown[]> = {};
    const neqs: Record<string, unknown> = {};

    const b: Record<string, unknown> = {
      select() { return b; },
      insert(v: unknown) { op = 'insert'; payload = v; return b; },
      update(v: unknown) { op = 'update'; payload = v; return b; },
      upsert(v: unknown) { op = 'upsert'; payload = v; return b; },
      delete() { op = 'delete'; return b; },
      eq(k: string, v: unknown) { eqs[k] = v; return b; },
      neq(k: string, v: unknown) { neqs[k] = v; return b; },
      in(k: string, vals: unknown[]) { ins[k] = vals; return b; },
      is() { return b; },
      order() { return b; },
      limit(n: number) { rangeFrom = 0; lim = n; return b; },
      range(from: number, to: number) { rangeFrom = from; lim = to - from + 1; return b; },
      single() { wantSingle = 'single'; return b; },
      maybeSingle() { wantSingle = 'maybe'; return b; },
      then(resolve: (v: unknown) => void) {
        const ret = (rows: unknown[]) => {
          const sliced = lim !== null ? rows.slice(rangeFrom, rangeFrom + lim) : rows.slice(rangeFrom);
          if (wantSingle === 'single') {
            return resolve(
              sliced[0]
                ? { data: sliced[0], error: null, count: rows.length }
                : { data: null, error: { message: 'not found' }, count: null },
            );
          }
          if (wantSingle === 'maybe') {
            return resolve({ data: sliced[0] ?? null, error: null, count: rows.length });
          }
          return resolve({ data: sliced, error: null, count: rows.length });
        };

        if (table === 'workbench_settings') {
          if (op === 'upsert') {
            kbRow = { ...kbRow, ...(payload as Record<string, unknown>) };
            return resolve({ data: kbRow, error: null });
          }
          return resolve({ data: kbRow, error: null });
        }
        if (table === 'workbench_tasks') {
          if (op === 'insert') {
            const p = payload as Record<string, unknown>;
            const id = (p['id'] as string) || crypto.randomUUID();
            const row = {
              id,
              owner_id: USER,
              title: p['title'] ?? '新任务',
              project: p['project'] ?? '',
              priority: p['priority'] ?? 'medium',
              horizon: p['horizon'] ?? 'short',
              revision: 1,
              state: p['state'],
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            };
            tasks.set(id, row);
            return ret([row]);
          }
          if (op === 'update') {
            const patch = payload as Record<string, unknown>;
            const ids = ins['id'] ? new Set(ins['id'] as string[]) : eqs['id'] ? new Set([eqs['id'] as string]) : null;
            const updated: unknown[] = [];
            for (const [id, row] of tasks) {
              if (!ids || ids.has(id)) {
                const next = { ...row, ...patch };
                tasks.set(id, next);
                updated.push(next);
              }
            }
            return ret(updated);
          }
          let list = [...tasks.values()];
          if (eqs['id']) list = list.filter((r) => r['id'] === eqs['id']);
          if (ins['id']) list = list.filter((r) => (ins['id'] as string[]).includes(r['id'] as string));
          if (neqs['project'] !== undefined) list = list.filter((r) => r['project'] !== neqs['project']);
          return ret(list);
        }
        if (table === 'workbench_task_layout_backups') {
          if (op === 'insert') {
            const p = payload as Record<string, unknown>;
            const row = {
              id: crypto.randomUUID(),
              owner_id: USER,
              reason: p['reason'] ?? '',
              snapshot: p['snapshot'],
              created_at: new Date().toISOString(),
            };
            backups.unshift(row);
            return ret([row]);
          }
          if (op === 'delete' && ins['id']) {
            const drop = new Set(ins['id'] as string[]);
            for (let i = backups.length - 1; i >= 0; i -= 1) {
              if (drop.has(backups[i]!['id'] as string)) backups.splice(i, 1);
            }
            return ret([]);
          }
          return ret(backups);
        }
        if (table === 'workbench_playbooks') {
          let list = [...playbooks];
          if (eqs['id']) list = list.filter((p) => p.id === eqs['id']);
          return ret(list);
        }
        if (table === 'workbench_versions') {
          let list = [...versions];
          if (eqs['playbook_id']) list = list.filter((v) => v.playbook_id === eqs['playbook_id']);
          if (eqs['version'] !== undefined) list = list.filter((v) => v.version === eqs['version']);
          if (ins['playbook_id']) list = list.filter((v) => (ins['playbook_id'] as string[]).includes(v.playbook_id));
          return ret(list);
        }
        if (table === 'workbench_memories') {
          let list = [...memories];
          if (eqs['target']) list = list.filter((m) => m.target === eqs['target']);
          if (eqs['enabled'] !== undefined) list = list.filter((m) => m.enabled === eqs['enabled']);
          if (ins['status']) list = list.filter((m) => (ins['status'] as string[]).includes(m.status));
          return ret(list);
        }
        return ret([]);
      },
    };
    return b;
  };

  const db = {
    from: (table: string) => query(table),
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === 'apply_workbench_task') {
        const id = args['p_id'] as string;
        const row = tasks.get(id);
        if (!row) return { data: null, error: { message: '没找到这件事' } };
        if (row['revision'] !== args['p_revision']) {
          return { data: null, error: { message: '这件事已在其他页面变化，请刷新后重试' } };
        }
        const nextRev = (row['revision'] as number) + 1;
        tasks.set(id, { ...row, state: args['p_state'], revision: nextRev });
        return { data: nextRev, error: null };
      }
      if (name === 'delete_workbench_tasks') {
        const ids = (args['p_ids'] as string[]) ?? [];
        let deleted = 0;
        for (const id of ids) {
          if (tasks.delete(id)) deleted += 1;
        }
        return { data: deleted, error: null };
      }
      return { data: null, error: null };
    },
  };

  return {
    db: db as never,
    tasks,
    backups,
    getKb: () => kbShape.parse(kbRow['kb']),
  };
}

describe('canBatchStartTask + TaskRepo + TaskExecution', () => {
  it('canBatchStartTask 准确覆盖全部 5 种拦截码与放行态', () => {
    const baseReady = applyAction(initialTask('子任务'), {
      type: 'understood',
      payload: {
        goal: 'g',
        materials: [],
        deliverables: ['d'],
        question: null,
        questionWhy: '',
        options: [],
        basis: 'b',
        materialIds: [],
        steps: [step('s1')],
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: 'SOP',
        sopSource: 'own',
      },
    });
    expect(canBatchStartTask(baseReady)).toEqual({ ok: true });
    expect(canBatchStartTask(initialTask('未理解'))).toMatchObject({ ok: false, code: 'not_ready' });

    const withQ = applyAction(initialTask('有问'), {
      type: 'understood',
      payload: {
        goal: 'g',
        materials: [],
        deliverables: ['d'],
        question: '选哪个？',
        questionWhy: '',
        options: ['A', 'B'],
        basis: 'b',
        materialIds: [],
        steps: [step('s1')],
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: 'SOP',
        sopSource: 'own',
      },
    });
    expect(canBatchStartTask(withQ)).toMatchObject({ ok: false, code: 'unanswered_question' });

    const risky = applyAction(initialTask('发布'), {
      type: 'understood',
      payload: {
        goal: 'g',
        materials: [],
        deliverables: ['d'],
        question: null,
        questionWhy: '',
        options: [],
        basis: 'b',
        materialIds: [],
        steps: [step('s1', { kind: 'publish' })],
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: 'SOP',
        sopSource: 'own',
      },
    });
    expect(canBatchStartTask(risky)).toMatchObject({ ok: false, code: 'risky_first_step' });

    const dirty = applyAction(baseReady, { type: 'step', stepId: 's1', patch: { detail: '改了' } });
    expect(canBatchStartTask(dirty)).toMatchObject({ ok: false, code: 'missing_sop' });

    const running = applyAction(baseReady, { type: 'start' });
    expect(canBatchStartTask(running)).toMatchObject({ ok: false, code: 'not_confirming' });
  });

  it('listTasksLightweight 剥离大体积 base64 配图，getTask 与 reapStaleWorkAndJobs 保留原图', async () => {
    const tid = '33333333-3333-4333-8333-333333333333';
    let st = applyAction(initialTask('带图任务'), {
      type: 'understood',
      payload: {
        goal: 'g',
        materials: [],
        deliverables: ['d'],
        question: null,
        questionWhy: '',
        options: [],
        basis: 'b',
        materialIds: [],
        steps: [step('s1'), step('s2')],
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: 'SOP',
        sopSource: 'own',
      },
    });
    st = applyAction(st, { type: 'start' });
    st = applyAction(st, { type: 'tick' });
    st = applyAction(st, { type: 'claim', target: 's1' });
    st = applyAction(st, {
      type: 'output',
      payload: {
        stepId: 's1',
        title: '图文成果',
        summary: 's',
        content: '',
        items: [{ title: '第1条', body: '正文' }],
        questions: [],
      },
    });
    st = applyAction(st, { type: 'itemImages', stepId: 's1', itemId: 's1-1', images: [PIC] });
    const dec = st.decisions.find((d) => !d.resolved)!;
    st = applyAction(st, { type: 'resolve', id: dec.id, option: dec.options[0]!.id });
    st = applyAction(st, { type: 'tick' });
    st = applyAction(st, { type: 'claim', target: 's2' });
    st = { ...st, images: [PIC], working: 's2', workingSince: '2026-12-09T00:00:00Z' };

    const stripped = stripHeavyTaskImages(st);
    expect(stripped.images).toEqual([]);
    expect(stripped.outputs[0]?.items[0]?.images).toBeUndefined();

    const mock = makeInMemoryDb({ tasks: [{ id: tid, title: '带图任务', state: st }] });
    const listRes = await listTasksLightweight(mock.db, USER);
    expect(listRes.tasks[0]?.state.images).toEqual([]);
    expect(listRes.tasks[0]?.state.outputs[0]?.items[0]?.images).toBeUndefined();

    const full = await getTask(mock.db, USER, tid);
    expect(full?.state.images).toHaveLength(1);
    expect(full?.state.outputs[0]?.items[0]?.images).toHaveLength(1);

    // 租约过期回收后仍完整保留原有配图
    const reaped = await reapStaleWorkAndJobs({ db: mock.db, userId: USER }, Date.parse('2026-12-09T01:00:00Z'));
    expect(reaped.reapedTasks).toBe(1);
    const afterReap = await getTask(mock.db, USER, tid);
    expect(afterReap?.state.working).toBeNull();
    expect(afterReap?.state.paused).toBe(true);
    expect(afterReap?.state.outputs[0]?.items[0]?.images).toHaveLength(1);
  });

  it('commitTransition 校验 revision 冲突，changeTaskLayout 先存快照，deleteTasks 清理 kb.taskMeta', async () => {
    const parentId = '44444444-4444-4444-8444-444444444444';
    const childId = '55555555-5555-4555-8555-555555555555';
    const mock = makeInMemoryDb({
      tasks: [{ id: parentId, title: '母任务', state: initialTask('母任务') }],
    });
    const child = await createTask(mock.db, USER, {
      input: '子任务',
      parentId,
      startAt: '2026-12-10',
      priority: 'high',
    });
    expect(mock.getKb().taskMeta[child.row.id]?.parentId).toBe(parentId);

    await expect(
      commitTransition(mock.db, USER, parentId, 999, (s) => ({ ...s, answer: 'x' })),
    ).rejects.toThrow(TaskRevisionConflictError);

    const layoutRes = await changeTaskLayout(mock.db, USER, [{ id: parentId, project: '核心项目', priority: 'high' }]);
    expect(layoutRes.changed).toBe(1);
    expect(mock.backups).toHaveLength(1);
    expect(mock.tasks.get(parentId)?.['project']).toBe('核心项目');

    const restored = await restoreTaskLayout(mock.db, USER, layoutRes.backupId!);
    expect(restored.restoredCount).toBe(1);
    expect(mock.tasks.get(parentId)?.['project']).toBe('');

    const delRes = await deleteTasks(mock.db, USER, [child.row.id]);
    expect(delRes.deletedIds).toEqual([child.row.id]);
    expect(mock.getKb().taskMeta[child.row.id]).toBeUndefined();

    // batchStartChildTasks 使用共享 canBatchStartTask
    const mock2 = makeInMemoryDb({
      tasks: [
        { id: parentId, title: '母', state: initialTask('母') },
        { id: childId, title: '卡住子', state: initialTask('卡住子') },
      ],
      kb: { taskMeta: { [childId]: { parentId } } },
    });
    const batch = await batchStartChildTasks(mock2.db, USER, parentId, [childId]);
    expect(batch.startedIds).toEqual([]);
    expect(batch.skipped[0]?.code).toBe('not_ready');
  });

  it('applyEngineAction 强制人工审批红线，assembleUnderstandContext 隔离 systemDefaultSops，assembleStepContext 过滤 preference', async () => {
    const tid = '66666666-6666-4666-8666-666666666666';
    const ready = applyAction(initialTask('测试红线'), {
      type: 'understood',
      payload: {
        goal: 'g',
        materials: [],
        deliverables: ['d'],
        question: null,
        questionWhy: '',
        options: [],
        basis: 'b',
        materialIds: [],
        steps: [step('s1', { requiresConfirmation: false })],
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: '业务SOP',
        sopSource: 'own',
      },
    });
    const mock = makeInMemoryDb({
      tasks: [{ id: tid, title: '测试红线', state: ready }],
      kb: { systemDefaultSops: { knowledge: SYS_SOP_ID } },
      playbooks: [
        { id: SOP_ID, title: '业务SOP', purpose: '业务用', status: 'fixed', current_version: 1, revision: 1, created_at: '2026-12-09T00:00:00Z' },
        { id: SYS_SOP_ID, title: '工作台默认SOP', purpose: '系统用', status: 'fixed', current_version: 1, revision: 1, created_at: '2026-12-09T00:00:00Z' },
      ],
      versions: [
        { playbook_id: SOP_ID, version: 1, steps: [step('s1')] },
        { playbook_id: SYS_SOP_ID, version: 1, steps: [step('sys1')] },
      ],
      memories: [
        { id: 'm1', playbook_id: null, target: 'preference', category: '表达语气', rule: '用大白话', status: 'confirmed', enabled: true, used_in: [], evidence: [] },
        { id: 'm2', playbook_id: null, target: 'sop', category: '其他', rule: '不应进入preference', status: 'confirmed', enabled: true, used_in: [], evidence: [] },
      ],
    });

    // agent 不能代点 start / resolve / sop
    await expect(applyEngineAction(mock.db, USER, tid, { type: 'start' }, 'agent')).rejects.toThrow('外部 Agent 或 AI 不能替机主确认');
    await expect(applyEngineAction(mock.db, USER, tid, { type: 'resolve', id: 'x', option: 'confirm' }, 'ai')).rejects.toThrow('外部 Agent 或 AI 不能替机主确认');
    // human 不能提交 systemAction
    await expect(applyEngineAction(mock.db, USER, tid, { type: 'claim', target: 's1' }, 'human')).rejects.toThrow();

    // assembleUnderstandContext 隔离了 systemDefaultSops
    const uCtx = await assembleUnderstandContext(mock.db, USER, tid);
    expect(uCtx.mine.map((m) => m.id)).toEqual([SOP_ID]);

    // human 启动并用 tickTaskToRest 推进到 pending_work
    await applyEngineAction(mock.db, USER, tid, { type: 'start' }, 'human');
    const ticked = await tickTaskToRest({ db: mock.db, userId: USER }, tid, { dispatchDevice: false });
    expect(ticked.restingAt).toBe('pending_work');
    expect(ticked.pendingStep?.id).toBe('s1');

    // assembleStepContext 只注入 target='preference'
    const sCtx = await assembleStepContext(mock.db, USER, tid, 's1', { runTools: false, recordPreferenceUse: false });
    expect(sCtx.activePrefs.map((p) => p.偏好要求)).toEqual(['用大白话']);

    // claimAndExecuteStep: 失败即停不自动重试
    const failedOutcome = await claimAndExecuteStep(mock.db, USER, tid, 's1', async () => {
      throw new Error('模拟模型失败');
    });
    expect(failedOutcome.ok).toBe(false);
    const pausedTask = await getTask(mock.db, USER, tid);
    expect(pausedTask?.state.paused).toBe(true);
    expect(pausedTask?.state.working).toBeNull();
    expect(pausedTask?.state.error).toContain('模拟模型失败');

    // claimAndExecuteUnderstand on fresh task
    const tid2 = '77777777-7777-4777-8777-777777777777';
    mock.tasks.set(tid2, {
      id: tid2,
      owner_id: USER,
      title: '新需求',
      project: '',
      priority: 'medium',
      horizon: 'short',
      revision: 1,
      state: initialTask('新需求'),
      created_at: '2026-12-09T00:00:00Z',
      updated_at: '2026-12-09T00:00:00Z',
    });
    const uRes = await claimAndExecuteUnderstand(mock.db, USER, tid2, async () => ({
      payload: {
        goal: '明确目标',
        materials: [],
        deliverables: ['成稿'],
        question: null,
        questionWhy: '',
        options: [],
        basis: '测试',
        materialIds: [],
        steps: [step('s1')],
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: '业务SOP',
        sopSource: 'own',
      },
      summaryPatch: { title: '明确后的标题' },
    }));
    expect(uRes.ok).toBe(true);
    expect((await getTask(mock.db, USER, tid2))?.state.understanding.ready).toBe(true);

    // assembleReviseContext 与 dispatchFanOutChildren
    let fanParentState = applyAction(ready, { type: 'start' });
    fanParentState = applyAction(fanParentState, { type: 'tick' });
    fanParentState = applyAction(fanParentState, { type: 'claim', target: 's1' });
    fanParentState = applyAction(fanParentState, {
      type: 'output',
      payload: {
        stepId: 's1',
        title: '选题列表',
        summary: 's',
        content: '',
        items: [{ title: '选题一', body: '正文内容' }],
        questions: [],
      },
    });
    const fanParentId = '88888888-8888-4888-8888-888888888888';
    mock.tasks.set(fanParentId, {
      id: fanParentId,
      owner_id: USER,
      title: '母任务',
      project: '内容',
      priority: 'high',
      horizon: 'short',
      revision: 1,
      state: fanParentState,
      created_at: '2026-12-09T00:00:00Z',
      updated_at: '2026-12-09T00:00:00Z',
    });
    const revCtx = await assembleReviseContext(mock.db, USER, fanParentId, 's1', 's1-1');
    expect(revCtx.item?.title).toBe('选题一');
    expect(revCtx.activePrefs.map((p) => p.偏好要求)).toEqual(['用大白话']);

    const fanRes = await dispatchFanOutChildren(mock.db, USER, fanParentId, {
      stepId: 's1',
      targetMode: 'sop',
      targetPlaybookId: SOP_ID,
      items: [{ itemId: 's1-1', title: '选题一', body: '正文内容', startAt: '2026-12-10T09:00' }],
    });
    expect(fanRes.created).toHaveLength(1);
    const childMeta = mock.getKb().taskMeta[fanRes.created[0]!.id];
    expect(childMeta?.parentId).toBe(fanParentId);
    expect(childMeta?.startAt).toBe('2026-12-10T09:00');
    // 幂等去重：再次派发同一条卡片应跳过
    const fanDup = await dispatchFanOutChildren(mock.db, USER, fanParentId, {
      stepId: 's1',
      targetMode: 'sop',
      targetPlaybookId: SOP_ID,
      items: [{ itemId: 's1-1', title: '选题一', body: '正文内容' }],
    });
    expect(fanDup.created).toHaveLength(0);
    expect(fanDup.skipped).toBe(1);
  });
});
