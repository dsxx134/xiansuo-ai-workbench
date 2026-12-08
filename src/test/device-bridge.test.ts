import { describe, expect, it } from 'vitest';
import {
  DEVICE_ONLINE_TTL_MS,
  activeJobForStep,
  executorKey,
  executorLabel,
  formatBridgeToken,
  isDeviceExecutor,
  isDeviceOnline,
  parseBridgeToken,
  stripBridgeSecrets,
  type BridgeState,
} from '@/lib/device-bridge';
import {
  cancelBridgeJob,
  claimNextJobForDevice,
  completeBridgeJob,
  dispatchProbeJob,
  dispatchTaskStepToDevice,
  failBridgeJob,
  getPublicBridgeState,
  recordDeviceHeartbeat,
  registerBridgeDevice,
  reportBridgeProgress,
  revokeBridgeDevice,
  verifySecretHash,
} from '@/lib/bridge.server';
import { kbShape } from '@/lib/settings-shape';
import { diffSteps, restoreSteps, type DraftStep } from '@/lib/sop-match';
import { applyAction, initialTask, normalizeSteps, stepSchema, upgradeState, type TaskState, type WorkflowStep } from '@/lib/workbench-engine';

const USER = '00000000-0000-4000-8000-000000000001';
const SOP_ID = '11111111-1111-4111-8111-111111111111';

function makeMockDb(initialKb: unknown = {}, initialTaskState?: TaskState) {
  let kbRow: Record<string, unknown> = { owner_id: USER, kb: initialKb, updated_at: new Date().toISOString() };
  let taskRow = initialTaskState
    ? { id: '33333333-3333-4333-8333-333333333333', owner_id: USER, title: '跨设备自测任务', state: initialTaskState, revision: 1, project: '研发', priority: 'high', horizon: 'short' }
    : null;

  const queryBuilder = (table: string) => {
    let op: 'select' | 'upsert' | 'update' | 'insert' = 'select';
    let patch: Record<string, unknown> = {};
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
      maybeSingle() { return b; },
      single() { return b; },
      then(resolve: (v: unknown) => void) {
        if (table === 'workbench_settings') {
          if (op === 'upsert') {
            kbRow = { ...kbRow, ...patch };
            return resolve({ data: kbRow, error: null });
          }
          return resolve({ data: kbRow, error: null });
        }
        if (table === 'workbench_tasks') {
          if (op === 'update' && taskRow) {
            taskRow = { ...taskRow, ...patch };
            return resolve({ data: taskRow, error: null });
          }
          if (filters['id'] && taskRow && filters['id'] !== taskRow.id) return resolve({ data: null, error: null });
          return resolve({ data: taskRow, error: null });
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
    getRawKb: () => kbRow['kb'],
  };
}

describe('device-bridge pure rules', () => {
  it('encodes and parses valid tokens and rejects malformed tokens', () => {
    const devId = '22222222-2222-4222-8222-222222222222';
    const secret = 'AbCdEfGhIjKlMnOpQrStUvWx';
    const token = formatBridgeToken(USER, devId, secret);
    expect(token.startsWith('xsb_')).toBe(true);
    expect(parseBridgeToken(token)).toEqual({ ownerId: USER, deviceId: devId, secret });
    expect(parseBridgeToken('bad_token')).toBeNull();
    expect(parseBridgeToken(`${token}.extra`)).toBeNull();
    expect(parseBridgeToken('xsb_invalid.22222222-2222-4222-8222-222222222222.AbCdEfGhIjKlMnOpQrStUvWx')).toBeNull();
  });

  it('strips tokenHash from bridge state before exposing to browser', () => {
    const parsed: BridgeState = {
      devices: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          name: '开发机',
          role: 'dev',
          platform: 'darwin-arm64',
          hostname: 'dev-mac',
          tags: [],
          agents: [],
          tokenHash: 'secret_sha256_hash_must_never_leak',
          tokenLast4: 'UvWx',
          sessionVersion: 1,
          createdAt: '2026-12-08T00:00:00Z',
          lastSeenAt: '2026-12-08T00:00:10Z',
          revokedAt: '',
        },
      ],
      jobs: [],
    };
    const stripped = stripBridgeSecrets(parsed);
    expect(JSON.stringify(stripped)).not.toContain('secret_sha256_hash_must_never_leak');
    expect(stripped.devices[0]?.tokenLast4).toBe('UvWx');
  });

  it('evaluates online status within TTL and rejects revoked or stale devices', () => {
    const now = Date.parse('2026-12-08T12:00:00.000Z');
    expect(isDeviceOnline({ lastSeenAt: new Date(now - 5000).toISOString(), revokedAt: '' }, now)).toBe(true);
    expect(isDeviceOnline({ lastSeenAt: new Date(now - DEVICE_ONLINE_TTL_MS - 1000).toISOString(), revokedAt: '' }, now)).toBe(false);
    expect(isDeviceOnline({ lastSeenAt: new Date(now - 1000).toISOString(), revokedAt: '2026-12-08T11:59:59Z' }, now)).toBe(false);
  });

  it('keeps old SOP steps compatible and strips device executor on risky steps', () => {
    const legacy = stepSchema.parse({ id: 's1', title: '写作', detail: '写文案', kind: 'work', requiresConfirmation: true });
    expect(legacy.executor).toBeUndefined();
    expect(isDeviceExecutor(legacy.executor)).toBe(false);
    expect(executorLabel(legacy.executor)).toBe('工作台内置 AI');

    const exec = { mode: 'device' as const, deviceId: '22222222-2222-4222-8222-222222222222', deviceName: '测试机', agentId: 'screen-record', agentLabel: '录屏', cwd: '' };
    const normalized = normalizeSteps([
      { ...legacy, id: 's1', kind: 'work', executor: exec },
      { ...legacy, id: 's2', kind: 'publish', executor: exec },
    ]);
    expect(isDeviceExecutor(normalized[0]?.executor)).toBe(true);
    expect(normalized[1]?.executor).toBeNull();

    const task = applyAction(initialTask('测试'), {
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
        steps: normalized,
        playbookId: SOP_ID,
        playbookVersion: 1,
        playbookTitle: 'SOP',
        sopSource: 'own',
      },
    });
    const patched = applyAction(task, { type: 'step', stepId: 's1', patch: { executor: exec } });
    expect(executorKey(patched.steps[0]?.executor)).toBe(executorKey(exec));
    const upgraded = upgradeState(patched);
    expect(executorKey(upgraded.steps[0]?.executor)).toBe(executorKey(exec));
  });

  it('preserves and compares step executor in sop-match', () => {
    const exec = { mode: 'device' as const, deviceId: '22222222-2222-4222-8222-222222222222', deviceName: '开发机', agentId: 'deepseek', agentLabel: 'DeepSeek', cwd: '/app' };
    const base: DraftStep[] = [
      { title: '自动化执行', detail: '跑脚本', kind: 'work', requiresConfirmation: false, pauseOnQuestion: false, needs: [], ask: '', output: '文档', outputName: '', outputPath: '', skill: null, executor: exec },
    ];
    const withoutExecutorField: DraftStep[] = [
      { title: '自动化执行', detail: '跑脚本', kind: 'work', requiresConfirmation: false, pauseOnQuestion: false, needs: [], ask: '', output: '文档', outputName: '', outputPath: '', skill: null },
    ];
    expect(restoreSteps(base, withoutExecutorField)[0]?.executor).toEqual(exec);
    expect(diffSteps(base, withoutExecutorField)).toEqual({ added: [], changed: [], removed: [] });
    const changed = [{ ...base[0]!, executor: null }];
    expect(diffSteps(base, changed).changed).toEqual(['自动化执行']);
  });
});

describe('bridge.server lifecycle', () => {
  it('registers device, verifies secret hash, runs heartbeat/probe/complete/cancel/revoke and rejects risky steps', async () => {
    const prevAuth = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    try {
      const workStep: WorkflowStep = {
        id: 's1',
        title: '测试机录屏',
        detail: '打开应用录制操作视频',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        ask: '',
        output: '文档',
        outputName: '录屏结果',
        outputPath: '',
        skill: null,
        executor: null,
      };
      const riskyStep: WorkflowStep = {
        ...workStep,
        id: 's2',
        title: '对外发布',
        kind: 'publish',
      };
      let taskState = initialTask('跑一次开发机和录屏');
      taskState = applyAction(taskState, {
        type: 'understood',
        payload: {
          goal: '验证录屏和远程执行',
          materials: [],
          deliverables: ['录屏'],
          question: null,
          questionWhy: '',
          options: [],
          basis: 'SOP',
          materialIds: [],
          steps: [workStep, riskyStep],
          playbookId: SOP_ID,
          playbookVersion: 1,
          playbookTitle: '测试 SOP',
          sopSource: 'own',
        },
      });
      taskState = applyAction(taskState, { type: 'start' });

      const mock = makeMockDb(kbShape.parse({}), taskState);
      const { device, token } = await registerBridgeDevice(mock.caller, { name: '测试机-Win', role: 'test' });
      const parsed = parseBridgeToken(token)!;
      expect(parsed.deviceId).toBe(device.id);

      const rawKb = kbShape.parse(mock.getRawKb());
      expect(verifySecretHash(rawKb.bridge.devices[0]!.tokenHash, parsed.secret)).toBe(true);
      expect(verifySecretHash(rawKb.bridge.devices[0]!.tokenHash, 'wrong_secret_123456')).toBe(false);

      // 刚登记尚未心跳 -> 离线，派发应明确拒绝
      await expect(dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'deepseek', prompt: 'hi' })).rejects.toThrow('离线');

      const auth = { caller: mock.caller, deviceId: device.id, deviceName: device.name };
      await recordDeviceHeartbeat(auth, {
        platform: 'win32-x64',
        hostname: 'win-test-01',
        agents: [
          { id: 'deepseek', label: 'DeepSeek', kind: 'agent', available: true, detail: 'dsh' },
          { id: 'screen-record', label: '录屏', kind: 'recorder', available: true, detail: 'gdigrab' },
        ],
      });

      const pub = await getPublicBridgeState(mock.caller);
      expect(pub.devices[0]?.online).toBe(true);
      expect('tokenHash' in (pub.devices[0] as Record<string, unknown>)).toBe(false);

      // 1. 测试唤醒探针
      const probe = await dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'deepseek', prompt: '检查环境' });
      const claimedProbe = await claimNextJobForDevice(auth);
      expect(claimedProbe?.job.id).toBe(probe.job.id);
      await reportBridgeProgress(auth, { jobId: probe.job.id, progress: '正在执行 DeepSeek…', logLine: '开始运行' });
      await completeBridgeJob(auth, { jobId: probe.job.id, summary: '环境正常', items: [{ title: '结果', body: 'ok' }], questions: [], artifacts: [] });

      // 2. 真实任务步骤：派发 -> 领取(agentClaimStep) -> 完成回传(agentSubmitStepOutput) -> 挂预览图
      const { job: stepJob } = await dispatchTaskStepToDevice(mock.caller, {
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: 1,
        deviceId: device.id,
        agentId: 'screen-record',
        recordSeconds: 10,
      });
      expect(activeJobForStep([stepJob], '33333333-3333-4333-8333-333333333333', 's1')?.id).toBe(stepJob.id);

      const claimedStep = await claimNextJobForDevice(auth);
      expect(claimedStep?.job.id).toBe(stepJob.id);
      expect((claimedStep?.context as { step?: { id?: string } })?.step?.id).toBe('s1');

      await completeBridgeJob(auth, {
        jobId: stepJob.id,
        title: '测试机录屏结果',
        summary: '已录制 10 秒',
        items: [{ title: '操作录屏', body: '录制文件路径：C:/rec/demo.mp4' }],
        questions: [],
        artifacts: [{ kind: 'video', name: 'demo.mp4', localPath: 'C:/rec/demo.mp4', bytes: 102400, durationSec: 10 }],
        previewImage: { name: 'thumb.jpg', dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' },
      });

      const afterStep = upgradeState(mock.getTaskRow()!.state);
      expect(afterStep.status).toBe('waiting');
      expect(afterStep.outputs[0]?.calls?.[0]?.name).toContain('测试机-Win');
      expect(afterStep.outputs[0]?.items[0]?.images?.[0]?.name).toBe('thumb.jpg');

      // 确认第 1 步并推进到第 2 步（publish 危险步）-> 必须拒绝外派给远程设备
      let nextState = applyAction(afterStep, { type: 'resolve', id: 'confirm-s1', option: 'confirm' });
      nextState = applyAction(nextState, { type: 'tick' });
      const rowRef = mock.getTaskRow()!;
      rowRef.state = nextState;
      rowRef.revision += 1;
      await expect(
        dispatchTaskStepToDevice(mock.caller, {
          taskId: rowRef.id,
          revision: rowRef.revision,
          deviceId: device.id,
          agentId: 'deepseek',
        }),
      ).rejects.toThrow('只能由你本人确认');

      // 3. 失败上报释放并暂停；中止 + 断开设备
      const probe2 = await dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'deepseek', prompt: 'fail test' });
      await claimNextJobForDevice(auth);
      await failBridgeJob(auth, { jobId: probe2.job.id, message: '脚本退出码 1' });
      const probe3 = await dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'deepseek', prompt: 'cancel test' });
      await cancelBridgeJob(mock.caller, probe3.job.id);
      await revokeBridgeDevice(mock.caller, device.id);

      const finalPub = await getPublicBridgeState(mock.caller);
      expect(finalPub.devices).toHaveLength(0);
      expect(finalPub.jobs.find((j) => j.id === probe2.job.id)?.status).toBe('failed');
      expect(finalPub.jobs.find((j) => j.id === probe3.job.id)?.status).toBe('cancelled');
    } finally {
      if (prevAuth === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuth;
    }
  });
});
