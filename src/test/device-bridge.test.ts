import { describe, expect, it } from 'vitest';
import {
  BRIDGE_MCP_ASYNC_TIMEOUT_MS,
  DEFAULT_PRIMARY_ENGINE,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  DEVICE_ONLINE_TTL_MS,
  DEVICE_RECONNECTING_TTL_MS,
  activeJobForChat,
  activeJobForRevise,
  activeJobForStep,
  activeJobForUnderstand,
  bridgeJobSchema,
  computeJobQueueReason,
  deviceConnectionStatus,
  executorKey,
  executorLabel,
  formatBridgeToken,
  formatDeviceShortLabel,
  formatInstallToken,
  isBridgeJobStale,
  isDeviceExecutor,
  isDeviceOnline,
  latestConversationForScope,
  latestConversationForTask,
  latestJobForRevise,
  parseBridgeToken,
  parseInstallToken,
  runtimeStatusOf,
  shortenDirLabel,
  stripBridgeSecrets,
  type BridgeState,
} from '@/lib/device-bridge';
import {
  cancelBridgeJob,
  claimNextJobForDevice,
  clearFinishedBridgeJobs,
  completeBridgeJob,
  dispatchChatTurnToDevice,
  dispatchProbeJob,
  dispatchTaskReviseToDevice,
  dispatchTaskStepToDevice,
  dispatchTaskUnderstandToDevice,
  exchangeInstallToken,
  failBridgeJob,
  getPublicBridgeState,
  postWorkbenchReply,
  recordDeviceHeartbeat,
  registerBridgeDevice,
  reportBridgeProgress,
  revokeBridgeDevice,
  updateBridgeDevice,
  updatePrimaryEngine,
  verifySecretHash,
} from '@/lib/bridge.server';
import { agentSubmitStepOutput, agentSubmitUnderstanding, agentUpdateDraftItem } from '@/lib/agent-task-exec.server';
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
            return resolve({ data: kbRow, error: null });
          }
          return resolve({ data: kbRow, error: null });
        }
        if (table === 'workbench_tasks') {
          if (op === 'update' && taskRow) {
            taskRow = { ...taskRow, ...patch };
            return resolve({ data: taskRow, error: null });
          }
          if (filters['id'] && taskRow && filters['id'] !== taskRow.id) return resolve({ data: wantSingle ? null : [], error: null });
          return resolve({ data: wantSingle ? taskRow : (taskRow ? [taskRow] : []), error: null });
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
          installTokenHash: 'install_hash_must_never_leak',
          installTokenExpiresAt: '',
          maxConcurrency: 1,
          maxLoadAvg: 0,
          minFreeMemMb: 0,
          defaultCwd: '',
          sidecarMode: false,
          recentDirs: [],
          sessionVersion: 1,
          createdAt: '2026-12-08T00:00:00Z',
          lastSeenAt: '2026-12-08T00:00:10Z',
          revokedAt: '',
        },
      ],
      jobs: [],
      primaryEngine: DEFAULT_PRIMARY_ENGINE,
    };
    const stripped = stripBridgeSecrets(parsed);
    expect(JSON.stringify(stripped)).not.toContain('secret_sha256_hash_must_never_leak');
    expect(JSON.stringify(stripped)).not.toContain('install_hash_must_never_leak');
    expect(stripped.devices[0]?.tokenLast4).toBe('UvWx');
  });

  it('evaluates online status within TTL and rejects revoked or stale devices', () => {
    const now = Date.parse('2026-12-08T12:00:00.000Z');
    expect(deviceConnectionStatus({ lastSeenAt: '', revokedAt: '' }, now)).toBe('pending');
    expect(isDeviceOnline({ lastSeenAt: new Date(now - 5000).toISOString(), revokedAt: '' }, now)).toBe(true);
    expect(deviceConnectionStatus({ lastSeenAt: new Date(now - DEVICE_ONLINE_TTL_MS - 1000).toISOString(), revokedAt: '' }, now)).toBe('reconnecting');
    expect(deviceConnectionStatus({ lastSeenAt: new Date(now - DEVICE_RECONNECTING_TTL_MS - 1000).toISOString(), revokedAt: '' }, now)).toBe('offline');
    expect(isDeviceOnline({ lastSeenAt: new Date(now - DEVICE_ONLINE_TTL_MS - 1000).toISOString(), revokedAt: '' }, now)).toBe(false);
    expect(isDeviceOnline({ lastSeenAt: new Date(now - 1000).toISOString(), revokedAt: '2026-12-08T11:59:59Z' }, now)).toBe(false);
    expect(runtimeStatusOf({ available: true })).toBe('available');
    expect(runtimeStatusOf({ available: false, status: 'unauthenticated' })).toBe('unauthenticated');

    const inst = formatInstallToken(USER, '22222222-2222-4222-8222-222222222222', 'AbCdEfGhIjKlMnOpQrStUvWx');
    expect(inst.startsWith('xbi_')).toBe(true);
    expect(parseInstallToken(inst)?.deviceId).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('keeps old SOP steps compatible and strips device executor on risky steps', () => {
    const legacy = stepSchema.parse({ id: 's1', title: '写作', detail: '写文案', kind: 'work', requiresConfirmation: true });
    expect(legacy.executor).toBeUndefined();
    expect(isDeviceExecutor(legacy.executor)).toBe(false);
    expect(executorLabel(legacy.executor)).toBe('工作台内置 AI');

    const exec = { mode: 'device' as const, deviceId: '22222222-2222-4222-8222-222222222222', deviceName: '测试机', agentId: 'screen-record', agentLabel: '录屏', cwd: '', cwdMode: 'direct' as const };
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
    const exec = { mode: 'device' as const, deviceId: '22222222-2222-4222-8222-222222222222', deviceName: '开发机', agentId: 'deepseek', agentLabel: 'DeepSeek', cwd: '/app', cwdMode: 'direct' as const };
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
        sidecarMode: false,
        defaultCwd: '',
        recentDirs: [],
        agents: [
          { id: 'deepseek', label: 'DeepSeek', kind: 'agent', available: true, detail: 'dsh', loginHint: '', version: '', supportsResume: false },
          { id: 'screen-record', label: '录屏', kind: 'recorder', available: true, detail: 'gdigrab', loginHint: '', version: '', supportsResume: false },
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

  it('exchanges one-time install token once, enforces concurrency & dir locks, and auto-syncs agy-app via MCP', async () => {
    const prevAuth = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    try {
      const workStep: WorkflowStep = {
        id: 's1',
        title: '可见会话协作',
        detail: '拉起 Antigravity 会话产出文案并经 MCP 回传',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        ask: '',
        output: '文档',
        outputName: '成稿',
        outputPath: '',
        skill: null,
        executor: null,
      };
      let taskState = initialTask('v2 Sidecar 协作验证');
      taskState = applyAction(taskState, {
        type: 'understood',
        payload: {
          goal: '验证 Sidecar + MCP 闭环与队列锁',
          materials: [],
          deliverables: ['成稿'],
          question: null,
          questionWhy: '',
          options: [],
          basis: 'SOP',
          materialIds: [],
          steps: [workStep],
          playbookId: SOP_ID,
          playbookVersion: 1,
          playbookTitle: 'v2 SOP',
          sopSource: 'own',
        },
      });
      taskState = applyAction(taskState, { type: 'start' });

      const mock = makeMockDb(kbShape.parse({}), taskState);
      const { device, installToken } = await registerBridgeDevice(mock.caller, { name: '开发机-Mac', role: 'dev' });
      // 1. 一次性安装令牌只能换取一次长期凭据
      const exchanged = await exchangeInstallToken(installToken, undefined, mock.caller.db);
      expect(exchanged?.ok).toBe(true);
      expect(exchanged?.token.startsWith('xsb_')).toBe(true);
      // 重放同一 installToken 必须被拒绝
      expect(await exchangeInstallToken(installToken, undefined, mock.caller.db)).toBeNull();

      const auth = { caller: mock.caller, deviceId: device.id, deviceName: device.name };
      await recordDeviceHeartbeat(auth, {
        platform: 'darwin-arm64',
        hostname: 'dev-mac-v2',
        sidecarMode: true,
        defaultCwd: '/repo/app',
        recentDirs: ['/repo/app', '/repo/docs'],
        loadAvg: 1.2,
        freeMemMb: 8192,
        agents: [
          { id: 'agy-app', label: 'Antigravity App（可见会话）', kind: 'agent', available: true, status: 'available', detail: 'Sidecar', loginHint: '', version: '', supportsResume: true },
          { id: 'codex', label: 'Codex', kind: 'agent', available: true, status: 'available', detail: 'codex', loginHint: '', version: '', supportsResume: false },
          { id: 'claude', label: 'Claude Code', kind: 'agent', available: false, status: 'unauthenticated', detail: '未登录', loginHint: '运行 claude login', version: '', supportsResume: false },
        ],
      });

      // 调并发上限为 2，但直接目录串行锁仍会拦截同一 cwd 的第二个 direct 任务
      await updateBridgeDevice(mock.caller, { id: device.id, maxConcurrency: 2 });
      const pDirect1 = await dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'codex', cwd: '/repo/app', prompt: 'run 1' });
      const pDirect2 = await dispatchProbeJob(mock.caller, { deviceId: device.id, agentId: 'codex', cwd: '/repo/app/', prompt: 'run 2' });
      expect((await claimNextJobForDevice(auth))?.job.id).toBe(pDirect1.job.id);
      // 同一目录直接运行中被锁，第二次 claim 必须跳过并给出排队原因
      expect(await claimNextJobForDevice(auth)).toBeNull();
      const midState = await getPublicBridgeState(mock.caller);
      expect(midState.jobs.find((j) => j.id === pDirect2.job.id)?.queueReason).toContain('串行锁');

      // 完成后自动解锁第 2 个
      await completeBridgeJob(auth, { jobId: pDirect1.job.id, summary: 'done 1', items: [{ title: 'r', body: 'ok' }], questions: [], artifacts: [] });
      expect((await claimNextJobForDevice(auth))?.job.id).toBe(pDirect2.job.id);
      await completeBridgeJob(auth, { jobId: pDirect2.job.id, summary: 'done 2', items: [{ title: 'r', body: 'ok' }], questions: [], artifacts: [] });

      // 派发真实步骤给 agy-app -> Sidecar 汇报 conversationId + mcp_async -> 经 MCP submit_step_output 自动完结 bridge job
      const { job: stepJob } = await dispatchTaskStepToDevice(mock.caller, {
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: 1,
        deviceId: device.id,
        agentId: 'agy-app',
      });
      const claimed = await claimNextJobForDevice(auth);
      expect(claimed?.job.id).toBe(stepJob.id);
      const revClaimed = mock.getTaskRow()!.revision;
      await reportBridgeProgress(auth, {
        jobId: stepJob.id,
        conversationId: '44444444-4444-4444-8444-444444444444',
        deliveryMode: 'mcp_async',
        progress: '已在 App 拉起可见会话',
      });

      const subRes = await agentSubmitStepOutput(mock.caller, {
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: revClaimed,
        stepId: 's1',
        title: '可见会话成稿',
        summary: '已通过 MCP 交回',
        items: [{ title: '文案正文', body: '真实产出正文' }],
        agentName: 'Antigravity App',
      });
      expect(subRes.status).toBe('waiting');

      const afterMcp = await getPublicBridgeState(mock.caller);
      const synced = afterMcp.jobs.find((j) => j.id === stepJob.id);
      expect(synced?.status).toBe('done');
      expect(synced?.conversationId).toBe('44444444-4444-4444-8444-444444444444');
      expect(latestConversationForTask(afterMcp.jobs, '33333333-3333-4333-8333-333333333333')?.id).toBe(stepJob.id);
      expect(computeJobQueueReason({ maxConcurrency: 1, maxLoadAvg: 0, minFreeMemMb: 0, lastSeenAt: new Date().toISOString(), revokedAt: '' }, [], 0, { cwd: '', cwdMode: 'worktree' })).toContain('等待');

      const tagged = await updateBridgeDevice(mock.caller, {
        id: device.id,
        tags: [' 主力开发 ', '录屏机', '主力开发', ''],
      });
      expect(tagged.tags).toEqual(['主力开发', '录屏机']);

      const cleared = await clearFinishedBridgeJobs(mock.caller);
      expect(cleared.removed).toBe(3);
      const afterClear = await getPublicBridgeState(mock.caller);
      expect(afterClear.devices[0]?.tags).toEqual(['主力开发', '录屏机']);
      expect(afterClear.jobs).toHaveLength(0);
    } finally {
      if (prevAuth === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuth;
    }
  });

  it('supports primaryEngine preselection (gemini-4-neon-xhigh), agy models heartbeat, L1 understand/revise, L2 chat_turn + session binding, and 10m stale timeout release', async () => {
    const prevAuth = process.env['AUTH_MODE'];
    process.env['AUTH_MODE'] = 'local';
    try {
      const confirmingTask: TaskState = {
        ...initialTask('L1+L2 接管梳理任务'),
        status: 'confirming',
        working: null,
        error: null,
        steps: [],
      };
      const chatRows: { id: string; surface: string; role: string; content: string; task_id?: string | null; created_at: string }[] = [];
      const mockBase = makeMockDb({}, confirmingTask);
      const baseDb = mockBase.caller.db as unknown as {
        from: (t: string) => Record<string, unknown>;
        rpc: (fn: string, args: unknown) => Promise<unknown>;
      };
      const db = {
        from(table: string) {
          if (table === 'workbench_chat_messages') {
            return {
              select: () => ({
                eq: () => ({ order: () => ({ limit: async () => ({ data: chatRows, error: null }) }) }),
                is: () => ({ order: () => ({ limit: async () => ({ data: chatRows.filter((c) => !c.task_id), error: null }) }) }),
              }),
              insert(rows: Record<string, unknown> | Record<string, unknown>[]) {
                const arr = Array.isArray(rows) ? rows : [rows];
                const saved = arr.map((r, i) => ({
                  id: `chat-${chatRows.length + i + 1}`,
                  surface: String(r['surface'] ?? 'tasks'),
                  role: String(r['role'] ?? 'user'),
                  content: String(r['content'] ?? ''),
                  task_id: (r['task_id'] as string | null | undefined) ?? null,
                  created_at: String(r['created_at'] ?? new Date().toISOString()),
                }));
                chatRows.push(...saved);
                return {
                  select: () => ({
                    single: async () => ({ data: saved[0], error: null }),
                  }),
                };
              },
            };
          }
          if (table === 'workbench_playbooks') {
            return {
              select: () => ({
                eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
                order: () => ({ limit: async () => ({ data: [], error: null }) }),
              }),
            };
          }
          return baseDb.from(table);
        },
        rpc: baseDb.rpc,
      } as unknown as typeof mockBase.caller.db;
      const caller = { db, userId: USER };

      const reg = await registerBridgeDevice(caller, { name: 'Neon-Mac', role: 'dev' });
      const auth = { caller, deviceId: reg.device.id, deviceName: reg.device.name };
      await recordDeviceHeartbeat(auth, {
        platform: 'darwin-arm64',
        hostname: 'neon-mac',
        sidecarMode: true,
        defaultCwd: '/repo',
        recentDirs: [],
        agents: [
          {
            id: 'agy-app',
            label: 'Antigravity App（可见会话）',
            kind: 'agent',
            available: true,
            status: 'available',
            detail: 'Sidecar',
            loginHint: '',
            version: '',
            supportsResume: true,
            models: [
              { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
              { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
            ],
          },
        ],
      });

      const eng = await updatePrimaryEngine(caller, {
        mode: 'device',
        deviceId: reg.device.id,
        agentId: 'agy-app',
        model: DEFAULT_PRIMARY_ENGINE_MODEL,
      });
      expect(eng.mode).toBe('device');
      expect(eng.model).toBe('gemini-4-neon-xhigh');

      const pub1 = await getPublicBridgeState(caller);
      expect(pub1.primaryEngine.model).toBe('gemini-4-neon-xhigh');
      expect((pub1.devices[0]?.agents[0]?.models ?? []).map((m) => m.id)).toContain('gemini-4-neon-xhigh');

      // 1) L1 understand -> claim -> agentSubmitUnderstanding auto-sync
      const uJob = await dispatchTaskUnderstandToDevice(caller, { taskId: '33333333-3333-4333-8333-333333333333', revision: 1 });
      expect(uJob.job.kind).toBe('task_understand');
      expect(uJob.job.model).toBe('gemini-4-neon-xhigh');
      expect(activeJobForUnderstand([uJob.job], '33333333-3333-4333-8333-333333333333')?.id).toBe(uJob.job.id);

      const uClaimed = await claimNextJobForDevice(auth);
      expect(uClaimed?.job.id).toBe(uJob.job.id);
      await reportBridgeProgress(auth, { jobId: uJob.job.id, conversationId: 'conv-l1-l2-001', deliveryMode: 'mcp_async' });
      const revAfterClaim = mockBase.getTaskRow()!.revision;
      await agentSubmitUnderstanding(caller, {
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: revAfterClaim,
        title: 'L1+L2 接管梳理任务',
        goal: '验证 Antigravity 理解回传',
        known: ['主引擎已切至 gemini-4-neon-xhigh'],
        deliverables: ['梳理结论'],
        steps: [{ title: '拟稿', detail: '写出方案', kind: 'work', requiresConfirmation: true, pauseOnQuestion: false, needs: [], ask: '', output: '文档', outputName: '', outputPath: '' }],
      });
      const afterUnderstand = await getPublicBridgeState(caller);
      expect(afterUnderstand.jobs.find((j) => j.id === uJob.job.id)?.status).toBe('done');

      // 机主确认理解后产出一步未确认草稿，测试 L1 revise -> claim -> agentUpdateDraftItem auto-sync (reuses conv-l1-l2-001)
      const afterUnderstandTask = mockBase.getTaskRow()!;
      const adopted = { ...upgradeState(afterUnderstandTask.state), playbookId: SOP_ID, sopDirty: false, sopSource: 'own' as const };
      const confirmedTask = applyAction(applyAction(adopted, { type: 'start' }), { type: 'tick' });
      const claimedStep = applyAction(confirmedTask, { type: 'claim', target: confirmedTask.steps[0]!.id });
      const draftedTask = applyAction(claimedStep, {
        type: 'output',
        payload: {
          stepId: claimedStep.steps[0]!.id,
          title: '草稿输出',
          summary: '初版',
          content: '原正文',
          items: [{ title: '朋友圈首条', body: '原正文' }],
          questions: [],
        },
      });
      await baseDb.rpc('apply_workbench_task', {
        p_id: '33333333-3333-4333-8333-333333333333',
        p_revision: afterUnderstandTask.revision,
        p_state: draftedTask as never,
        p_action: 'output',
        p_results: [] as never,
      });
      const revStepId = draftedTask.steps[0]!.id;
      const revItemId = draftedTask.outputs[0]!.items[0]!.id;

      const rJob = await dispatchTaskReviseToDevice(caller, {
        taskId: '33333333-3333-4333-8333-333333333333',
        stepId: revStepId,
        itemIndex: 0,
        instruction: '改得更口语一点',
      });
      expect(rJob.job.resumeConversationId).toBe('conv-l1-l2-001');
      expect(activeJobForRevise([rJob.job], '33333333-3333-4333-8333-333333333333', revStepId, 0)?.id).toBe(rJob.job.id);
      const rClaimed = await claimNextJobForDevice(auth);
      expect(rClaimed?.job.id).toBe(rJob.job.id);
      await agentUpdateDraftItem(caller, {
        taskId: '33333333-3333-4333-8333-333333333333',
        revision: mockBase.getTaskRow()!.revision,
        stepId: revStepId,
        itemId: revItemId,
        body: '改好的口语版正文',
      });
      expect((await getPublicBridgeState(caller)).jobs.find((j) => j.id === rJob.job.id)?.status).toBe('done');

      // 3) L2 board chat_turn -> claim -> post_workbench_reply -> 1:1 session binding reused on turn 2
      const c1 = await dispatchChatTurnToDevice(caller, {
        surface: 'tasks',
        scope: 'tasks',
        message: '帮我把这几件事排个优先级',
        sessionTitle: '排期整理',
      });
      expect(c1.job.kind).toBe('chat_turn');
      expect(c1.job.model).toBe('gemini-4-neon-xhigh');
      expect(activeJobForChat([c1.job], 'tasks', c1.sessionId)?.id).toBe(c1.job.id);
      const c1Claim = await claimNextJobForDevice(auth);
      expect(c1Claim?.job.id).toBe(c1.job.id);
      await reportBridgeProgress(auth, { jobId: c1.job.id, conversationId: 'conv-board-888', deliveryMode: 'mcp_async' });
      const posted = await postWorkbenchReply(caller, {
        jobId: c1.job.id,
        reply: '先做核心转化页，再推进其它任务。',
        kind: 'opinion',
        suggestions: ['按这个调整排期'],
        layout: [],
        taskPlan: { create: ['补充上线检查清单'], remove: [] },
        kbCategories: [],
      });
      expect(posted.conversationId).toBe('conv-board-888');
      const kbAfterReply = (await (baseDb.from('workbench_settings') as { select: (c: string) => { maybeSingle: () => Promise<{ data: { kb: Record<string, unknown> } }> } }).select('kb').maybeSingle()).data.kb;
      const sessions = ((kbAfterReply?.['chatSessions'] ?? []) as { id: string; scope: string; conversationId?: string }[]);
      expect(latestConversationForScope([], sessions, 'tasks', c1.sessionId, reg.device.id)).toBe('conv-board-888');

      // Turn 2 in same sessionId resumes conv-board-888
      const c2 = await dispatchChatTurnToDevice(caller, {
        surface: 'tasks',
        scope: 'tasks',
        sessionId: c1.sessionId,
        message: '顺便再加一项录屏验证',
      });
      expect(c2.job.resumeConversationId).toBe('conv-board-888');

      // 4) Stale mcp_async timeout auto-release after 10 minutes
      const c2Claim = await claimNextJobForDevice(auth);
      expect(c2Claim?.job.id).toBe(c2.job.id);
      const futureMs = Date.now() + BRIDGE_MCP_ASYNC_TIMEOUT_MS + 1000;
      expect(isBridgeJobStale({ status: 'running', deliveryMode: 'mcp_async', startedAt: new Date().toISOString(), createdAt: '' }, futureMs)).toBe(true);
      const afterTimeout = await getPublicBridgeState(caller, futureMs);
      const timedOutJob = afterTimeout.jobs.find((j) => j.id === c2.job.id);
      expect(timedOutJob?.status).toBe('failed');
      expect(timedOutJob?.error).toContain('超时');
    } finally {
      if (prevAuth === undefined) delete process.env['AUTH_MODE'];
      else process.env['AUTH_MODE'] = prevAuth;
    }
  });

  it('Antigravity Sidecar 续发绝不传 --title，准确提取会话 ID 排除 taskId，且忽略历史被污染的 taskId 会话号', async () => {
    const mod = (await import('../../scripts/xiansuo-bridge.mjs')) as {
      buildAgyAppArgs: (p: { resumeConversationId: string; model: string; title: string; prompt: string }) => string[];
      extractAgyConversationId: (stdout: string, excludeIds?: string[]) => string;
    };

    const newArgs = mod.buildAgyAppArgs({
      resumeConversationId: '',
      model: 'gemini-4-neon-xhigh',
      title: '[线索AI] 改卡',
      prompt: '重写第 3 张卡片',
    });
    expect(newArgs[0]).toBe('new-conversation');
    expect(newArgs).toContain('--title=[线索AI] 改卡');

    const resumeArgs = mod.buildAgyAppArgs({
      resumeConversationId: 'c1260f75-cf52-4b65-940c-f7855a309b7d',
      model: 'gemini-4-neon-xhigh',
      title: '[线索AI] 改卡',
      prompt: '继续改写',
    });
    expect(resumeArgs[0]).toBe('send-message');
    expect(resumeArgs).toContain('--as-user');
    expect(resumeArgs.some((a) => a.startsWith('--title='))).toBe(false);

    const taskId = 'bffa1a4d-d27f-4409-888d-9a6d76ca9beb';
    const realConvId = 'c1260f75-cf52-4b65-940c-f7855a309b7d';
    const noisyStdout = `echo task_id=${taskId}\n${JSON.stringify({ response: { conversationId: realConvId } })}`;
    expect(mod.extractAgyConversationId(noisyStdout, [taskId])).toBe(realConvId);
    expect(mod.extractAgyConversationId(`task_id: ${taskId}`, [taskId])).toBe('');

    const devId = '11111111-1111-4111-8111-111111111111';
    const poisonedJob = bridgeJobSchema.parse({
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'task_revise',
      deviceId: devId,
      deviceName: 'Mac',
      agentId: 'agy-app',
      taskId,
      stepId: 'final',
      itemIndex: 2,
      conversationId: taskId,
      status: 'done',
    });
    const goodJob = bridgeJobSchema.parse({
      id: '33333333-3333-4333-8333-333333333333',
      kind: 'task_revise',
      deviceId: devId,
      deviceName: 'Mac',
      agentId: 'agy-app',
      taskId,
      stepId: 'final',
      itemIndex: 2,
      conversationId: realConvId,
      status: 'done',
    });
    expect(latestConversationForTask([poisonedJob], taskId, devId)).toBeNull();
    expect(latestConversationForTask([poisonedJob, goodJob], taskId, devId)?.conversationId).toBe(realConvId);
    expect(latestJobForRevise([poisonedJob, goodJob], taskId, 'final', 2)?.id).toBe(poisonedJob.id);
  });

  it('formatDeviceShortLabel 去重设备名与角色词，shortenDirLabel 压缩深层工程路径', () => {
    expect(formatDeviceShortLabel({ name: '开发机', role: 'dev' })).toBe('开发机');
    expect(formatDeviceShortLabel({ name: '张老板 iMac', role: 'dev' })).toBe('张老板 iMac · 开发机');
    expect(formatDeviceShortLabel({ name: '家用电脑', role: 'general' })).toBe('家用电脑');

    expect(shortenDirLabel('/Users/imac/.gemini/config/sidecars/xiansuo-bridge')).toBe('~/…/xiansuo-bridge');
    expect(shortenDirLabel('/Users/imac/Desktop')).toBe('~/Desktop');
    expect(shortenDirLabel('C:\\Users\\admin\\src\\xiansuo-work')).toBe('~\\…\\xiansuo-work');
  });
});
