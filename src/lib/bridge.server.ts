// 跨设备 CLI 桥服务端调度与鉴权核心：
// - 设备经工作台域名主动出站长轮询，设备端零开放端口。
// - 鉴权密钥仅存 SHA-256 哈希与末 4 位，永不下发明文或哈希给浏览器；wechat 模式下退出登录立即作废全部设备凭据。
// - 任务步骤执行复用 agentClaimStep / agentSubmitStepOutput / agentFailTaskWork，危险步（publish/contact/spend）与需人补充步禁止外派。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Database, Json } from '@/integrations/supabase/types';
import { AgentError, validUuid } from './agent-errors';
import { agentClaimStep, agentFailTaskWork, agentSubmitStepOutput } from './agent-task-exec.server';
import { LOCAL_USER_ID, localRequestAllowed, type Caller, type Db } from './caller.server';
import {
  BRIDGE_DEVICE_LIMIT,
  BRIDGE_JOB_LIMIT,
  BRIDGE_LOG_LIMIT,
  BRIDGE_POLL_WAIT_MAX_SEC,
  BRIDGE_RECORD_SEC_MAX,
  BRIDGE_RECORD_SEC_MIN,
  activeJobForStep,
  bridgeAgentSchema,
  bridgeArtifactSchema,
  formatBridgeToken,
  isDeviceOnline,
  parseBridgeToken,
  stripBridgeSecrets,
  toPublicBridgeDevices,
  type BridgeAgent,
  type BridgeArtifact,
  type BridgeDevice,
  type BridgeDeviceRole,
  type BridgeJob,
  type BridgeState,
  type PublicBridgeDevice,
  type PublicBridgeState,
} from './device-bridge';
import { serverAuthMode } from './hosting';
import { log } from './log.server';
import { kbShape } from './settings-shape';
import { z } from 'zod';
import {
  ITEM_IMAGE_MAX_URL,
  RISKY_KINDS,
  applyAction,
  imageRefSchema,
  pendingWork,
  upgradeState,
  type ImageRef,
} from './workbench-engine';

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const sha256Hex = (v: string): string => createHash('sha256').update(v).digest('hex');

export const bridgeSupported = (): boolean => serverAuthMode() !== 'cloud';

export function verifySecretHash(expectedHex: string, secret: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(expectedHex) || !secret) return false;
  const actualHex = sha256Hex(secret);
  const a = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const b = Buffer.from(actualHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── 进程内实时在线表、唤醒器与每用户异步锁 ──
interface LivePresence {
  lastSeenAt: string;
  platform: string;
  hostname: string;
  agents: BridgeAgent[];
}

const livePresence = new Map<string, LivePresence>();
const waiters = new Map<string, Set<() => void>>();
const userLocks = new Map<string, Promise<unknown>>();

const presenceKey = (userId: string, deviceId: string) => `${userId}:${deviceId}`;

function wakeDevice(userId: string, deviceId: string) {
  const key = presenceKey(userId, deviceId);
  const set = waiters.get(key);
  if (!set) return;
  for (const notify of [...set]) notify();
}

function waitForDeviceWake(userId: string, deviceId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const key = presenceKey(userId, deviceId);
    let set = waiters.get(key);
    if (!set) {
      set = new Set();
      waiters.set(key, set);
    }
    const done = () => {
      clearTimeout(timer);
      set?.delete(done);
      if (set && set.size === 0) waiters.delete(key);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    set.add(done);
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function withUserLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const prev = userLocks.get(userId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(work);
  userLocks.set(userId, next);
  try {
    return await next;
  } finally {
    if (userLocks.get(userId) === next) userLocks.delete(userId);
  }
}

async function loadKb(db: Db) {
  const res = await db.from('workbench_settings').select('kb').maybeSingle();
  if (res.error) throw new Error(res.error.message);
  return kbShape.parse(res.data?.kb ?? {});
}

async function saveBridge(db: Db, userId: string, bridge: BridgeState): Promise<void> {
  const kb = await loadKb(db);
  const nextBridge: BridgeState = {
    devices: bridge.devices.slice(0, BRIDGE_DEVICE_LIMIT),
    jobs: bridge.jobs.slice(0, BRIDGE_JOB_LIMIT),
  };
  const r = await db.from('workbench_settings').upsert({
    owner_id: userId,
    kb: asJson({ ...kb, bridge: nextBridge }),
    updated_at: new Date().toISOString(),
  });
  if (r.error) throw new Error(r.error.message || '保存跨设备状态失败');
}

function mergePresenceIntoDevices(userId: string, devices: BridgeDevice[]): BridgeDevice[] {
  return devices.map((d) => {
    const live = livePresence.get(presenceKey(userId, d.id));
    if (!live || d.revokedAt) return d;
    const liveNewer = !d.lastSeenAt || Date.parse(live.lastSeenAt) >= Date.parse(d.lastSeenAt);
    return liveNewer
      ? {
          ...d,
          lastSeenAt: live.lastSeenAt,
          platform: live.platform || d.platform,
          hostname: live.hostname || d.hostname,
          agents: live.agents.length ? live.agents : d.agents,
        }
      : d;
  });
}

async function currentSessionVersion(userId: string): Promise<number> {
  if (serverAuthMode() !== 'wechat') return 1;
  const { pool } = await import('./selfhost-db.server');
  const row = await pool().query<{ session_version: number }>('SELECT session_version FROM public.workbench_accounts WHERE id = $1', [userId]);
  const v = row.rows[0]?.session_version;
  if (typeof v !== 'number') throw new Error('账号状态不可用，请重新登录');
  return v;
}

// ── 对界面与服务端函数开放的能力 ──
export async function getPublicBridgeState({ db, userId }: Caller, nowMs = Date.now()): Promise<PublicBridgeState> {
  if (!bridgeSupported()) return { supported: false, devices: [], jobs: [] };
  const kb = await loadKb(db);
  const merged = mergePresenceIntoDevices(userId, kb.bridge.devices);
  return {
    supported: true,
    devices: toPublicBridgeDevices(merged, nowMs),
    jobs: kb.bridge.jobs,
  };
}

export async function registerBridgeDevice(
  caller: Caller,
  input: { name: string; role?: BridgeDeviceRole; tags?: string[] },
): Promise<{ device: PublicBridgeDevice; token: string }> {
  if (!bridgeSupported()) throw new Error('当前运行模式暂不支持跨设备桥接');
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new Error('请填写设备名称');
  const role: BridgeDeviceRole = input.role ?? 'general';
  const tags = [...new Set((input.tags ?? []).map((t) => t.trim().slice(0, 40)).filter(Boolean))].slice(0, 12);
  const sessionVersion = await currentSessionVersion(caller.userId);
  const deviceId = randomUUID();
  const secret = randomBytes(24).toString('base64url');
  const token = formatBridgeToken(caller.userId, deviceId, secret);
  const tokenHash = sha256Hex(secret);
  const tokenLast4 = secret.slice(-4);
  const now = new Date().toISOString();

  const device: BridgeDevice = {
    id: deviceId,
    name,
    role,
    platform: '',
    hostname: '',
    tags,
    agents: [],
    tokenHash,
    tokenLast4,
    sessionVersion,
    createdAt: now,
    lastSeenAt: '',
    revokedAt: '',
  };

  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const active = kb.bridge.devices.filter((d) => !d.revokedAt);
    if (active.length >= BRIDGE_DEVICE_LIMIT) {
      throw new Error(`最多登记 ${BRIDGE_DEVICE_LIMIT} 台设备，请先清理不用的设备`);
    }
    // 保留仍有效设备，淘汰最老的已撤销记录以免挤占名额
    const devices = [device, ...kb.bridge.devices.filter((d) => !d.revokedAt || kb.bridge.devices.length < BRIDGE_DEVICE_LIMIT)].slice(0, BRIDGE_DEVICE_LIMIT);
    await saveBridge(caller.db, caller.userId, { ...kb.bridge, devices });
  });

  log('info', 'bridge.device_registered', { role });
  const { tokenHash: _h, ...pub } = device;
  return { device: { ...pub, online: false }, token };
}

export async function revokeBridgeDevice(caller: Caller, deviceId: string): Promise<void> {
  if (!bridgeSupported()) return;
  const id = validUuid(deviceId);
  const now = new Date().toISOString();
  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const devices = kb.bridge.devices.map((d) => (d.id === id ? { ...d, revokedAt: d.revokedAt || now } : d));
    const jobs = kb.bridge.jobs.map((j) =>
      j.deviceId === id && (j.status === 'queued' || j.status === 'running')
        ? { ...j, status: 'cancelled' as const, finishedAt: now, error: '设备已断开' }
        : j,
    );
    await saveBridge(caller.db, caller.userId, { devices, jobs });
  });
  livePresence.delete(presenceKey(caller.userId, id));
  wakeDevice(caller.userId, id);
  log('info', 'bridge.device_revoked', {});
}

export async function removeBridgeDevice(caller: Caller, deviceId: string): Promise<void> {
  if (!bridgeSupported()) return;
  const id = validUuid(deviceId);
  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const devices = kb.bridge.devices.filter((d) => d.id !== id);
    await saveBridge(caller.db, caller.userId, { ...kb.bridge, devices });
  });
  livePresence.delete(presenceKey(caller.userId, id));
  wakeDevice(caller.userId, id);
}

export async function dispatchTaskStepToDevice(
  caller: Caller,
  input: {
    taskId: string;
    revision: number;
    deviceId: string;
    agentId: string;
    agentLabel?: string | undefined;
    cwd?: string | undefined;
    prompt?: string | undefined;
    recordSeconds?: number | undefined;
  },
): Promise<{ job: BridgeJob }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持跨设备派发');
  const taskId = validUuid(input.taskId);
  const deviceId = validUuid(input.deviceId);

  const taskRes = await caller.db.from('workbench_tasks').select('id,title,revision,state').eq('id', taskId).maybeSingle();
  if (taskRes.error) throw new Error(taskRes.error.message);
  if (!taskRes.data) throw new Error('没找到这件任务');
  if (taskRes.data.revision !== input.revision) throw new Error('任务状态刚有更新，请刷新后再派发');

  const state = upgradeState(taskRes.data.state);
  if (state.sample) throw new Error('示例任务仅用于演示，不能派发给真实设备');
  if (state.status !== 'running') throw new Error('请先确认理解和 SOP 并开始任务，再派发给设备');
  if (state.paused) throw new Error('任务当前暂停中，请先点击继续');
  if (state.working !== null) throw new Error(`步骤「${state.working}」正在处理中，请等待或中止后再试`);
  if (state.decisions.some((d) => !d.resolved)) throw new Error('当前有待你确认的事项，请先在工作台处理后再继续');

  const step = pendingWork(state) ?? state.steps.find((x) => x.status !== 'done') ?? null;
  if (!step) throw new Error('当前没有可派发给设备的步骤');
  if ((RISKY_KINDS as readonly string[]).includes(step.kind)) {
    throw new Error('涉及对外发布、联系客户或花钱的步骤只能由你本人确认，不能派发给远程设备');
  }
  if (step.status === 'todo' && step.ask.trim()) {
    throw new Error('这一步开始前需要你先补充信息，请先填好补充后再派发');
  }
  if (state.outputs.some((o) => o.stepId === step.id)) {
    throw new Error('这一步已经生成了产出，请先确认或重做后再派发');
  }

  let createdJob!: BridgeJob;
  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const merged = mergePresenceIntoDevices(caller.userId, kb.bridge.devices);
    const device = merged.find((d) => d.id === deviceId && !d.revokedAt);
    if (!device) throw new Error('没找到目标设备，请先到「设置 → 跨设备连接」重新登记');
    if (!isDeviceOnline(device)) throw new Error(`设备「${device.name}」当前离线，请确认对方电脑已启动桥接命令行`);

    const existing = activeJobForStep(kb.bridge.jobs, taskId, step.id);
    if (existing) throw new Error(`「${existing.deviceName}」正在执行这一步，请等待完成或先中止`);

    const matchedAgent = device.agents.find((a) => a.id === input.agentId);
    if (matchedAgent && !matchedAgent.available) {
      throw new Error(`设备「${device.name}」尚未检测到「${matchedAgent.label}」（${matchedAgent.detail || '请先安装并自检'}）`);
    }

    const now = new Date().toISOString();
    const recordSeconds =
      input.agentId === 'screen-record'
        ? Math.min(BRIDGE_RECORD_SEC_MAX, Math.max(BRIDGE_RECORD_SEC_MIN, Math.round(input.recordSeconds ?? 15)))
        : undefined;

    createdJob = {
      id: randomUUID(),
      kind: 'task_step',
      deviceId: device.id,
      deviceName: device.name,
      agentId: input.agentId.trim().slice(0, 80),
      agentLabel: (input.agentLabel?.trim() || matchedAgent?.label || input.agentId).slice(0, 120),
      cwd: (input.cwd ?? step.executor?.cwd ?? '').trim().slice(0, 300),
      taskId,
      taskTitle: taskRes.data!.title.slice(0, 120),
      stepId: step.id,
      stepTitle: step.title.slice(0, 120),
      prompt: (input.prompt ?? '').trim().slice(0, 8000),
      ...(recordSeconds !== undefined ? { recordSeconds } : {}),
      status: 'queued',
      createdAt: now,
      startedAt: '',
      finishedAt: '',
      progress: `已派发给 ${device.name}，等待设备领取…`,
      logs: [`${now.slice(11, 19)} 已下发指令，正在唤醒「${device.name}」`],
      resultSummary: '',
      error: '',
      artifacts: [],
    };

    const jobs = [createdJob, ...kb.bridge.jobs].slice(0, BRIDGE_JOB_LIMIT);
    await saveBridge(caller.db, caller.userId, { devices: kb.bridge.devices, jobs });
  });

  wakeDevice(caller.userId, deviceId);
  log('info', 'bridge.job_dispatched', { kind: 'task_step', agentId: createdJob.agentId });
  return { job: createdJob };
}

export async function dispatchProbeJob(
  caller: Caller,
  input: { deviceId: string; agentId: string; agentLabel?: string | undefined; cwd?: string | undefined; prompt: string; recordSeconds?: number | undefined },
): Promise<{ job: BridgeJob }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持跨设备派发');
  const deviceId = validUuid(input.deviceId);
  const prompt = input.prompt.trim().slice(0, 8000);
  if (!prompt && input.agentId !== 'screen-record') throw new Error('请输入要执行的测试指令');

  let createdJob!: BridgeJob;
  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const merged = mergePresenceIntoDevices(caller.userId, kb.bridge.devices);
    const device = merged.find((d) => d.id === deviceId && !d.revokedAt);
    if (!device) throw new Error('没找到目标设备');
    if (!isDeviceOnline(device)) throw new Error(`设备「${device.name}」当前离线`);

    const matchedAgent = device.agents.find((a) => a.id === input.agentId);
    const now = new Date().toISOString();
    const recordSeconds =
      input.agentId === 'screen-record'
        ? Math.min(BRIDGE_RECORD_SEC_MAX, Math.max(BRIDGE_RECORD_SEC_MIN, Math.round(input.recordSeconds ?? 10)))
        : undefined;

    createdJob = {
      id: randomUUID(),
      kind: 'probe',
      deviceId: device.id,
      deviceName: device.name,
      agentId: input.agentId.trim().slice(0, 80),
      agentLabel: (input.agentLabel?.trim() || matchedAgent?.label || input.agentId).slice(0, 120),
      cwd: (input.cwd ?? '').trim().slice(0, 300),
      taskId: '',
      taskTitle: '测试唤醒',
      stepId: '',
      stepTitle: matchedAgent?.label || input.agentId,
      prompt: prompt || '录制当前桌面操作演示视频并返回关键帧预览',
      ...(recordSeconds !== undefined ? { recordSeconds } : {}),
      status: 'queued',
      createdAt: now,
      startedAt: '',
      finishedAt: '',
      progress: `已派发给 ${device.name}，等待领取…`,
      logs: [`${now.slice(11, 19)} 已下发测试指令`],
      resultSummary: '',
      error: '',
      artifacts: [],
    };
    const jobs = [createdJob, ...kb.bridge.jobs].slice(0, BRIDGE_JOB_LIMIT);
    await saveBridge(caller.db, caller.userId, { devices: kb.bridge.devices, jobs });
  });

  wakeDevice(caller.userId, deviceId);
  log('info', 'bridge.job_dispatched', { kind: 'probe', agentId: createdJob.agentId });
  return { job: createdJob };
}

export async function cancelBridgeJob(caller: Caller, jobId: string): Promise<void> {
  if (!bridgeSupported()) return;
  const id = validUuid(jobId);
  const now = new Date().toISOString();
  let targetDeviceId = '';
  let taskToRelease: { taskId: string; stepId: string } | null = null;

  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const hit = kb.bridge.jobs.find((j) => j.id === id);
    if (!hit || (hit.status !== 'queued' && hit.status !== 'running')) return;
    targetDeviceId = hit.deviceId;
    if (hit.kind === 'task_step' && hit.taskId) taskToRelease = { taskId: hit.taskId, stepId: hit.stepId };
    const jobs = kb.bridge.jobs.map((j) =>
      j.id === id
        ? {
            ...j,
            status: 'cancelled' as const,
            finishedAt: now,
            progress: '已由机主中止',
            logs: [...j.logs, `${now.slice(11, 19)} 机主中止了本次远程执行`].slice(-BRIDGE_LOG_LIMIT),
          }
        : j,
    );
    await saveBridge(caller.db, caller.userId, { devices: kb.bridge.devices, jobs });
  });

  if (taskToRelease) {
    const { taskId, stepId } = taskToRelease as { taskId: string; stepId: string };
    const row = await caller.db.from('workbench_tasks').select('revision,state').eq('id', taskId).maybeSingle();
    const st = row.data ? upgradeState(row.data.state) : null;
    if (row.data && st?.working === stepId) {
      await agentFailTaskWork(caller, { taskId, revision: row.data.revision, message: '已中止远程设备执行' }).catch(() => undefined);
    }
  }
  if (targetDeviceId) wakeDevice(caller.userId, targetDeviceId);
}

// ── 设备侧 HTTP 接口鉴权与回调核心（可脱离 HTTP 单元测试） ──
export interface BridgeAuthContext {
  caller: Caller;
  deviceId: string;
  deviceName: string;
}

export async function authenticateBridgeToken(rawToken: string, request?: Request): Promise<BridgeAuthContext | null> {
  if (!bridgeSupported()) return null;
  const parsed = parseBridgeToken(rawToken);
  if (!parsed) return null;

  const mode = serverAuthMode();
  if (mode === 'local') {
    if (request && !localRequestAllowed(request)) return null;
    if (parsed.ownerId !== LOCAL_USER_ID) return null;
  }

  let accountSessionVersion = 1;
  if (mode === 'wechat') {
    const { pool } = await import('./selfhost-db.server');
    const acc = await pool().query<{ session_version: number }>('SELECT session_version FROM public.workbench_accounts WHERE id = $1', [parsed.ownerId]);
    const v = acc.rows[0]?.session_version;
    if (typeof v !== 'number') return null;
    accountSessionVersion = v;
  }

  const { selfDb } = await import('./selfhost-db.server');
  const db = selfDb(parsed.ownerId);
  const kb = await loadKb(db);
  const device = kb.bridge.devices.find((d) => d.id === parsed.deviceId && !d.revokedAt);
  if (!device) return null;
  if (mode === 'wechat' && device.sessionVersion !== accountSessionVersion) return null;
  if (!verifySecretHash(device.tokenHash, parsed.secret)) return null;

  return { caller: { db, userId: parsed.ownerId }, deviceId: device.id, deviceName: device.name };
}

async function authenticateBridgeRequest(request: Request): Promise<BridgeAuthContext | Response> {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return Response.json({ error: '缺少设备凭据' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  const auth = await authenticateBridgeToken(token, request);
  if (!auth) return Response.json({ error: '设备凭据无效、已断开或登录已失效' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  return auth;
}

const heartbeatBodySchema = z.object({
  platform: z.string().max(80).default(''),
  hostname: z.string().max(120).default(''),
  agents: z.array(bridgeAgentSchema).max(30).default([]),
});

export async function recordDeviceHeartbeat(
  auth: BridgeAuthContext,
  input: z.infer<typeof heartbeatBodySchema>,
): Promise<{ ok: true; serverTime: string; cancelJobIds: string[] }> {
  const now = new Date().toISOString();
  const key = presenceKey(auth.caller.userId, auth.deviceId);
  const prevLive = livePresence.get(key);
  livePresence.set(key, {
    lastSeenAt: now,
    platform: input.platform,
    hostname: input.hostname,
    agents: input.agents,
  });

  let cancelJobIds: string[] = [];
  const agentsSig = (xs: BridgeAgent[]) => xs.map((a) => `${a.id}:${a.available ? 1 : 0}:${a.detail}`).join('|');
  const shouldPersist =
    !prevLive ||
    prevLive.platform !== input.platform ||
    prevLive.hostname !== input.hostname ||
    agentsSig(prevLive.agents) !== agentsSig(input.agents);

  if (shouldPersist) {
    await withUserLock(auth.caller.userId, async () => {
      const kb = await loadKb(auth.caller.db);
      cancelJobIds = kb.bridge.jobs.filter((j) => j.deviceId === auth.deviceId && j.status === 'cancelled').map((j) => j.id);
      const devices = kb.bridge.devices.map((d) =>
        d.id === auth.deviceId
          ? {
              ...d,
              lastSeenAt: now,
              platform: input.platform || d.platform,
              hostname: input.hostname || d.hostname,
              agents: input.agents,
            }
          : d,
      );
      await saveBridge(auth.caller.db, auth.caller.userId, { devices, jobs: kb.bridge.jobs });
    });
  } else {
    const kb = await loadKb(auth.caller.db);
    cancelJobIds = kb.bridge.jobs.filter((j) => j.deviceId === auth.deviceId && j.status === 'cancelled').map((j) => j.id);
  }
  return { ok: true, serverTime: now, cancelJobIds };
}

export async function claimNextJobForDevice(auth: BridgeAuthContext): Promise<{ job: BridgeJob; context?: unknown } | null> {
  // 领单先更新内存心跳，确保派发校验知道设备活跃
  const key = presenceKey(auth.caller.userId, auth.deviceId);
  const prev = livePresence.get(key);
  const now = new Date().toISOString();
  if (prev) livePresence.set(key, { ...prev, lastSeenAt: now });

  let candidate: BridgeJob | null = null;
  await withUserLock(auth.caller.userId, async () => {
    const kb = await loadKb(auth.caller.db);
    const queued = [...kb.bridge.jobs].reverse().find((j) => j.deviceId === auth.deviceId && j.status === 'queued');
    if (!queued) return;
    candidate = {
      ...queued,
      status: 'running',
      startedAt: now,
      progress: `${auth.deviceName} 已接单，准备执行…`,
      logs: [...queued.logs, `${now.slice(11, 19)} 设备已领取任务`].slice(-BRIDGE_LOG_LIMIT),
    };
    const jobs = kb.bridge.jobs.map((j) => (j.id === queued.id ? candidate! : j));
    await saveBridge(auth.caller.db, auth.caller.userId, { devices: kb.bridge.devices, jobs });
  });

  if (!candidate) return null;
  const claimedJob = candidate as BridgeJob;
  if (claimedJob.kind === 'probe') {
    return { job: claimedJob };
  }

  // 对工作台真实任务步骤：读最新 revision，并复用 agentClaimStep 认领该步与获取全套上下文
  try {
    const rowRes = await auth.caller.db.from('workbench_tasks').select('revision').eq('id', claimedJob.taskId).maybeSingle();
    if (rowRes.error || !rowRes.data) throw new Error('没找到对应的工作台任务');
    const stepCtx = await agentClaimStep(auth.caller, { taskId: claimedJob.taskId, revision: rowRes.data.revision });
    return { job: claimedJob, context: stepCtx };
  } catch (e) {
    const msg = e instanceof Error ? e.message : '认领任务步骤失败';
    const failAt = new Date().toISOString();
    await withUserLock(auth.caller.userId, async () => {
      const kb = await loadKb(auth.caller.db);
      const jobs = kb.bridge.jobs.map((j) =>
        j.id === claimedJob.id
          ? {
              ...j,
              status: 'failed' as const,
              finishedAt: failAt,
              error: msg.slice(0, 500),
              progress: '认领步骤失败',
              logs: [...j.logs, `${failAt.slice(11, 19)} 认领失败：${msg}`].slice(-BRIDGE_LOG_LIMIT),
            }
          : j,
      );
      await saveBridge(auth.caller.db, auth.caller.userId, { devices: kb.bridge.devices, jobs });
    });
    return null;
  }
}

export async function reportBridgeProgress(
  auth: BridgeAuthContext,
  input: { jobId: string; progress?: string | undefined; logLine?: string | undefined },
): Promise<{ ok: true; cancelled: boolean }> {
  const id = validUuid(input.jobId);
  const now = new Date().toISOString();
  let cancelled = false;
  await withUserLock(auth.caller.userId, async () => {
    const kb = await loadKb(auth.caller.db);
    const jobs = kb.bridge.jobs.map((j) => {
      if (j.id !== id || j.deviceId !== auth.deviceId) return j;
      if (j.status === 'cancelled') {
        cancelled = true;
        return j;
      }
      if (j.status !== 'running') return j;
      const logs = input.logLine?.trim()
        ? [...j.logs, `${now.slice(11, 19)} ${input.logLine.trim().slice(0, 360)}`].slice(-BRIDGE_LOG_LIMIT)
        : j.logs;
      return {
        ...j,
        ...(input.progress?.trim() ? { progress: input.progress.trim().slice(0, 300) } : {}),
        logs,
      };
    });
    await saveBridge(auth.caller.db, auth.caller.userId, { devices: kb.bridge.devices, jobs });
  });
  return { ok: true, cancelled };
}

export const completeBridgeBodySchema = z.object({
  jobId: z.string().uuid(),
  title: z.string().min(1).max(160).optional(),
  summary: z.string().max(1000).default(''),
  items: z.array(z.object({ title: z.string().min(1).max(300), body: z.string().min(1).max(60000) })).max(20).default([]),
  questions: z.array(z.string().max(500)).max(10).default([]),
  artifacts: z.array(bridgeArtifactSchema).max(20).default([]),
  previewImage: imageRefSchema.extend({ dataUrl: imageRefSchema.shape.dataUrl.max(ITEM_IMAGE_MAX_URL) }).optional(),
});

export async function completeBridgeJob(
  auth: BridgeAuthContext,
  input: z.infer<typeof completeBridgeBodySchema>,
): Promise<{ ok: true; status: 'done' | 'cancelled'; stepResult?: unknown }> {
  const now = new Date().toISOString();
  const kbSnapshot = await loadKb(auth.caller.db);
  const job = kbSnapshot.bridge.jobs.find((j) => j.id === input.jobId && j.deviceId === auth.deviceId);
  if (!job) throw new Error('没找到对应的派发任务');
  if (job.status === 'cancelled') return { ok: true, status: 'cancelled' };

  const summary = (input.summary || input.items[0]?.body.slice(0, 240) || '已完成执行').trim().slice(0, 1000);
  let stepResult: unknown = undefined;

  if (job.kind === 'task_step') {
    const rowRes = await auth.caller.db.from('workbench_tasks').select('revision').eq('id', job.taskId).maybeSingle();
    if (rowRes.error || !rowRes.data) throw new Error('没找到对应的工作台任务');
    const items = input.items.length
      ? input.items
      : [{ title: (input.title || `${job.stepTitle || '远程执行'}结果`).slice(0, 300), body: summary || '设备已完成执行' }];
    try {
      const submitted = await agentSubmitStepOutput(auth.caller, {
        taskId: job.taskId,
        revision: rowRes.data.revision,
        stepId: job.stepId,
        title: (input.title || `${job.stepTitle}（${auth.deviceName}）`).slice(0, 160),
        summary,
        items,
        questions: input.questions,
        agentName: `${auth.deviceName} · ${job.agentLabel || job.agentId}`,
      });
      stepResult = submitted;
      if (input.previewImage) {
        await attachPreviewImageBestEffort(auth.caller.db, job.taskId, job.stepId, submitted.revision, input.previewImage);
      }
    } catch (e) {
      const msg = e instanceof AgentError || e instanceof Error ? e.message : '交回步骤产出失败';
      await failBridgeJob(auth, { jobId: job.id, message: msg });
      throw new Error(msg);
    }
  }

  await withUserLock(auth.caller.userId, async () => {
    const kb = await loadKb(auth.caller.db);
    const jobs = kb.bridge.jobs.map((j) =>
      j.id === job.id
        ? {
            ...j,
            status: 'done' as const,
            finishedAt: now,
            progress: '已完成',
            resultSummary: summary.slice(0, 2000),
            artifacts: input.artifacts,
            logs: [...j.logs, `${now.slice(11, 19)} 执行完成并已回传`].slice(-BRIDGE_LOG_LIMIT),
          }
        : j,
    );
    await saveBridge(auth.caller.db, auth.caller.userId, { devices: kb.bridge.devices, jobs });
  });

  log('info', 'bridge.job_completed', { kind: job.kind, artifacts: input.artifacts.length });
  return { ok: true, status: 'done', ...(stepResult !== undefined ? { stepResult } : {}) };
}

async function attachPreviewImageBestEffort(db: Db, taskId: string, stepId: string, revision: number, img: ImageRef) {
  try {
    const rowRes = await db.from('workbench_tasks').select('state,revision').eq('id', taskId).maybeSingle();
    if (!rowRes.data || rowRes.data.revision !== revision) return;
    const state = upgradeState(rowRes.data.state);
    const firstItem = state.outputs.find((o) => o.stepId === stepId)?.items[0];
    if (!firstItem) return;
    const next = applyAction(state, { type: 'itemImages', stepId, itemId: firstItem.id, images: [img] });
    await db.rpc('apply_workbench_task', {
      p_id: taskId,
      p_revision: revision,
      p_state: asJson(next),
      p_action: 'itemImages',
      p_results: asJson([]),
    });
  } catch {
    /* 预览图挂接失败不影响已入库的成果 */
  }
}

export async function failBridgeJob(
  auth: BridgeAuthContext,
  input: { jobId: string; message: string; artifacts?: BridgeArtifact[] | undefined },
): Promise<{ ok: true }> {
  const id = validUuid(input.jobId);
  const now = new Date().toISOString();
  const message = (input.message.trim() || '设备执行失败').slice(0, 500);
  let taskIdToFail = '';
  let stepIdToFail = '';

  await withUserLock(auth.caller.userId, async () => {
    const kb = await loadKb(auth.caller.db);
    const jobs = kb.bridge.jobs.map((j) => {
      if (j.id !== id || j.deviceId !== auth.deviceId) return j;
      if (j.kind === 'task_step' && j.taskId) {
        taskIdToFail = j.taskId;
        stepIdToFail = j.stepId;
      }
      return {
        ...j,
        status: 'failed' as const,
        finishedAt: now,
        progress: '执行失败',
        error: message,
        ...(input.artifacts?.length ? { artifacts: input.artifacts } : {}),
        logs: [...j.logs, `${now.slice(11, 19)} 失败：${message}`].slice(-BRIDGE_LOG_LIMIT),
      };
    });
    await saveBridge(auth.caller.db, auth.caller.userId, { devices: kb.bridge.devices, jobs });
  });

  if (taskIdToFail) {
    const rowRes = await auth.caller.db.from('workbench_tasks').select('revision,state').eq('id', taskIdToFail).maybeSingle();
    const st = rowRes.data ? upgradeState(rowRes.data.state) : null;
    if (rowRes.data && st?.working === stepIdToFail) {
      await agentFailTaskWork(auth.caller, { taskId: taskIdToFail, revision: rowRes.data.revision, message }).catch(() => undefined);
    }
  }
  log('warn', 'bridge.job_failed', {});
  return { ok: true };
}

// ── HTTP Route Handlers ──
const noStore = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleBridgeHeartbeat(request: Request): Promise<Response> {
  const auth = await authenticateBridgeRequest(request);
  if (auth instanceof Response) return auth;
  const parsed = heartbeatBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return noStore({ error: '心跳参数不合法' }, 400);
  try {
    return noStore(await recordDeviceHeartbeat(auth, parsed.data));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '心跳处理失败' }, 500);
  }
}

export async function handleBridgePoll(request: Request): Promise<Response> {
  const auth = await authenticateBridgeRequest(request);
  if (auth instanceof Response) return auth;
  const u = new URL(request.url);
  const rawWait = Number(u.searchParams.get('wait') ?? 20);
  const waitSec = Number.isFinite(rawWait) ? Math.min(BRIDGE_POLL_WAIT_MAX_SEC, Math.max(0, rawWait)) : 20;

  try {
    let next = await claimNextJobForDevice(auth);
    if (!next && waitSec > 0) {
      await waitForDeviceWake(auth.caller.userId, auth.deviceId, waitSec * 1000, request.signal);
      if (!request.signal.aborted) {
        next = await claimNextJobForDevice(auth);
      }
    }
    return noStore(next ?? { job: null });
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '轮询失败' }, 500);
  }
}

export async function handleBridgeProgress(request: Request): Promise<Response> {
  const auth = await authenticateBridgeRequest(request);
  if (auth instanceof Response) return auth;
  const parsed = z
    .object({
      jobId: z.string().uuid(),
      progress: z.string().max(300).optional(),
      logLine: z.string().max(400).optional(),
    })
    .safeParse(await request.json().catch(() => null));
  if (!parsed.success) return noStore({ error: '进度参数不合法' }, 400);
  try {
    return noStore(await reportBridgeProgress(auth, parsed.data));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '上报进度失败' }, 500);
  }
}

export async function handleBridgeComplete(request: Request): Promise<Response> {
  const auth = await authenticateBridgeRequest(request);
  if (auth instanceof Response) return auth;
  const parsed = completeBridgeBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return noStore({ error: '完成回传参数格式不对' }, 400);
  try {
    return noStore(await completeBridgeJob(auth, parsed.data));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '回传成果失败' }, 400);
  }
}

export async function handleBridgeFail(request: Request): Promise<Response> {
  const auth = await authenticateBridgeRequest(request);
  if (auth instanceof Response) return auth;
  const parsed = z
    .object({
      jobId: z.string().uuid(),
      message: z.string().max(500).default('执行失败'),
      artifacts: z.array(bridgeArtifactSchema).max(20).optional(),
    })
    .safeParse(await request.json().catch(() => null));
  if (!parsed.success) return noStore({ error: '失败回传参数不合法' }, 400);
  try {
    return noStore(await failBridgeJob(auth, parsed.data));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '上报失败状态出错' }, 500);
  }
}
