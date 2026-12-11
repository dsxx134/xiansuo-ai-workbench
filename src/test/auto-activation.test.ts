import { describe, expect, it } from 'vitest';
import {
  AUTO_ACTIVATION_SCAN_INTERVAL_MS,
  buildAutoActivationSlotKey,
  evaluateDueTaskActivation,
  parseShanghaiDateTimeMs,
  pruneActivationRuns,
  type AutoActivationRun,
} from '@/lib/auto-activation';
import {
  failBridgeJob,
  getPublicBridgeState,
  recordDeviceHeartbeat,
  registerBridgeDevice,
  saveOwnerNotifyConfig,
  scanAndDispatchDueTasks,
  setTaskAutoActivate,
  updatePrimaryEngine,
} from '@/lib/bridge.server';
import { DEFAULT_PRIMARY_ENGINE, DEFAULT_PRIMARY_ENGINE_MODEL, type PrimaryEngineConfig } from '@/lib/device-bridge';
import { kbShape } from '@/lib/settings-shape';
import { applyAction, initialTask, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';

const USER = '00000000-0000-4000-8000-000000000001';
const SOP_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const DEV_PRIMARY = '22222222-2222-4222-8222-222222222222';
const DEV_CUSTOM = '44444444-4444-4444-8444-444444444444';

function makeWorkStep(overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id: 's1',
    title: '只读资料整理',
    detail: '汇总已有资料并起草结构化初稿',
    kind: 'work',
    requiresConfirmation: true,
    pauseOnQuestion: false,
    needs: [],
    ask: '',
    output: '文档',
    outputName: '初稿',
    outputPath: '',
    skill: null,
    executor: null,
    ...overrides,
  };
}

function makeRunningTask(steps: WorkflowStep[] = [makeWorkStep()]): TaskState {
  let st = initialTask('整理本周进展摘要');
  st = applyAction(st, {
    type: 'understood',
    payload: {
      goal: '产出一份结构化摘要初稿',
      materials: [],
      deliverables: ['摘要文档'],
      question: null,
      questionWhy: '',
      options: [],
      basis: 'SOP',
      materialIds: [],
      steps,
      playbookId: SOP_ID,
      playbookVersion: 1,
      playbookTitle: '标准整理 SOP',
      sopSource: 'own',
    },
  });
  return applyAction(st, { type: 'start' });
}

const primaryEngine: PrimaryEngineConfig = {
  ...DEFAULT_PRIMARY_ENGINE,
  mode: 'device',
  deviceId: DEV_PRIMARY,
  agentId: 'agy-app',
  model: DEFAULT_PRIMARY_ENGINE_MODEL,
};

function makeMockDb(initialKb: unknown = {}, initialTaskState?: TaskState) {
  let kbRow: Record<string, unknown> = { owner_id: USER, kb: initialKb, updated_at: new Date().toISOString() };
  let taskRow = initialTaskState
    ? {
        id: TASK_ID,
        owner_id: USER,
        title: '定时汇总初稿',
        state: initialTaskState,
        revision: 1,
        project: '常规',
        priority: 'medium',
        horizon: 'short',
      }
    : null;

  const queryBuilder = (table: string) => {
    let op: 'select' | 'upsert' | 'update' | 'insert' = 'select';
    let patch: Record<string, unknown> = {};
    let wantSingle = false;
    const filters: Record<string, unknown> = {};
    const b: Record<string, unknown> = {
      select() { return b; },
      upsert(v: Record<string, unknown>) { op = 'upsert'; patch = v; return b; },
      update(v: Record<string, unknown>) { op = 'update'; patch = v; return b; },
      insert() { op = 'insert'; return b; },
      eq(k: string, v: unknown) { filters[k] = v; return b; },
      in() { return b; },
      neq() { return b; },
      is() { return b; },
      order() { return b; },
      limit() { return b; },
      maybeSingle() { wantSingle = true; return b; },
      single() { wantSingle = true; return b; },
      then(resolve: (v: unknown) => void) {
        if (table === 'workbench_settings') {
          if (op === 'upsert') {
            kbRow = { ...kbRow, ...patch };
          }
          return resolve({ data: kbRow, error: null });
        }
        if (table === 'workbench_tasks') {
          if (op === 'update' && taskRow) {
            taskRow = { ...taskRow, ...patch };
            return resolve({ data: taskRow, error: null });
          }
          if (filters['id'] && taskRow && filters['id'] !== taskRow.id) {
            return resolve({ data: wantSingle ? null : [], error: null });
          }
          return resolve({ data: wantSingle ? taskRow : taskRow ? [taskRow] : [], error: null });
        }
        return resolve({ data: [], error: null });
      },
    };
    return b;
  };

  const db = {
    from(table: string) {
      return queryBuilder(table);
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === 'apply_workbench_task' && taskRow) {
        if (args['p_revision'] !== taskRow.revision) return { data: null, error: { message: 'revision conflict' } };
        taskRow = {
          ...taskRow,
          state: args['p_state'] as TaskState,
          revision: taskRow.revision + 1,
        };
        return { data: taskRow.revision, error: null };
      }
      return { data: null, error: null };
    },
  };

  return {
    caller: { db: db as never, userId: USER },
    getTaskRow: () => taskRow,
    getKb: () => kbShape.parse(kbRow['kb']),
  };
}

describe('auto-activation pure rules', () => {
  it('parses Asia/Shanghai schedule datetimes and rejects invalid calendar dates', () => {
    expect(parseShanghaiDateTimeMs('2026-12-10T21:15')).toBe(Date.parse('2026-12-10T13:15:00.000Z'));
    expect(parseShanghaiDateTimeMs('2026-12-10')).toBe(Date.parse('2026-12-10T01:00:00.000Z'));
    expect(parseShanghaiDateTimeMs('2026-02-30T10:00')).toBeNull();
    expect(parseShanghaiDateTimeMs('')).toBeNull();
  });

  it('activates a due read-only/draft work step and builds an idempotent slotKey', () => {
    const startAt = '2026-12-10T21:15';
    const startMs = parseShanghaiDateTimeMs(startAt)!;
    const res = evaluateDueTaskActivation(
      {
        id: TASK_ID,
        state: makeRunningTask(),
        startAt,
        autoActivate: { enabled: true, missedPolicy: 'run_within_30m', deviceId: '' },
      },
      startMs + 2 * 60_000,
      [],
      new Set([DEV_PRIMARY]),
      primaryEngine,
    );
    expect(res).toEqual({
      eligible: true,
      slotKey: buildAutoActivationSlotKey(TASK_ID, 's1', startAt),
      taskId: TASK_ID,
      actionKind: 'task_step',
      stepId: 's1',
      stepTitle: '只读资料整理',
      scheduleAt: startAt,
      targetDeviceId: DEV_PRIMARY,
      agentId: 'agy-app',
      model: DEFAULT_PRIMARY_ENGINE_MODEL,
    });
  });

  it('allows read-only understanding when confirming & not ready, but hard-blocks once ready for owner confirm', () => {
    const startAt = '2026-12-10T09:00';
    const nowMs = parseShanghaiDateTimeMs(startAt)! + 60_000;
    const rawConfirming = initialTask('新任务待理解');
    const uRes = evaluateDueTaskActivation(
      { id: TASK_ID, state: rawConfirming, startAt, autoActivate: { enabled: true } },
      nowMs,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(uRes.eligible).toBe(true);
    if (uRes.eligible) {
      expect(uRes.actionKind).toBe('task_understand');
      expect(uRes.stepId).toBe('understand');
    }

    const readyForOwner = applyAction(rawConfirming, {
      type: 'understood',
      payload: {
        goal: '目标',
        materials: [],
        deliverables: ['草稿'],
        question: null,
        questionWhy: '',
        options: [],
        basis: 'SOP',
        materialIds: [],
        steps: [makeWorkStep()],
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: '标准整理 SOP',
        sopSource: 'own',
      },
    });
    const blocked = evaluateDueTaskActivation(
      { id: TASK_ID, state: readyForOwner, startAt, autoActivate: { enabled: true } },
      nowMs,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(blocked.eligible).toBe(false);
    if (!blocked.eligible) expect(blocked.reason).toBe('requires_human');
  });

  it('respects due time and missed window policies (run_within_30m vs skip)', () => {
    const startAt = '2026-12-10T10:00';
    const startMs = parseShanghaiDateTimeMs(startAt)!;
    const base = { id: TASK_ID, state: makeRunningTask(), startAt };

    const early = evaluateDueTaskActivation(
      { ...base, autoActivate: { enabled: true, missedPolicy: 'run_within_30m' } },
      startMs - 1000,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(early.eligible).toBe(false);
    if (!early.eligible) expect(early.reason).toBe('not_due');

    const within30 = evaluateDueTaskActivation(
      { ...base, autoActivate: { enabled: true, missedPolicy: 'run_within_30m' } },
      startMs + 29 * 60_000,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(within30.eligible).toBe(true);

    const missed30 = evaluateDueTaskActivation(
      { ...base, autoActivate: { enabled: true, missedPolicy: 'run_within_30m' } },
      startMs + 31 * 60_000,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(missed30.eligible).toBe(false);
    if (!missed30.eligible) expect(missed30.reason).toBe('skipped_missed');

    const skipOk = evaluateDueTaskActivation(
      { ...base, autoActivate: { enabled: true, missedPolicy: 'skip' } },
      startMs + 4 * 60_000,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(skipOk.eligible).toBe(true);

    const skipMissed = evaluateDueTaskActivation(
      { ...base, autoActivate: { enabled: true, missedPolicy: 'skip' } },
      startMs + 6 * 60_000,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(skipMissed.eligible).toBe(false);
    if (!skipMissed.eligible) expect(skipMissed.reason).toBe('skipped_missed');
  });

  it('enforces slot idempotency on dispatched/failed runs and allows catch-up after skipped_offline', () => {
    const startAt = '2026-12-10T14:00';
    const nowMs = parseShanghaiDateTimeMs(startAt)! + 3 * 60_000;
    const slotKey = buildAutoActivationSlotKey(TASK_ID, 's1', startAt);
    const task = { id: TASK_ID, state: makeRunningTask(), startAt, autoActivate: { enabled: true } };

    const dispatchedRun: AutoActivationRun = {
      slotKey,
      taskId: TASK_ID,
      stepId: 's1',
      scheduleAt: startAt,
      status: 'dispatched',
      jobId: 'job-1',
      reason: '',
      at: new Date(nowMs - 60_000).toISOString(),
    };
    const dup = evaluateDueTaskActivation(task, nowMs, [dispatchedRun], [DEV_PRIMARY], primaryEngine);
    expect(dup.eligible).toBe(false);
    if (!dup.eligible) expect(dup.reason).toBe('already_dispatched');

    const failedRun: AutoActivationRun = { ...dispatchedRun, status: 'failed', reason: 'timeout' };
    const noRetry = evaluateDueTaskActivation(task, nowMs, [failedRun], [DEV_PRIMARY], primaryEngine);
    expect(noRetry.eligible).toBe(false);
    if (!noRetry.eligible) expect(noRetry.reason).toBe('already_dispatched');

    const offlineRun: AutoActivationRun = { ...dispatchedRun, status: 'skipped_offline', jobId: '' };
    const catchUp = evaluateDueTaskActivation(task, nowMs, [offlineRun], [DEV_PRIMARY], primaryEngine);
    expect(catchUp.eligible).toBe(true);
  });

  it('skips when target devices are offline and resolves custom deviceId before primaryEngine', () => {
    const startAt = '2026-12-10T15:00';
    const nowMs = parseShanghaiDateTimeMs(startAt)! + 1000;
    const task = {
      id: TASK_ID,
      state: makeRunningTask(),
      startAt,
      autoActivate: { enabled: true, deviceId: DEV_CUSTOM },
    };

    const offline = evaluateDueTaskActivation(task, nowMs, [], [], primaryEngine);
    expect(offline.eligible).toBe(false);
    if (!offline.eligible) expect(offline.reason).toBe('skipped_offline');

    const customOnline = evaluateDueTaskActivation(task, nowMs, [], [DEV_PRIMARY, DEV_CUSTOM], primaryEngine);
    expect(customOnline.eligible).toBe(true);
    if (customOnline.eligible) expect(customOnline.targetDeviceId).toBe(DEV_CUSTOM);

    const fallbackPrimary = evaluateDueTaskActivation(task, nowMs, [], [DEV_PRIMARY], primaryEngine);
    expect(fallbackPrimary.eligible).toBe(true);
    if (fallbackPrimary.eligible) expect(fallbackPrimary.targetDeviceId).toBe(DEV_PRIMARY);
  });

  it('hard-blocks high-risk steps (publish/contact/spend) and unsatisfied step.ask', () => {
    const startAt = '2026-12-10T16:00';
    const nowMs = parseShanghaiDateTimeMs(startAt)! + 1000;

    for (const kind of ['publish', 'contact', 'spend'] as const) {
      const riskyState = makeRunningTask([makeWorkStep({ id: 'sr', title: '高风险动作', kind })]);
      const res = evaluateDueTaskActivation(
        { id: TASK_ID, state: riskyState, startAt, autoActivate: { enabled: true } },
        nowMs,
        [],
        [DEV_PRIMARY],
        primaryEngine,
      );
      expect(res.eligible).toBe(false);
      if (!res.eligible) expect(res.reason).toBe('requires_human');
    }

    const askState = makeRunningTask([makeWorkStep({ id: 'sa', ask: '请先补充本次主题要点' })]);
    const blockedAsk = evaluateDueTaskActivation(
      { id: TASK_ID, state: askState, startAt, autoActivate: { enabled: true } },
      nowMs,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(blockedAsk.eligible).toBe(false);
    if (!blockedAsk.eligible) expect(blockedAsk.reason).toBe('requires_human');

    const satisfiedState: TaskState = {
      ...askState,
      satisfiedAsks: { sa: { mode: 'skip', basis: '前面已提供' } },
    };
    const allowedAsk = evaluateDueTaskActivation(
      { id: TASK_ID, state: satisfiedState, startAt, autoActivate: { enabled: true } },
      nowMs,
      [],
      [DEV_PRIMARY],
      primaryEngine,
    );
    expect(allowedAsk.eligible).toBe(true);
  });

  it('rejects forbidden model downgrades (hydrogen/flash) and prunes runs to limit', () => {
    const startAt = '2026-12-10T17:00';
    const nowMs = parseShanghaiDateTimeMs(startAt)! + 1000;
    const task = { id: TASK_ID, state: makeRunningTask(), startAt, autoActivate: { enabled: true } };

    for (const badModel of ['gemini-4-hydrogen-tiered-high', 'gemini-2.5-flash', 'flash_lite']) {
      const res = evaluateDueTaskActivation(
        task,
        nowMs,
        [],
        [DEV_PRIMARY],
        { ...primaryEngine, model: badModel },
      );
      expect(res.eligible).toBe(false);
      if (!res.eligible) expect(res.reason).toBe('forbidden_model');
    }

    const many: AutoActivationRun[] = Array.from({ length: 230 }, (_, i) => ({
      slotKey: `t:s:${i}`,
      taskId: TASK_ID,
      stepId: 's1',
      scheduleAt: startAt,
      status: 'dispatched',
      jobId: `j-${i}`,
      reason: '',
      at: new Date(Date.parse('2026-12-10T00:00:00Z') + i * 1000).toISOString(),
    }));
    const pruned = pruneActivationRuns(many, 200);
    expect(pruned).toHaveLength(200);
    expect(pruned[0]?.slotKey).toBe('t:s:229');
    expect(pruned[199]?.slotKey).toBe('t:s:30');
  });
});

describe('auto-activation server integration', () => {
  it('dispatches due task once via scanAndDispatchDueTasks, enforces throttle & idempotency, and never retries on failure', async () => {
    const prevAuth = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    try {
      const startAt = '2026-12-10T21:15';
      const nowMs = parseShanghaiDateTimeMs(startAt)! + 2 * 60_000;
      const initialKb = kbShape.parse({
        taskMeta: {
          [TASK_ID]: { startAt, dueDate: '2026-12-10T22:15', updatedAt: new Date(nowMs).toISOString() },
        },
      });
      const mock = makeMockDb(initialKb, makeRunningTask());
      const { device } = await registerBridgeDevice(mock.caller, { name: '主开发机', role: 'dev' });
      await recordDeviceHeartbeat(
        { caller: mock.caller, deviceId: device.id, deviceName: device.name },
        {
          platform: 'darwin-arm64',
          hostname: 'mac-main',
          agents: [{ id: 'agy-app', label: 'Antigravity App', kind: 'agent', available: true, detail: '', loginHint: '', version: '', supportsResume: true }],
          sidecarMode: true,
          defaultCwd: '',
          recentDirs: [],
        },
      );
      await updatePrimaryEngine(mock.caller, {
        mode: 'device',
        deviceId: device.id,
        agentId: 'agy-app',
        model: DEFAULT_PRIMARY_ENGINE_MODEL,
      });

      const revBefore = mock.getTaskRow()!.revision;
      const toggle = await setTaskAutoActivate(mock.caller, { taskId: TASK_ID, enabled: true });
      expect(toggle.autoActivate.enabled).toBe(true);
      expect(toggle.changed).toBe(true);
      // 仅更新 kb.taskMeta，绝不碰 task.revision
      expect(mock.getTaskRow()!.revision).toBe(revBefore);

      // 首次扫描命中并派发
      const first = await scanAndDispatchDueTasks(mock.caller.db, USER, device.id, nowMs);
      expect(first.scanned).toBe(true);
      expect(first.dispatched).toHaveLength(1);
      const job = first.dispatched[0]!;
      expect(job.origin).toBe('auto_schedule');
      expect(job.kind).toBe('task_step');
      expect(job.model).toBe(DEFAULT_PRIMARY_ENGINE_MODEL);

      // 60 秒内再次扫描直接节流跳过
      const throttled = await scanAndDispatchDueTasks(
        mock.caller.db,
        USER,
        device.id,
        nowMs + AUTO_ACTIVATION_SCAN_INTERVAL_MS - 5000,
      );
      expect(throttled.scanned).toBe(false);
      expect(throttled.dispatched).toHaveLength(0);

      // 强制或超过 60 秒再扫：幂等锁 + 活跃作业双重防重
      const second = await scanAndDispatchDueTasks(
        mock.caller.db,
        USER,
        device.id,
        nowMs + AUTO_ACTIVATION_SCAN_INTERVAL_MS + 1000,
      );
      expect(second.scanned).toBe(true);
      expect(second.dispatched).toHaveLength(0);

      // 模拟作业失败：标记 run=failed、任务暂停，后续强制扫描绝不自动重试
      await failBridgeJob(
        { caller: mock.caller, deviceId: device.id, deviceName: device.name },
        { jobId: job.id, message: '网络超时' },
      );
      const kbAfterFail = mock.getKb();
      expect(kbAfterFail.autoActivation.runs.find((r) => r.jobId === job.id)?.status).toBe('failed');

      const afterFail = await scanAndDispatchDueTasks(
        mock.caller.db,
        USER,
        device.id,
        nowMs + AUTO_ACTIVATION_SCAN_INTERVAL_MS * 2,
        { force: true },
      );
      expect(afterFail.dispatched).toHaveLength(0);
    } finally {
      if (prevAuth === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuth;
    }
  });

  it('triggers needs_input owner notification without dispatching when blocked on requires_human, and propagates feishuReady via heartbeat', async () => {
    const prevAuth = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    try {
      const startAt = '2026-12-10T10:00';
      const nowMs = parseShanghaiDateTimeMs(startAt)! + 2 * 60_000;
      const riskyTaskState = makeRunningTask([
        makeWorkStep({ id: 'sr', title: '公开发布视频', kind: 'publish' }),
      ]);
      const initialKb = kbShape.parse({
        taskMeta: {
          [TASK_ID]: {
            startAt,
            autoActivate: { enabled: true, missedPolicy: 'run_within_30m', deviceId: '' },
            updatedAt: new Date(nowMs).toISOString(),
          },
        },
      });
      const mock = makeMockDb(initialKb, riskyTaskState);
      await saveOwnerNotifyConfig(mock.caller, {
        enabled: true,
        notifyOnTaskDone: false,
        channels: {
          feishuBot: { enabled: true, targetOpenId: 'ou_owner_human_test' },
          desktop: { enabled: true },
          webhook: { enabled: false, platform: 'generic', url: '' },
        },
        quietHours: { enabled: false, start: '23:30', end: '07:30' },
      });

      const { device } = await registerBridgeDevice(mock.caller, { name: '飞书在线设备', role: 'dev' });
      const auth = { caller: mock.caller, deviceId: device.id, deviceName: device.name };

      // 1) 心跳上报 feishuReady: false -> getPublicBridgeState 应透出 false
      await recordDeviceHeartbeat(auth, {
        platform: 'darwin-arm64',
        hostname: 'mac-feishu',
        agents: [{ id: 'agy-app', label: 'Antigravity App', kind: 'agent', available: true, detail: '', loginHint: '', version: '', supportsResume: true }],
        sidecarMode: true,
        defaultCwd: '',
        recentDirs: [],
        feishuReady: false,
      });
      const pubFalse = await getPublicBridgeState(mock.caller);
      expect(pubFalse.devices[0]?.feishuReady).toBe(false);

      // 2) 心跳状态翻转为 feishuReady: true（其余字段未变）-> 应持久更新并透出 true
      await recordDeviceHeartbeat(auth, {
        platform: 'darwin-arm64',
        hostname: 'mac-feishu',
        agents: [{ id: 'agy-app', label: 'Antigravity App', kind: 'agent', available: true, detail: '', loginHint: '', version: '', supportsResume: true }],
        sidecarMode: true,
        defaultCwd: '',
        recentDirs: [],
        feishuReady: true,
      });
      const pubTrue = await getPublicBridgeState(mock.caller);
      expect(pubTrue.devices[0]?.feishuReady).toBe(true);

      await updatePrimaryEngine(mock.caller, {
        mode: 'device',
        deviceId: device.id,
        agentId: 'agy-app',
        model: DEFAULT_PRIMARY_ENGINE_MODEL,
      });

      // 3) 扫描命中 requires_human（publish 高风险步）：零派发、记录 skipped_human、并入队 1 条 needs_input 老板通知
      const scan1 = await scanAndDispatchDueTasks(mock.caller.db, USER, device.id, nowMs, { force: true });
      expect(scan1.scanned).toBe(true);
      expect(scan1.dispatched).toHaveLength(0);
      expect(scan1.skipped).toHaveLength(1);
      expect(scan1.skipped[0]?.status).toBe('skipped_human');

      const kbAfter1 = mock.getKb();
      expect(kbAfter1.ownerNotify.pending).toHaveLength(1);
      expect(kbAfter1.ownerNotify.pending[0]?.kind).toBe('needs_input');
      expect(kbAfter1.ownerNotify.pending[0]?.taskId).toBe(TASK_ID);
      expect(kbAfter1.ownerNotify.pending[0]?.stepId).toBe('sr');

      // 4) 同一排期槽位重复扫描绝不刷屏重复通知
      const scan2 = await scanAndDispatchDueTasks(mock.caller.db, USER, device.id, nowMs + 120_000, { force: true });
      expect(scan2.dispatched).toHaveLength(0);
      expect(scan2.skipped).toHaveLength(0);
      expect(mock.getKb().ownerNotify.pending).toHaveLength(1);
    } finally {
      if (prevAuth === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuth;
    }
  });
});
