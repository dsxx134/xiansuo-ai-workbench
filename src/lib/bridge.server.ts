// 跨设备 CLI 桥服务端调度与鉴权核心（v2）：
// - 设备经工作台域名主动出站长轮询，设备端零开放端口；支持一次性短效安装令牌（xbi_）换取长期凭据（xsb_）。
// - 区分机器连接态与 Runtime 能力态；支持并发上限、工作目录串行锁、负载保护排队、Git Worktree 隔离、Antigravity Sidecar 会话续跑与 MCP 异步回传自动结单。
// - 鉴权密钥仅存 SHA-256 哈希与末 4 位，永不下发明文或哈希给浏览器；wechat 模式下退出登录立即作废全部设备凭据。
// - 任务步骤执行复用 agentClaimStep / agentSubmitStepOutput / agentFailTaskWork，危险步（publish/contact/spend）与需人补充步禁止外派。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Database, Json } from '@/integrations/supabase/types';
import { AgentError, validUuid } from './agent-errors';
import { hasAnyDelta, workbenchDeltaInputSchema } from './workbench-delta';
import {
  agentClaimStep,
  agentClaimUnderstanding,
  agentFailTaskWork,
  agentSubmitStepOutput,
} from './agent-task-exec.server';
import { LOCAL_USER_ID, localRequestAllowed, type Caller, type Db } from './caller.server';
import {
  makeSessionTitle,
  recordSessionMessages,
  type ChatSessionRecord,
} from './chat-sessions';
import {
  BRIDGE_CONCURRENCY_MAX,
  BRIDGE_CWD_MODES,
  BRIDGE_DEVICE_LIMIT,
  BRIDGE_JOB_LIMIT,
  BRIDGE_LOG_LIMIT,
  BRIDGE_POLL_WAIT_MAX_SEC,
  BRIDGE_RECORD_SEC_MAX,
  BRIDGE_RECORD_SEC_MIN,
  DEFAULT_PRIMARY_ENGINE,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  INSTALL_TOKEN_TTL_MS,
  activeJobForChat,
  activeJobForRevise,
  activeJobForStep,
  activeJobForUnderstand,
  bridgeAgentSchema,
  bridgeArtifactSchema,
  computeJobQueueReason,
  formatBridgeToken,
  formatInstallToken,
  isBridgeJobStale,
  isDeviceOnline,
  latestConversationForScope,
  latestConversationForTask,
  normalizeDirKey,
  parseBridgeToken,
  parseInstallToken,
  runtimeStatusOf,
  stripBridgeSecrets,
  toPublicBridgeDevices,
  type BridgeAgent,
  type BridgeArtifact,
  type BridgeChatReply,
  type BridgeCwdMode,
  type BridgeDevice,
  type BridgeDeviceRole,
  type BridgeJob,
  type BridgeState,
  type PrimaryEngineConfig,
  type PublicBridgeDevice,
  type PublicBridgeState,
} from './device-bridge';
import { serverAuthMode } from './hosting';
import { cleanCategory, UNSORTED } from './knowledge';
import { log } from './log.server';
import { kbShape } from './settings-shape';
import { cleanProject, stageOf, STAGE_LABEL, UNGROUPED } from './task-tree';
import { diffSteps, describeDiff, restoreSteps, type DraftStep } from './sop-match';
import { z } from 'zod';
import {
  ITEM_IMAGE_MAX_URL,
  RISKY_KINDS,
  applyAction,
  imageRefSchema,
  needsUnderstanding,
  pendingWork,
  upgradeState,
  type ImageRef,
  type WorkflowStep,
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
  sidecarMode: boolean;
  defaultCwd: string;
  recentDirs: string[];
  loadAvg?: number | undefined;
  freeMemMb?: number | undefined;
}

const livePresence = new Map<string, LivePresence>();
const waiters = new Map<string, Set<() => void>>();
const userLocks = new Map<string, Promise<unknown>>();
// 暂存待设备领取的图片附件（内存暂存 30 分钟，领单即取即清，不写进数据库设置字段）。
const pendingJobAttachments = new Map<string, { images: ImageRef[]; expiresAt: number }>();

function storePendingJobImages(jobId: string, images: ImageRef[] | undefined) {
  if (!images?.length) return;
  const now = Date.now();
  for (const [k, v] of pendingJobAttachments) {
    if (v.expiresAt < now) pendingJobAttachments.delete(k);
  }
  pendingJobAttachments.set(jobId, { images: images.slice(0, 3), expiresAt: now + 30 * 60_000 });
}

function consumePendingJobImages(jobId: string): ImageRef[] {
  const entry = pendingJobAttachments.get(jobId);
  if (!entry) return [];
  pendingJobAttachments.delete(jobId);
  return entry.expiresAt >= Date.now() ? entry.images : [];
}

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

async function saveBridge(
  db: Db,
  userId: string,
  bridge: Partial<BridgeState>,
  chatSessions?: ChatSessionRecord[],
): Promise<void> {
  const kb = await loadKb(db);
  const nextBridge: BridgeState = {
    devices: (bridge.devices ?? kb.bridge.devices).slice(0, BRIDGE_DEVICE_LIMIT),
    jobs: (bridge.jobs ?? kb.bridge.jobs).slice(0, BRIDGE_JOB_LIMIT),
    primaryEngine: bridge.primaryEngine ?? kb.bridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE,
  };
  const r = await db.from('workbench_settings').upsert({
    owner_id: userId,
    kb: asJson({
      ...kb,
      ...(chatSessions !== undefined ? { chatSessions } : {}),
      bridge: nextBridge,
    }),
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
          sidecarMode: live.sidecarMode,
          defaultCwd: live.defaultCwd || d.defaultCwd,
          recentDirs: live.recentDirs.length ? live.recentDirs : d.recentDirs,
          ...(live.loadAvg !== undefined ? { loadAvg: live.loadAvg } : {}),
          ...(live.freeMemMb !== undefined ? { freeMemMb: live.freeMemMb } : {}),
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

async function resolveBridgeOwnerSession(
  ownerId: string,
  request?: Request,
): Promise<{ db: Db; sessionVersion: number } | null> {
  const mode = serverAuthMode();
  if (mode === 'local') {
    if (request && !localRequestAllowed(request)) return null;
    if (ownerId !== LOCAL_USER_ID) return null;
  }

  let sessionVersion = 1;
  if (mode === 'wechat') {
    const { pool } = await import('./selfhost-db.server');
    const acc = await pool().query<{ session_version: number }>('SELECT session_version FROM public.workbench_accounts WHERE id = $1', [ownerId]);
    const v = acc.rows[0]?.session_version;
    if (typeof v !== 'number') return null;
    sessionVersion = v;
  }

  const { selfDb } = await import('./selfhost-db.server');
  return { db: selfDb(ownerId), sessionVersion };
}

function runnableQueuedJob(
  device: BridgeDevice,
  jobsForDevice: readonly BridgeJob[],
  nowMs = Date.now(),
): { runnable: BridgeJob | null; updatedJobs: BridgeJob[] } {
  const runningLocal = jobsForDevice.filter((j) => j.status === 'running' && j.deliveryMode !== 'mcp_async');
  const queuedOldestFirst = [...jobsForDevice].reverse().filter((j) => j.status === 'queued');
  let runnable: BridgeJob | null = null;
  const reasons = new Map<string, string>();

  const loadBlocked = device.maxLoadAvg > 0 && device.loadAvg !== undefined && device.loadAvg > device.maxLoadAvg;
  const memBlocked = device.minFreeMemMb > 0 && device.freeMemMb !== undefined && device.freeMemMb < device.minFreeMemMb;
  const slotsFull = runningLocal.length >= device.maxConcurrency;

  for (let i = 0; i < queuedOldestFirst.length; i += 1) {
    const q = queuedOldestFirst[i]!;
    if (!runnable && !loadBlocked && !memBlocked && !slotsFull) {
      const dirKey = q.cwdMode === 'direct' ? normalizeDirKey(q.cwd) : '';
      const dirBusy = !!dirKey && runningLocal.some((r) => r.cwdMode === 'direct' && normalizeDirKey(r.cwd) === dirKey);
      if (!dirBusy) {
        runnable = q;
        continue;
      }
    }
    reasons.set(q.id, computeJobQueueReason(device, runningLocal, i, q, nowMs));
  }

  const updatedJobs = jobsForDevice.map((j) => {
    const reason = reasons.get(j.id);
    if (reason === undefined || reason === j.queueReason) return j;
    return { ...j, queueReason: reason, progress: reason };
  });
  return { runnable, updatedJobs };
}

// ── 对界面与服务端函数开放的能力 ──
export async function getPublicBridgeState({ db, userId }: Caller, nowMs = Date.now()): Promise<PublicBridgeState> {
  if (!bridgeSupported()) return { supported: false, devices: [], jobs: [], primaryEngine: DEFAULT_PRIMARY_ENGINE };
  let kb = await loadKb(db);

  // 自动释放超过 10 分钟未回传的异步外部会话等待锁，保留桌面会话历史不销毁。
  const staleJobs = kb.bridge.jobs.filter((j) => isBridgeJobStale(j, nowMs));
  if (staleJobs.length) {
    const nowIso = new Date(nowMs).toISOString();
    const staleIds = new Set(staleJobs.map((j) => j.id));
    await withUserLock(userId, async () => {
      const latest = await loadKb(db);
      const jobs = latest.bridge.jobs.map((j) =>
        staleIds.has(j.id) && isBridgeJobStale(j, nowMs)
          ? {
              ...j,
              status: 'failed' as const,
              finishedAt: nowIso,
              queueReason: '',
              progress: '等待外部会话回传超时',
              error: '等待 Antigravity 回传超时（超过 10 分钟），已释放工作台等待锁；桌面会话记录已保留，可重试或改用内置 DeepSeek',
              logs: [...j.logs, `${nowIso.slice(11, 19)} 超时自动释放等待锁（桌面会话保留）`].slice(-BRIDGE_LOG_LIMIT),
            }
          : j,
      );
      await saveBridge(db, userId, { jobs });
      kb = await loadKb(db);
    });
    for (const sj of staleJobs) {
      if ((sj.kind === 'task_understand' || sj.kind === 'task_step') && sj.taskId) {
        const expectedWork = sj.kind === 'task_understand' ? 'understand' : sj.stepId;
        const row = await db.from('workbench_tasks').select('revision,state').eq('id', sj.taskId).maybeSingle();
        const st = row.data ? upgradeState(row.data.state) : null;
        if (row.data && expectedWork && st?.working === expectedWork) {
          await agentFailTaskWork({ db, userId }, { taskId: sj.taskId, revision: row.data.revision, message: '等待外部会话回传超时（超过 10 分钟），可重试或改用内置模型' }).catch(() => undefined);
        }
      }
    }
  }

  const merged = mergePresenceIntoDevices(userId, kb.bridge.devices);
  return {
    supported: true,
    devices: toPublicBridgeDevices(merged, nowMs),
    jobs: kb.bridge.jobs,
    primaryEngine: kb.bridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE,
  };
}

export async function updatePrimaryEngine(
  caller: Caller,
  input: { mode: 'builtin' | 'device'; deviceId?: string | undefined; agentId?: string | undefined; model?: string | undefined },
): Promise<PrimaryEngineConfig> {
  if (!bridgeSupported()) throw new Error('当前运行模式暂不支持主 AI 引擎切换');
  let next!: PrimaryEngineConfig;
  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const prev = kb.bridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE;
    if (input.mode === 'device') {
      const devId = validUuid(input.deviceId ?? '');
      const hit = kb.bridge.devices.find((d) => d.id === devId && !d.revokedAt);
      if (!hit) throw new Error('没找到目标设备，请先在设置中完成设备接入');
      next = {
        mode: 'device',
        deviceId: devId,
        agentId: (input.agentId ?? prev.agentId ?? 'agy-app').trim().slice(0, 80) || 'agy-app',
        model: (input.model !== undefined ? input.model : prev.model).trim().slice(0, 120),
      };
    } else {
      next = {
        mode: 'builtin',
        deviceId: (input.deviceId ?? prev.deviceId).trim().slice(0, 80),
        agentId: (input.agentId ?? prev.agentId ?? 'agy-app').trim().slice(0, 80) || 'agy-app',
        model: (input.model !== undefined ? input.model : prev.model).trim().slice(0, 120) || DEFAULT_PRIMARY_ENGINE_MODEL,
      };
    }
    await saveBridge(caller.db, caller.userId, { primaryEngine: next });
  });
  return next;
}

function normalizeDeviceTags(raw?: readonly string[]): string[] {
  return [...new Set((raw ?? []).map((t) => t.trim().slice(0, 40)).filter(Boolean))].slice(0, 12);
}

export async function registerBridgeDevice(
  caller: Caller,
  input: { name: string; role?: BridgeDeviceRole; tags?: string[] },
): Promise<{ device: PublicBridgeDevice; token: string; installToken: string; installTokenExpiresAt: string }> {
  if (!bridgeSupported()) throw new Error('当前运行模式暂不支持跨设备桥接');
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new Error('请填写设备名称');
  const role: BridgeDeviceRole = input.role ?? 'general';
  const tags = normalizeDeviceTags(input.tags);
  const sessionVersion = await currentSessionVersion(caller.userId);
  const deviceId = randomUUID();
  const secret = randomBytes(24).toString('base64url');
  const installSecret = randomBytes(24).toString('base64url');
  const token = formatBridgeToken(caller.userId, deviceId, secret);
  const installToken = formatInstallToken(caller.userId, deviceId, installSecret);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const installTokenExpiresAt = new Date(nowMs + INSTALL_TOKEN_TTL_MS).toISOString();

  const device: BridgeDevice = {
    id: deviceId,
    name,
    role,
    platform: '',
    hostname: '',
    tags,
    agents: [],
    tokenHash: sha256Hex(secret),
    tokenLast4: secret.slice(-4),
    installTokenHash: sha256Hex(installSecret),
    installTokenExpiresAt,
    maxConcurrency: 1,
    maxLoadAvg: 0,
    minFreeMemMb: 0,
    defaultCwd: '',
    sidecarMode: false,
    recentDirs: [],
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
    const devices = [device, ...kb.bridge.devices.filter((d) => !d.revokedAt || kb.bridge.devices.length < BRIDGE_DEVICE_LIMIT)].slice(0, BRIDGE_DEVICE_LIMIT);
    await saveBridge(caller.db, caller.userId, { ...kb.bridge, devices });
  });

  log('info', 'bridge.device_registered', { role });
  const { tokenHash: _h, installTokenHash: _ih, ...pub } = device;
  return {
    device: { ...pub, online: false, connectionStatus: 'pending' },
    token,
    installToken,
    installTokenExpiresAt,
  };
}

export async function updateBridgeDevice(
  caller: Caller,
  input: {
    id: string;
    maxConcurrency?: number | undefined;
    maxLoadAvg?: number | undefined;
    minFreeMemMb?: number | undefined;
    tags?: string[] | undefined;
  },
): Promise<PublicBridgeDevice> {
  if (!bridgeSupported()) throw new Error('当前运行模式暂不支持跨设备桥接');
  const id = validUuid(input.id);
  let updated!: BridgeDevice;

  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const hit = kb.bridge.devices.find((d) => d.id === id && !d.revokedAt);
    if (!hit) throw new Error('没找到这台设备');
    updated = {
      ...hit,
      ...(input.maxConcurrency !== undefined ? { maxConcurrency: Math.min(BRIDGE_CONCURRENCY_MAX, Math.max(1, Math.round(input.maxConcurrency))) } : {}),
      ...(input.maxLoadAvg !== undefined ? { maxLoadAvg: Math.max(0, Number(input.maxLoadAvg.toFixed(1))) } : {}),
      ...(input.minFreeMemMb !== undefined ? { minFreeMemMb: Math.max(0, Math.round(input.minFreeMemMb)) } : {}),
      ...(input.tags !== undefined ? { tags: normalizeDeviceTags(input.tags) } : {}),
    };
    const devices = kb.bridge.devices.map((d) => (d.id === id ? updated : d));
    await saveBridge(caller.db, caller.userId, { ...kb.bridge, devices });
  });

  wakeDevice(caller.userId, id);
  const merged = mergePresenceIntoDevices(caller.userId, [updated]);
  return toPublicBridgeDevices(merged)[0]!;
}

export async function revokeBridgeDevice(caller: Caller, deviceId: string): Promise<void> {
  if (!bridgeSupported()) return;
  const id = validUuid(deviceId);
  const now = new Date().toISOString();
  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const devices = kb.bridge.devices.map((d) =>
      d.id === id ? { ...d, revokedAt: d.revokedAt || now, installTokenHash: '', installTokenExpiresAt: '' } : d,
    );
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
    model?: string | undefined;
    cwd?: string | undefined;
    cwdMode?: BridgeCwdMode | undefined;
    resumeConversationId?: string | undefined;
    allowOfflineQueue?: boolean | undefined;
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
    const online = isDeviceOnline(device);
    if (!online && !input.allowOfflineQueue) {
      throw new Error(`设备「${device.name}」当前离线，请确认对方电脑已启动桥接命令行（或勾选离线先排队）`);
    }

    const existing = activeJobForStep(kb.bridge.jobs, taskId, step.id);
    if (existing) throw new Error(`「${existing.deviceName}」正在执行这一步，请等待完成或先中止`);

    const matchedAgent = device.agents.find((a) => a.id === input.agentId);
    if (matchedAgent && !matchedAgent.available) {
      const rtStatus = runtimeStatusOf(matchedAgent);
      const hint = matchedAgent.loginHint || matchedAgent.detail || '请先检查本机配置';
      if (rtStatus === 'unauthenticated') {
        throw new Error(`设备「${device.name}」上的「${matchedAgent.label}」尚未登录授权：${hint}`);
      }
      if (rtStatus === 'offline' && input.agentId === 'agy-app') {
        throw new Error(`设备「${device.name}」未以官方 Sidecar 模式启动，无法拉起可见会话：${hint}`);
      }
      throw new Error(`设备「${device.name}」尚未检测到「${matchedAgent.label}」（${hint}）`);
    }

    const agentId = input.agentId.trim().slice(0, 80);
    const model =
      (input.model !== undefined
        ? input.model
        : agentId === 'agy-app' || agentId === 'agy'
          ? (kb.bridge.primaryEngine?.model ?? DEFAULT_PRIMARY_ENGINE_MODEL)
          : '')
        .trim()
        .slice(0, 120);
    const cwd = (input.cwd ?? step.executor?.cwd ?? '').trim().slice(0, 300);
    const cwdMode: BridgeCwdMode = input.cwdMode ?? step.executor?.cwdMode ?? 'direct';
    const deliveryMode = agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
    const resumeConversationId = (input.resumeConversationId ?? '').trim().slice(0, 120);
    const now = new Date().toISOString();
    const recordSeconds =
      agentId === 'screen-record'
        ? Math.min(BRIDGE_RECORD_SEC_MAX, Math.max(BRIDGE_RECORD_SEC_MIN, Math.round(input.recordSeconds ?? 15)))
        : undefined;

    const runningOnDevice = kb.bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
    const queuedAhead = kb.bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
    const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd, cwdMode });

    createdJob = {
      id: randomUUID(),
      kind: 'task_step',
      deviceId: device.id,
      deviceName: device.name,
      agentId,
      agentLabel: (input.agentLabel?.trim() || matchedAgent?.label || agentId).slice(0, 120),
      model,
      cwd,
      cwdMode,
      deliveryMode,
      conversationId: resumeConversationId,
      resumeConversationId,
      queueReason,
      triggeredBy: input.allowOfflineQueue ? '主 AI 引擎接管' : '机主手动派发',
      taskId,
      taskTitle: taskRes.data!.title.slice(0, 120),
      stepId: step.id,
      stepTitle: step.title.slice(0, 120),
      chatScope: '',
      chatSessionId: '',
      prompt: (input.prompt ?? '').trim().slice(0, 8000),
      ...(recordSeconds !== undefined ? { recordSeconds } : {}),
      status: 'queued',
      createdAt: now,
      startedAt: '',
      finishedAt: '',
      progress: queueReason,
      logs: [`${now.slice(11, 19)} ${online ? `已下发指令，正在唤醒「${device.name}」` : `设备离线，已入队列等「${device.name}」上线`}`],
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
      model: '',
      cwd: (input.cwd ?? '').trim().slice(0, 300),
      cwdMode: 'direct',
      deliveryMode: 'bridge_complete',
      conversationId: '',
      resumeConversationId: '',
      queueReason: '等待设备领取…',
      triggeredBy: '机主测试唤醒',
      taskId: '',
      taskTitle: '测试唤醒',
      stepId: '',
      stepTitle: matchedAgent?.label || input.agentId,
      chatScope: '',
      chatSessionId: '',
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

// 共用的目标设备选取与离线检查（供 L1 理解/改卡与 L2 对话接管复用）。
async function resolveTargetEngineDevice(
  caller: Caller,
  input: { deviceId?: string | undefined; agentId?: string | undefined; model?: string | undefined },
) {
  const kb = await loadKb(caller.db);
  const primary = kb.bridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE;
  const deviceId = validUuid(input.deviceId || primary.deviceId);
  const agentId = (input.agentId || primary.agentId || 'agy-app').trim().slice(0, 80) || 'agy-app';
  const model = (input.model !== undefined ? input.model : primary.model).trim().slice(0, 120);
  const merged = mergePresenceIntoDevices(caller.userId, kb.bridge.devices);
  const device = merged.find((d) => d.id === deviceId && !d.revokedAt);
  if (!device) throw new Error('没找到默认接管设备，请先在「设置 → 外部 Agent 与设备」检查配对状态');
  const matchedAgent = device.agents.find((a) => a.id === agentId);
  if (matchedAgent && !matchedAgent.available) {
    const rtStatus = runtimeStatusOf(matchedAgent);
    const hint = matchedAgent.loginHint || matchedAgent.detail || '请检查本机 Antigravity Sidecar 运行状态';
    if (rtStatus === 'offline' && agentId === 'agy-app') {
      throw new Error(`设备「${device.name}」未以官方 Sidecar 模式启动：${hint}`);
    }
    throw new Error(`设备「${device.name}」上的「${matchedAgent.label}」当前不可用（${hint}）`);
  }
  return { kb, device, deviceId, agentId, matchedAgent, model, online: isDeviceOnline(device) };
}

export async function dispatchTaskUnderstandToDevice(
  caller: Caller,
  input: { taskId: string; revision: number; deviceId?: string | undefined; agentId?: string | undefined; model?: string | undefined },
): Promise<{ job: BridgeJob }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持外部接管');
  const taskId = validUuid(input.taskId);
  const taskRes = await caller.db.from('workbench_tasks').select('id,title,revision,state').eq('id', taskId).maybeSingle();
  if (taskRes.error) throw new Error(taskRes.error.message);
  if (!taskRes.data) throw new Error('没找到这件任务');
  const state = upgradeState(taskRes.data.state);
  if (state.sample) throw new Error('示例任务仅用于演示，不由外部设备接管');
  if (state.status !== 'confirming') throw new Error('任务不在等待理解阶段');
  if (!needsUnderstanding(state)) throw new Error('任务已完成理解或无需重新理解');

  let createdJob!: BridgeJob;
  let targetDeviceId = '';
  let createdNew = false;

  await withUserLock(caller.userId, async () => {
    const { kb, device, deviceId, agentId, matchedAgent, model, online } = await resolveTargetEngineDevice(caller, input);
    targetDeviceId = deviceId;
    const existing = activeJobForUnderstand(kb.bridge.jobs, taskId);
    if (existing) {
      createdJob = existing;
      return;
    }

    const resumeConversationId = latestConversationForTask(kb.bridge.jobs, taskId, deviceId)?.conversationId.trim() ?? '';
    const deliveryMode = agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
    const runningOnDevice = kb.bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
    const queuedAhead = kb.bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
    const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd: '', cwdMode: 'direct' });
    const now = new Date().toISOString();

    createdJob = {
      id: randomUUID(),
      kind: 'task_understand',
      deviceId: device.id,
      deviceName: device.name,
      agentId,
      agentLabel: (matchedAgent?.label || agentId).slice(0, 120),
      model,
      cwd: '',
      cwdMode: 'direct',
      deliveryMode,
      conversationId: resumeConversationId,
      resumeConversationId,
      queueReason,
      triggeredBy: '主 AI 引擎接管',
      taskId,
      taskTitle: taskRes.data!.title.slice(0, 120),
      stepId: 'understand',
      stepTitle: '对齐理解与挑选 SOP',
      chatScope: '',
      chatSessionId: '',
      prompt: `任务「${taskRes.data!.title}」需要梳理目标、列出已知信息和拟定/匹配 SOP。`,
      status: 'queued',
      createdAt: now,
      startedAt: '',
      finishedAt: '',
      progress: queueReason,
      logs: [`${now.slice(11, 19)} ${online ? `已委派给「${device.name}」处理对齐理解` : `设备离线，已排队等「${device.name}」上线`}`],
      resultSummary: '',
      error: '',
      artifacts: [],
    };
    createdNew = true;
    const jobs = [createdJob, ...kb.bridge.jobs].slice(0, BRIDGE_JOB_LIMIT);
    await saveBridge(caller.db, caller.userId, { jobs });
  });

  if (createdNew) {
    wakeDevice(caller.userId, targetDeviceId);
    log('info', 'bridge.job_dispatched', { kind: 'task_understand', agentId: createdJob.agentId });
  }
  return { job: createdJob };
}

export async function dispatchTaskReviseToDevice(
  caller: Caller,
  input: {
    taskId: string;
    stepId: string;
    itemIndex: number;
    instruction: string;
    materialIds?: string[] | undefined;
    images?: ImageRef[] | undefined;
    deviceId?: string | undefined;
    agentId?: string | undefined;
    model?: string | undefined;
  },
): Promise<{ job: BridgeJob }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持外部接管');
  const taskId = validUuid(input.taskId);
  const instruction = input.instruction.trim().slice(0, 2000);
  if (!instruction && !input.materialIds?.length && !input.images?.length) throw new Error('请写下想让 AI 怎么修改这张卡片');

  const taskRes = await caller.db.from('workbench_tasks').select('id,title,revision,state').eq('id', taskId).maybeSingle();
  if (taskRes.error || !taskRes.data) throw new Error('没找到这件任务');
  const state = upgradeState(taskRes.data.state);
  const targetOut = state.outputs.find((o) => o.stepId === input.stepId);
  const targetItem = targetOut?.items[input.itemIndex];
  if (!targetOut || !targetItem) throw new Error('没找到要修改的成果卡片');

  let createdJob!: BridgeJob;
  let targetDeviceId = '';
  const jobId = randomUUID();

  let citedText = '';
  if (input.materialIds?.length) {
    const citedRes = await caller.db
      .from('workbench_materials')
      .select('title,content')
      .is('deleted_at' as never, null)
      .in('id', input.materialIds.slice(0, 10));
    if (!citedRes.error && citedRes.data?.length) {
      citedText = citedRes.data
        .map((m) => `【${m.title}】\n${m.content.slice(0, 3000)}`)
        .join('\n\n')
        .slice(0, 8000);
    }
  }

  await withUserLock(caller.userId, async () => {
    const { kb, device, deviceId, agentId, matchedAgent, model, online } = await resolveTargetEngineDevice(caller, input);
    targetDeviceId = deviceId;
    const existing = activeJobForRevise(kb.bridge.jobs, taskId, input.stepId, input.itemIndex);
    if (existing) throw new Error(`「${existing.deviceName}」正在按你的意见修改这张卡片`);

    const resumeConversationId = latestConversationForTask(kb.bridge.jobs, taskId, deviceId)?.conversationId.trim() ?? '';
    const deliveryMode = agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
    const runningOnDevice = kb.bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
    const queuedAhead = kb.bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
    const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd: '', cwdMode: 'direct' });
    const now = new Date().toISOString();

    const promptParts = [
      `请帮机主修改未确认成果卡片「${targetItem.title}」（itemId: ${targetItem.id}）。`,
      instruction ? `机主的修改要求：${instruction}` : '请结合所附资料/图片完善这张卡片的内容。',
      citedText ? `引用资料：\n${citedText}` : '',
    ].filter(Boolean);

    createdJob = {
      id: jobId,
      kind: 'task_revise',
      deviceId: device.id,
      deviceName: device.name,
      agentId,
      agentLabel: (matchedAgent?.label || agentId).slice(0, 120),
      model,
      cwd: '',
      cwdMode: 'direct',
      deliveryMode,
      conversationId: resumeConversationId,
      resumeConversationId,
      queueReason,
      triggeredBy: '主 AI 引擎接管',
      taskId,
      taskTitle: taskRes.data!.title.slice(0, 120),
      stepId: input.stepId.slice(0, 80),
      stepTitle: `${targetOut.title} · 改卡`.slice(0, 120),
      itemIndex: input.itemIndex,
      chatScope: '',
      chatSessionId: '',
      prompt: promptParts.join('\n\n').slice(0, 8000),
      status: 'queued',
      createdAt: now,
      startedAt: '',
      finishedAt: '',
      progress: queueReason,
      logs: [`${now.slice(11, 19)} ${online ? `已下发改卡给「${device.name}」` : `设备离线，已排队等「${device.name}」上线`}`],
      resultSummary: '',
      error: '',
      artifacts: [],
    };
    const jobs = [createdJob, ...kb.bridge.jobs].slice(0, BRIDGE_JOB_LIMIT);
    await saveBridge(caller.db, caller.userId, { jobs });
  });

  storePendingJobImages(jobId, input.images);
  // 顺手把单卡改写诉求留痕到任务右侧聊天记录里，避免改稿指令像黑盒一样消失
  try {
    const chatText = [
      `【改写第 ${input.itemIndex + 1} 张卡 · ${targetItem.title.slice(0, 60)}】${instruction || '按所附资料/图片完善内容'}`,
      input.materialIds?.length ? `（引用了 ${input.materialIds.length} 份资料）` : '',
      input.images?.length ? `（附了 ${input.images.length} 张图）` : '',
    ]
      .filter(Boolean)
      .join(' ');
    await caller.db.from('workbench_chat_messages').insert({
      owner_id: caller.userId,
      surface: 'tasks',
      role: 'user',
      content: chatText.slice(0, 4000),
      suggestions: asJson([]),
      task_id: taskId,
      created_at: createdJob.createdAt,
    });
  } catch {
    // 聊天留痕失败不阻断派发
  }
  wakeDevice(caller.userId, targetDeviceId);
  log('info', 'bridge.job_dispatched', { kind: 'task_revise', agentId: createdJob.agentId });
  return { job: createdJob };
}

export async function dispatchChatTurnToDevice(
  caller: Caller,
  input: {
    surface: 'home' | 'tasks' | 'sop' | 'knowledge';
    scope: string;
    message: string;
    taskId?: string | null | undefined;
    playbookId?: string | null | undefined;
    sessionId?: string | null | undefined;
    sessionTitle?: string | undefined;
    materialIds?: string[] | undefined;
    images?: ImageRef[] | undefined;
    deviceId?: string | undefined;
    agentId?: string | undefined;
    model?: string | undefined;
  },
): Promise<{
  job: BridgeJob;
  sessionId: string;
  userMessage: { id: string; surface: string; role: 'user' | 'ai'; content: string; created_at: string };
  chatSessions: ChatSessionRecord[];
}> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持外部接管对话');
  const rawMessage = input.message.trim();
  const matIds = input.materialIds?.slice(0, 10) ?? [];
  const imgs = input.images?.slice(0, 3) ?? [];
  if (!rawMessage && !matIds.length && !imgs.length) throw new Error('请先写下想说的话，或引用资料/附上图片');

  const displayUser = [
    rawMessage,
    matIds.length ? `（引用了 ${matIds.length} 份资料）` : '',
    imgs.length ? `（附了 ${imgs.length} 张图）` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const taskId = input.taskId ? validUuid(input.taskId) : null;
  const nowIso = new Date().toISOString();
  const ins = await caller.db
    .from('workbench_chat_messages')
    .insert({
      owner_id: caller.userId,
      surface: input.surface,
      role: 'user',
      content: displayUser.slice(0, 4000),
      suggestions: asJson([]),
      ...(taskId ? { task_id: taskId } : {}),
      created_at: nowIso,
    } as never)
    .select('id,surface,role,content,created_at')
    .single();
  if (ins.error || !ins.data) throw new Error('消息没有保存成功，请再试一次');

  const rawSid = input.sessionId?.trim() || '';
  const resolvedSessionId = !rawSid || rawSid === '__new__' || rawSid === '__legacy__' ? randomUUID().slice(0, 12) : rawSid;
  const jobId = randomUUID();
  let createdJob!: BridgeJob;
  let nextSessions: ChatSessionRecord[] = [];
  let targetDeviceId = '';

  await withUserLock(caller.userId, async () => {
    const { kb, device, deviceId, agentId, matchedAgent, model, online } = await resolveTargetEngineDevice(caller, input);
    targetDeviceId = deviceId;
    const activeChat = activeJobForChat(kb.bridge.jobs, input.scope, resolvedSessionId);
    if (activeChat) throw new Error('上一个问题还在等 Antigravity 回复，请稍候或先中止');

    nextSessions = recordSessionMessages(kb.chatSessions, {
      sessionId: resolvedSessionId,
      scope: input.scope,
      title: input.sessionTitle?.trim() || makeSessionTitle(rawMessage || displayUser),
      messageIds: [ins.data!.id],
      at: nowIso,
      deviceId,
    });
    const resumeConversationId = latestConversationForScope(kb.bridge.jobs, nextSessions, input.scope, resolvedSessionId, deviceId);
    const deliveryMode = agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
    const runningOnDevice = kb.bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
    const queuedAhead = kb.bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
    const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd: '', cwdMode: 'direct' });

    createdJob = {
      id: jobId,
      kind: 'chat_turn',
      deviceId: device.id,
      deviceName: device.name,
      agentId,
      agentLabel: (matchedAgent?.label || agentId).slice(0, 120),
      model,
      cwd: '',
      cwdMode: 'direct',
      deliveryMode,
      conversationId: resumeConversationId,
      resumeConversationId,
      queueReason,
      triggeredBy: '主 AI 引擎接管',
      taskId: taskId ?? '',
      taskTitle: input.playbookId ? `SOP:${input.playbookId}` : '',
      stepId: matIds.join(',').slice(0, 80),
      stepTitle: input.surface,
      chatScope: input.scope.slice(0, 80),
      chatSessionId: resolvedSessionId,
      prompt: displayUser.slice(0, 8000),
      status: 'queued',
      createdAt: nowIso,
      startedAt: '',
      finishedAt: '',
      progress: queueReason,
      logs: [`${nowIso.slice(11, 19)} ${online ? `已向「${device.name}」投递对话轮次` : `设备离线，对话已排队等「${device.name}」上线`}`],
      resultSummary: '',
      error: '',
      artifacts: [],
    };
    const jobs = [createdJob, ...kb.bridge.jobs].slice(0, BRIDGE_JOB_LIMIT);
    await saveBridge(caller.db, caller.userId, { jobs }, nextSessions);
  });

  storePendingJobImages(jobId, imgs);
  wakeDevice(caller.userId, targetDeviceId);
  log('info', 'bridge.job_dispatched', { kind: 'chat_turn', agentId: createdJob.agentId });
  return {
    job: createdJob,
    sessionId: resolvedSessionId,
    userMessage: {
      id: ins.data.id,
      surface: ins.data.surface,
      role: 'user',
      content: ins.data.content,
      created_at: ins.data.created_at,
    },
    chatSessions: nextSessions,
  };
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
    if ((hit.kind === 'task_step' || hit.kind === 'task_understand') && hit.taskId) {
      taskToRelease = { taskId: hit.taskId, stepId: hit.kind === 'task_understand' ? 'understand' : hit.stepId };
    }
    const jobs = kb.bridge.jobs.map((j) =>
      j.id === id
        ? {
            ...j,
            status: 'cancelled' as const,
            finishedAt: now,
            progress: '已由机主中止',
            logs: [...j.logs, `${now.slice(11, 19)} 机主中止了本次等待`].slice(-BRIDGE_LOG_LIMIT),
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
      await agentFailTaskWork(caller, { taskId, revision: row.data.revision, message: '已中止外部设备执行' }).catch(() => undefined);
    }
  }
  if (targetDeviceId) wakeDevice(caller.userId, targetDeviceId);
}

/** 清理已结束的跨设备执行记录（保留排队中和执行中） */
export async function clearFinishedBridgeJobs(caller: Caller): Promise<{ removed: number }> {
  if (!bridgeSupported()) return { removed: 0 };
  let removed = 0;
  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const kept = kb.bridge.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    removed = kb.bridge.jobs.length - kept.length;
    if (removed > 0) {
      await saveBridge(caller.db, caller.userId, { devices: kb.bridge.devices, jobs: kept });
    }
  });
  return { removed };
}

// ── 当外部 Agent（例如 Antigravity App 可见会话）通过 MCP 交回或失败时，自动同步对应跨设备 Job ──
async function syncTaskBridgeJob(
  caller: Caller,
  match: (j: BridgeJob) => boolean,
  outcome: 'done' | 'failed',
  summary: string,
  progressDone: string,
): Promise<void> {
  if (!bridgeSupported()) return;
  const now = new Date().toISOString();
  const cleanSummary = summary.trim().slice(0, 1000);
  let targetDeviceId = '';

  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const hit = kb.bridge.jobs.find((j) => (j.status === 'running' || j.status === 'queued') && match(j));
    if (!hit) return;
    targetDeviceId = hit.deviceId;
    const jobs = kb.bridge.jobs.map((j) =>
      j.id === hit.id
        ? {
            ...j,
            status: outcome,
            finishedAt: now,
            queueReason: '',
            progress: outcome === 'done' ? progressDone : '外部会话上报失败',
            ...(outcome === 'done'
              ? { resultSummary: cleanSummary || '已完成执行并经 MCP 写入工作台' }
              : { error: cleanSummary || '外部会话执行失败' }),
            logs: [
              ...j.logs,
              `${now.slice(11, 19)} ${outcome === 'done' ? progressDone : `外部会话失败：${cleanSummary}`}`,
            ].slice(-BRIDGE_LOG_LIMIT),
          }
        : j,
    );
    await saveBridge(caller.db, caller.userId, { devices: kb.bridge.devices, jobs });
  });

  if (targetDeviceId) {
    wakeDevice(caller.userId, targetDeviceId);
    log('info', 'bridge.job_synced_mcp', { outcome });
  }
}

export async function syncBridgeJobOnStepSettled(
  caller: Caller,
  input: { taskId: string; stepId: string; outcome: 'done' | 'failed'; summary: string },
): Promise<void> {
  return syncTaskBridgeJob(
    caller,
    (j) => j.kind === 'task_step' && j.taskId === input.taskId && j.stepId === input.stepId,
    input.outcome,
    input.summary,
    '已由外部会话经 MCP 交回成果',
  );
}

export async function syncBridgeJobOnUnderstandSettled(
  caller: Caller,
  input: { taskId: string; outcome: 'done' | 'failed'; summary: string },
): Promise<void> {
  return syncTaskBridgeJob(
    caller,
    (j) => j.kind === 'task_understand' && j.taskId === input.taskId,
    input.outcome,
    input.summary,
    '已由外部会话经 MCP 提交理解与方案',
  );
}

export async function syncBridgeJobOnReviseSettled(
  caller: Caller,
  input: { taskId: string; stepId: string; outcome: 'done' | 'failed'; summary: string },
): Promise<void> {
  await syncTaskBridgeJob(
    caller,
    (j) => j.kind === 'task_revise' && j.taskId === input.taskId && j.stepId === input.stepId,
    input.outcome,
    input.summary,
    '已由外部会话经 MCP 修改卡片',
  );
  // 把改卡结果与所属 Antigravity 会话号回写到任务聊天记录，方便溯源
  try {
    const kb = await loadKb(caller.db);
    const settled = kb.bridge.jobs.find(
      (j) => j.kind === 'task_revise' && j.taskId === input.taskId && j.stepId === input.stepId,
    );
    const cid = settled?.conversationId?.trim();
    const convHint = cid && cid !== input.taskId && cid !== settled?.id ? `（Antigravity 会话 ${cid.slice(0, 8)}）` : '';
    const msg =
      input.outcome === 'done'
        ? `已更新第 ${(settled?.itemIndex ?? 0) + 1} 张卡片${convHint}，直接在左侧卡片查看并确认即可。`
        : `卡片改写未完成${convHint}：${input.summary.slice(0, 200)}`;
    await caller.db.from('workbench_chat_messages').insert({
      owner_id: caller.userId,
      surface: 'tasks',
      role: 'ai',
      content: msg,
      suggestions: asJson([]),
      task_id: input.taskId,
      created_at: new Date().toISOString(),
    });
  } catch {
    // 聊天留痕失败不阻断主流程
  }
}

const sopProposalStepInputSchema = z.object({
  title: z.string().min(1).max(120),
  detail: z.string().max(1500).default(''),
  kind: z
    .preprocess((v) => (v === 'collect' || v === 'think' || v === 'draft' || v === 'review' ? 'work' : v), z.enum(['work', ...RISKY_KINDS]))
    .default('work'),
  requiresConfirmation: z.boolean().default(true),
  pauseOnQuestion: z.boolean().default(false),
  needs: z.array(z.enum(['business', 'client', 'knowledge'])).max(3).default([]),
  ask: z.string().max(300).default(''),
  output: z.enum(['文档', '表格', '内容', '客户资料']).default('文档'),
  outputName: z.string().max(120).default(''),
  outputPath: z.string().max(200).default(''),
});

export const postWorkbenchReplySchema = z.object({
  jobId: z.string().uuid(),
  reply: z.string().min(1).max(5000),
  kind: z.enum(['opinion', 'question']).default('opinion'),
  conversationId: z.string().max(120).optional(),
  suggestions: z.array(z.string().max(40)).max(4).default([]),
  layout: z
    .array(
      z.object({
        taskId: z.string().uuid(),
        project: z.string().max(60).default(''),
        priority: z.enum(['low', 'medium', 'high']).default('medium'),
        horizon: z.enum(['short', 'long']).default('short'),
      }),
    )
    .max(50)
    .default([]),
  taskPlan: z
    .object({
      create: z.array(z.string().min(1).max(120)).max(10).default([]),
      remove: z.array(z.string().uuid()).max(10).default([]),
    })
    .optional(),
  sopProposal: z
    .object({
      mode: z.enum(['create', 'update']),
      playbookId: z.string().uuid().nullable().default(null),
      title: z.string().min(1).max(120),
      purpose: z.string().max(500).default(''),
      note: z.string().max(500).default(''),
      steps: z.array(sopProposalStepInputSchema).min(1).max(20),
    })
    .nullable()
    .optional(),
  taskProposal: z
    .object({
      type: z.enum(['back', 'redo', 'attach', 'edit_step', 'handoff_sop', 'handoff_knowledge', 'handoff_tasks']),
      summary: z.string().min(1).max(120),
      note: z.string().max(1200).default(''),
      stepTitle: z.string().max(120).default(''),
    })
    .nullable()
    .optional(),
  kbCategories: z
    .array(
      z.object({
        materialId: z.string().uuid(),
        category: z.string().min(1).max(130),
      }),
    )
    .max(200)
    .default([]),
  deltas: workbenchDeltaInputSchema.optional(),
});

export async function postWorkbenchReply(
  caller: Caller,
  rawInput: z.infer<typeof postWorkbenchReplySchema>,
): Promise<{ ok: true; jobId: string; messageId: string; conversationId: string; deltaReceipt?: string }> {
  const input = postWorkbenchReplySchema.parse(rawInput);
  const kb0 = await loadKb(caller.db);
  const job = kb0.bridge.jobs.find((j) => j.id === input.jobId && j.kind === 'chat_turn');
  if (!job) throw new AgentError('没找到对应的右侧对话任务（jobId 无效或不是对话轮次）');
  if (job.status === 'cancelled') throw new AgentError('机主已经中止了这轮等待，这次不再写入对话');

  const isTaskChat = job.chatScope.startsWith('task:') && !!job.taskId;
  const surface = (['home', 'tasks', 'sop', 'knowledge'].includes(job.stepTitle) ? job.stepTitle : 'tasks') as 'home' | 'tasks' | 'sop' | 'knowledge';
  const reply = input.reply.trim().slice(0, 4000);
  const suggestions = input.suggestions.map((s) => s.trim().slice(0, 40)).filter(Boolean).slice(0, 4);

  let validLayout: BridgeChatReply['layout'] = [];
  let validTaskPlan: { create: string[]; remove: string[] } | undefined;
  let validSop: NonNullable<BridgeChatReply['sop']> | null = null;
  let kbChanged = 0;

  if (!isTaskChat && (surface === 'tasks' || surface === 'home')) {
    const tRes = await caller.db.from('workbench_tasks').select('id').limit(300);
    const allowedTaskIds = new Set((tRes.data ?? []).map((x) => x.id));
    if (surface === 'tasks' && input.layout.length) {
      validLayout = input.layout
        .filter((l) => allowedTaskIds.has(l.taskId))
        .map((l) => ({
          id: l.taskId,
          project: cleanProject(l.project),
          priority: l.priority,
          horizon: l.horizon,
        }));
    }
    if (surface === 'tasks' && input.taskPlan) {
      validTaskPlan = {
        create: input.taskPlan.create.map((x) => x.trim().slice(0, 120)).filter(Boolean).slice(0, 10),
        remove: input.taskPlan.remove.filter((id) => allowedTaskIds.has(id)).slice(0, 10),
      };
    }
  }

  if (!isTaskChat && input.sopProposal) {
    const sp = input.sopProposal;
    const prefix = `mcp-${Date.now().toString(36)}-`;
    const steps: WorkflowStep[] = sp.steps.map((s, idx) => ({
      id: `${prefix}${idx + 1}`,
      title: s.title.trim().slice(0, 120),
      detail: s.detail.trim().slice(0, 1500),
      kind: s.kind,
      requiresConfirmation: s.requiresConfirmation,
      pauseOnQuestion: s.pauseOnQuestion,
      needs: s.needs,
      ask: s.ask.trim().slice(0, 300),
      output: s.output,
      outputName: s.outputName.trim().slice(0, 120),
      outputPath: cleanCategory(s.outputPath),
    }));
    let note = sp.note.trim().slice(0, 500) || (sp.mode === 'create' ? '由 Antigravity 起草的新 SOP，待审定试跑' : '由 Antigravity 提议调整步骤');
    if (sp.mode === 'update' && sp.playbookId) {
      const pRes = await caller.db.from('workbench_playbooks').select('id,current_version').eq('id', sp.playbookId).maybeSingle();
      if (pRes.data) {
        const vRes = await caller.db.from('workbench_versions').select('steps').eq('playbook_id', pRes.data.id).eq('version', pRes.data.current_version).maybeSingle();
        if (Array.isArray(vRes.data?.steps)) {
          const oldSteps = vRes.data.steps as WorkflowStep[];
          const draftList: DraftStep[] = steps.map((x) => ({ ...x }));
          const restored = restoreSteps(oldSteps, draftList);
          const diff = diffSteps(oldSteps, draftList);
          note = `${sp.note.trim() || '提议调整步骤'}（${describeDiff(diff)}）`.slice(0, 500);
          validSop = {
            mode: 'update',
            playbookId: sp.playbookId,
            title: sp.title.trim().slice(0, 120),
            purpose: sp.purpose.trim().slice(0, 500),
            note,
            steps: restored.map((x, idx) => ({ ...x, id: `${prefix}${idx + 1}` })),
          };
        }
      }
    }
    if (!validSop) {
      validSop = {
        mode: sp.mode,
        playbookId: sp.mode === 'update' ? sp.playbookId : null,
        title: sp.title.trim().slice(0, 120),
        purpose: sp.purpose.trim().slice(0, 500),
        note,
        steps,
      };
    }
  }

  if (!isTaskChat && surface === 'knowledge' && input.kbCategories.length) {
    const kbFiles = await caller.db
      .from('workbench_materials')
      .select('id,category,proposed_category')
      .eq('kind', 'knowledge')
      .is('deleted_at' as never, null)
      .limit(400);
    if (!kbFiles.error && kbFiles.data) {
      const validIds = new Set(kbFiles.data.map((f) => f.id));
      const grouped = new Map<string, string[]>();
      for (const item of input.kbCategories) {
        if (!validIds.has(item.materialId)) continue;
        const cat = cleanCategory(item.category) || UNSORTED;
        grouped.set(cat, [...(grouped.get(cat) ?? []), item.materialId]);
      }
      for (const [cat, ids] of grouped) {
        const up = await caller.db.from('workbench_materials').update({ proposed_category: cat }).in('id', ids).eq('kind', 'knowledge');
        if (!up.error) kbChanged += ids.length;
      }
    }
  }

  const nowIso = new Date().toISOString();
  const ins = await caller.db
    .from('workbench_chat_messages')
    .insert({
      owner_id: caller.userId,
      surface,
      role: 'ai',
      content: reply,
      suggestions: asJson(suggestions),
      ...(isTaskChat ? { task_id: job.taskId } : {}),
      created_at: nowIso,
    } as never)
    .select('id')
    .single();
  if (ins.error || !ins.data) throw new AgentError('保存回复消息失败，请重试');

  const convId = (input.conversationId?.trim() || job.conversationId).slice(0, 120);
  let deltaReceipt = '';
  if (input.deltas && hasAnyDelta(input.deltas)) {
    const { agentSyncWorkbenchDelta } = await import('./agent-api.server');
    const syncRes = await agentSyncWorkbenchDelta(caller, input.deltas);
    deltaReceipt = syncRes.receipt_markdown;
  }

  const replyPayload: BridgeChatReply = {
    reply,
    messageIds: [ins.data.id],
    kind: input.kind,
    suggestions,
    layout: validLayout,
    ...(validTaskPlan ? { taskPlan: validTaskPlan } : {}),
    ...(validSop ? { sop: validSop } : {}),
    ...(isTaskChat && input.taskProposal ? { taskProposal: input.taskProposal } : {}),
    kbChanged,
  };

  await withUserLock(caller.userId, async () => {
    const kb = await loadKb(caller.db);
    const nextSessions = recordSessionMessages(kb.chatSessions, {
      sessionId: job.chatSessionId || randomUUID().slice(0, 12),
      scope: job.chatScope || surface,
      title: makeSessionTitle(job.prompt || reply),
      messageIds: [ins.data!.id],
      at: nowIso,
      conversationId: convId,
      deviceId: job.deviceId,
    });
    const jobs = kb.bridge.jobs.map((j) =>
      j.id === job.id
        ? {
            ...j,
            status: 'done' as const,
            finishedAt: nowIso,
            queueReason: '',
            ...(convId ? { conversationId: convId } : {}),
            progress: '已由 Antigravity 回传回复',
            resultSummary: reply.slice(0, 400),
            replyPayload,
            logs: [
              ...j.logs,
              `${nowIso.slice(11, 19)} 已经 post_workbench_reply 交回回复${deltaReceipt ? '（含增量同步）' : ''}`,
            ].slice(-BRIDGE_LOG_LIMIT),
          }
        : j,
    );
    await saveBridge(caller.db, caller.userId, { jobs }, nextSessions);
  });

  wakeDevice(caller.userId, job.deviceId);
  log('info', 'bridge.job_synced_mcp', { outcome: 'done', hasDeltas: !!deltaReceipt });
  return {
    ok: true,
    jobId: job.id,
    messageId: ins.data.id,
    conversationId: convId,
    ...(deltaReceipt ? { deltaReceipt } : {}),
  };
}

// ── 设备侧 HTTP 接口鉴权、安装令牌交换与回调核心（可脱离 HTTP 单元测试） ──
export interface BridgeAuthContext {
  caller: Caller;
  deviceId: string;
  deviceName: string;
}

export async function authenticateBridgeToken(rawToken: string, request?: Request): Promise<BridgeAuthContext | null> {
  if (!bridgeSupported()) return null;
  const parsed = parseBridgeToken(rawToken);
  if (!parsed) return null;

  const owner = await resolveBridgeOwnerSession(parsed.ownerId, request);
  if (!owner) return null;

  const kb = await loadKb(owner.db);
  const device = kb.bridge.devices.find((d) => d.id === parsed.deviceId && !d.revokedAt);
  if (!device) return null;
  if (serverAuthMode() === 'wechat' && device.sessionVersion !== owner.sessionVersion) return null;
  if (!verifySecretHash(device.tokenHash, parsed.secret)) return null;

  return { caller: { db: owner.db, userId: parsed.ownerId }, deviceId: device.id, deviceName: device.name };
}

export async function exchangeInstallToken(
  rawInstallToken: string,
  request?: Request,
  dbOverride?: Db,
): Promise<{ ok: true; deviceId: string; deviceName: string; token: string } | null> {
  if (!bridgeSupported()) return null;
  const parsed = parseInstallToken(rawInstallToken);
  if (!parsed) return null;

  const owner = dbOverride
    ? { db: dbOverride, sessionVersion: 1 }
    : await resolveBridgeOwnerSession(parsed.ownerId, request);
  if (!owner) return null;

  let result: { ok: true; deviceId: string; deviceName: string; token: string } | null = null;
  await withUserLock(parsed.ownerId, async () => {
    const kb = await loadKb(owner.db);
    const device = kb.bridge.devices.find((d) => d.id === parsed.deviceId && !d.revokedAt);
    if (!device || !device.installTokenHash) return;
    if (serverAuthMode() === 'wechat' && device.sessionVersion !== owner.sessionVersion) return;
    const expMs = Date.parse(device.installTokenExpiresAt);
    if (!Number.isFinite(expMs) || expMs < Date.now()) return;
    if (!verifySecretHash(device.installTokenHash, parsed.secret)) return;

    const freshSecret = randomBytes(24).toString('base64url');
    const freshToken = formatBridgeToken(parsed.ownerId, device.id, freshSecret);
    const devices = kb.bridge.devices.map((d) =>
      d.id === device.id
        ? {
            ...d,
            tokenHash: sha256Hex(freshSecret),
            tokenLast4: freshSecret.slice(-4),
            installTokenHash: '',
            installTokenExpiresAt: '',
          }
        : d,
    );
    await saveBridge(owner.db, parsed.ownerId, { ...kb.bridge, devices });
    result = { ok: true, deviceId: device.id, deviceName: device.name, token: freshToken };
  });

  if (result) log('info', 'bridge.device_exchanged', {});
  return result;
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
  sidecarMode: z.boolean().default(false),
  defaultCwd: z.string().max(300).default(''),
  recentDirs: z.array(z.string().max(300)).max(20).default([]),
  loadAvg: z.number().nonnegative().optional(),
  freeMemMb: z.number().int().nonnegative().optional(),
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
    sidecarMode: input.sidecarMode,
    defaultCwd: input.defaultCwd,
    recentDirs: input.recentDirs,
    loadAvg: input.loadAvg,
    freeMemMb: input.freeMemMb,
  });

  let cancelJobIds: string[] = [];
  let hasQueued = false;
  const agentsSig = (xs: BridgeAgent[]) =>
    xs
      .map(
        (a) =>
          `${a.id}:${a.available ? 1 : 0}:${runtimeStatusOf(a)}:${a.detail}:${(a.models ?? []).map((m) => m.id).join(',')}`,
      )
      .join('|');
  const shouldPersist =
    !prevLive ||
    prevLive.platform !== input.platform ||
    prevLive.hostname !== input.hostname ||
    prevLive.sidecarMode !== input.sidecarMode ||
    prevLive.defaultCwd !== input.defaultCwd ||
    prevLive.recentDirs.join('|') !== input.recentDirs.join('|') ||
    agentsSig(prevLive.agents) !== agentsSig(input.agents);

  if (shouldPersist) {
    await withUserLock(auth.caller.userId, async () => {
      const kb = await loadKb(auth.caller.db);
      cancelJobIds = kb.bridge.jobs.filter((j) => j.deviceId === auth.deviceId && j.status === 'cancelled').map((j) => j.id);
      hasQueued = kb.bridge.jobs.some((j) => j.deviceId === auth.deviceId && j.status === 'queued');
      const devices = kb.bridge.devices.map((d) =>
        d.id === auth.deviceId
          ? {
              ...d,
              lastSeenAt: now,
              platform: input.platform || d.platform,
              hostname: input.hostname || d.hostname,
              agents: input.agents,
              sidecarMode: input.sidecarMode,
              defaultCwd: input.defaultCwd || d.defaultCwd,
              recentDirs: input.recentDirs.length ? input.recentDirs : d.recentDirs,
              ...(input.loadAvg !== undefined ? { loadAvg: input.loadAvg } : {}),
              ...(input.freeMemMb !== undefined ? { freeMemMb: input.freeMemMb } : {}),
            }
          : d,
      );
      await saveBridge(auth.caller.db, auth.caller.userId, { devices, jobs: kb.bridge.jobs });
    });
  } else {
    const kb = await loadKb(auth.caller.db);
    cancelJobIds = kb.bridge.jobs.filter((j) => j.deviceId === auth.deviceId && j.status === 'cancelled').map((j) => j.id);
    hasQueued = kb.bridge.jobs.some((j) => j.deviceId === auth.deviceId && j.status === 'queued');
  }

  if (hasQueued) wakeDevice(auth.caller.userId, auth.deviceId);
  return { ok: true, serverTime: now, cancelJobIds };
}

export async function claimNextJobForDevice(auth: BridgeAuthContext): Promise<{ job: BridgeJob; context?: unknown } | null> {
  const key = presenceKey(auth.caller.userId, auth.deviceId);
  const prev = livePresence.get(key);
  const now = new Date().toISOString();
  if (prev) livePresence.set(key, { ...prev, lastSeenAt: now });

  let candidate: BridgeJob | null = null;
  await withUserLock(auth.caller.userId, async () => {
    const kb = await loadKb(auth.caller.db);
    const mergedDevices = mergePresenceIntoDevices(auth.caller.userId, kb.bridge.devices);
    const device = mergedDevices.find((d) => d.id === auth.deviceId && !d.revokedAt);
    if (!device) return;

    const deviceJobs = kb.bridge.jobs.filter((j) => j.deviceId === auth.deviceId);
    const { runnable, updatedJobs } = runnableQueuedJob(device, deviceJobs);
    const updatedMap = new Map(updatedJobs.map((j) => [j.id, j]));

    if (!runnable) {
      const changed = updatedJobs.some((u, idx) => u !== deviceJobs[idx]);
      if (changed) {
        const jobs = kb.bridge.jobs.map((j) => updatedMap.get(j.id) ?? j);
        await saveBridge(auth.caller.db, auth.caller.userId, { devices: kb.bridge.devices, jobs });
      }
      return;
    }

    candidate = {
      ...runnable,
      status: 'running',
      startedAt: now,
      queueReason: '',
      progress: `${auth.deviceName} 已接单，准备执行…`,
      logs: [...runnable.logs, `${now.slice(11, 19)} 设备已领取任务`].slice(-BRIDGE_LOG_LIMIT),
    };
    const jobs = kb.bridge.jobs.map((j) => (j.id === runnable.id ? candidate! : (updatedMap.get(j.id) ?? j)));
    await saveBridge(auth.caller.db, auth.caller.userId, { devices: kb.bridge.devices, jobs });
  });

  if (!candidate) return null;
  const claimedJob = candidate as BridgeJob;
  if (claimedJob.kind === 'probe') {
    return { job: claimedJob };
  }

  try {
    if (claimedJob.kind === 'task_understand') {
      const rowRes = await auth.caller.db.from('workbench_tasks').select('revision').eq('id', claimedJob.taskId).maybeSingle();
      if (rowRes.error || !rowRes.data) throw new Error('没找到对应的工作台任务');
      const understandCtx = await agentClaimUnderstanding(auth.caller, { taskId: claimedJob.taskId, revision: rowRes.data.revision });
      return { job: claimedJob, context: understandCtx };
    }

    if (claimedJob.kind === 'task_revise') {
      const rowRes = await auth.caller.db.from('workbench_tasks').select('title,revision,state').eq('id', claimedJob.taskId).maybeSingle();
      if (rowRes.error || !rowRes.data) throw new Error('没找到对应的工作台任务');
      const st = upgradeState(rowRes.data.state);
      const out = st.outputs.find((o) => o.stepId === claimedJob.stepId);
      const item = out?.items[claimedJob.itemIndex ?? 0];
      if (!out || !item) throw new Error('对应草稿卡片已被确认或删除');
      const images = consumePendingJobImages(claimedJob.id);
      return {
        job: claimedJob,
        context: {
          task_id: claimedJob.taskId,
          revision: rowRes.data.revision,
          step_id: claimedJob.stepId,
          item_id: item.id,
          item_title: item.title,
          current_body: item.body,
          ...(images.length ? { images } : {}),
        },
      };
    }

    if (claimedJob.kind === 'chat_turn') {
      const surface = claimedJob.stepTitle || 'tasks';
      const isTaskChat = claimedJob.chatScope.startsWith('task:') && !!claimedJob.taskId;
      const citedIds = claimedJob.stepId ? claimedJob.stepId.split(',').filter(Boolean) : [];
      const [kbNow, chatRes, citedRes, sopsRes] = await Promise.all([
        loadKb(auth.caller.db),
        (isTaskChat
          ? auth.caller.db.from('workbench_chat_messages').select('id,surface,role,content,created_at').eq('task_id', claimedJob.taskId)
          : auth.caller.db.from('workbench_chat_messages').select('id,surface,role,content,created_at').is('task_id', null)
        )
          .order('created_at', { ascending: false })
          .limit(30),
        citedIds.length
          ? auth.caller.db.from('workbench_materials').select('id,title,category,content').is('deleted_at' as never, null).in('id', citedIds)
          : Promise.resolve({ data: [], error: null }),
        auth.caller.db.from('workbench_playbooks').select('id,title,status,purpose').order('created_at', { ascending: false }).limit(30),
      ]);
      const sess = kbNow.chatSessions.find((s) => s.scope === claimedJob.chatScope && s.id === claimedJob.chatSessionId);
      const rawHistory = chatRes.data ?? [];
      const scopedHistory = (sess ? rawHistory.filter((m) => sess.messageIds.includes(m.id)) : rawHistory)
        .slice(0, 12)
        .reverse()
        .map((m) => ({ role: m.role, content: m.content.slice(0, 800) }));

      let taskSnapshot: unknown = undefined;
      if (claimedJob.taskId) {
        const tRow = await auth.caller.db.from('workbench_tasks').select('id,title,revision,state').eq('id', claimedJob.taskId).maybeSingle();
        if (tRow.data) {
          const ts = upgradeState(tRow.data.state);
          taskSnapshot = {
            id: tRow.data.id,
            title: tRow.data.title,
            revision: tRow.data.revision,
            status: ts.status,
            goal: ts.understanding.goal,
            steps: ts.steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
          };
        }
      }
      const images = consumePendingJobImages(claimedJob.id);
      return {
        job: claimedJob,
        context: {
          surface,
          scope: claimedJob.chatScope,
          sessionId: claimedJob.chatSessionId,
          playbookId: claimedJob.taskTitle.startsWith('SOP:') ? claimedJob.taskTitle.slice(4) : '',
          history: scopedHistory,
          citedMaterials: (citedRes.data ?? []).map((m) => ({ id: m.id, title: m.title, category: m.category, content: m.content.slice(0, 6000) })),
          playbooks: sopsRes.data ?? [],
          ...(taskSnapshot ? { task: taskSnapshot } : {}),
          ...(images.length ? { images } : {}),
        },
      };
    }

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
    wakeDevice(auth.caller.userId, auth.deviceId);
    return null;
  }
}

export async function reportBridgeProgress(
  auth: BridgeAuthContext,
  input: {
    jobId: string;
    progress?: string | undefined;
    logLine?: string | undefined;
    conversationId?: string | undefined;
    deliveryMode?: 'bridge_complete' | 'mcp_async' | undefined;
  },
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
      const safeConvId =
        input.conversationId?.trim() &&
        input.conversationId.trim() !== j.taskId &&
        input.conversationId.trim() !== j.id
          ? input.conversationId.trim().slice(0, 120)
          : '';
      return {
        ...j,
        ...(input.progress?.trim() ? { progress: input.progress.trim().slice(0, 300) } : {}),
        ...(safeConvId ? { conversationId: safeConvId } : {}),
        ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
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
  conversationId: z.string().max(120).optional(),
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
            queueReason: '',
            progress: '已完成',
            resultSummary: summary.slice(0, 2000),
            artifacts: input.artifacts,
            ...(input.conversationId?.trim() &&
            input.conversationId.trim() !== j.taskId &&
            input.conversationId.trim() !== j.id
              ? { conversationId: input.conversationId.trim().slice(0, 120) }
              : {}),
            logs: [...j.logs, `${now.slice(11, 19)} 执行完成并已回传`].slice(-BRIDGE_LOG_LIMIT),
          }
        : j,
    );
    await saveBridge(auth.caller.db, auth.caller.userId, { devices: kb.bridge.devices, jobs });
  });

  wakeDevice(auth.caller.userId, auth.deviceId);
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
      if ((j.kind === 'task_step' || j.kind === 'task_understand') && j.taskId) {
        taskIdToFail = j.taskId;
        stepIdToFail = j.kind === 'task_understand' ? 'understand' : j.stepId;
      }
      return {
        ...j,
        status: 'failed' as const,
        finishedAt: now,
        queueReason: '',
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
  wakeDevice(auth.caller.userId, auth.deviceId);
  log('warn', 'bridge.job_failed', {});
  return { ok: true };
}

// ── HTTP Route Handlers ──
const noStore = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleBridgeRegister(request: Request): Promise<Response> {
  const parsed = z.object({ installToken: z.string().min(10).max(260) }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return noStore({ error: '缺少一次性安装令牌' }, 400);
  try {
    const res = await exchangeInstallToken(parsed.data.installToken, request);
    if (!res) return noStore({ error: '安装令牌无效、已过期或已使用过，请在设置页重新生成' }, 401);
    return noStore(res);
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '设备登记失败' }, 500);
  }
}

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
      conversationId: z.string().max(120).optional(),
      deliveryMode: z.enum(['bridge_complete', 'mcp_async']).optional(),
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
