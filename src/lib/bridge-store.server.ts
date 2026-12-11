// 跨设备桥接状态存储与进程内瞬态表：
// - BridgeState 规范化/读取/事务级 SELECT ... FOR UPDATE 变更（复用 mutateKb）。
// - 进程内仅存机器实时在线表（livePresence）、长轮询唤醒器、完成等待器、L3 瞬态结果与待取图片附件，不落库。
import type { Caller, Db } from './caller.server';
import type { ChatSessionRecord } from './chat-sessions';
import {
  BRIDGE_DEVICE_LIMIT,
  BRIDGE_JOB_LIMIT,
  DEFAULT_PRIMARY_ENGINE,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  assertAllowedBridgeModel,
  bridgeStateSchema,
  isDeviceOnline,
  pruneBridgeJobs,
  runtimeStatusOf,
  type BridgeAgent,
  type BridgeDevice,
  type BridgeJob,
  type BridgeState,
} from './device-bridge';
import { serverCapabilities } from './edition';
import { mutateKb, readKb } from './kb-settings.server';
import type { KbSettings } from './settings-shape';
import type { ImageRef } from './workbench-engine';

export const bridgeSupported = (): boolean => serverCapabilities().bridgeEnabled;

export interface LivePresence {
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

export interface L3JobContext {
  call: string;
  system: string;
  schema: Record<string, unknown>;
  user: unknown;
}

export const presenceKey = (userId: string, deviceId: string): string => `${userId}:${deviceId}`;

const livePresence = new Map<string, LivePresence>();
const waiters = new Map<string, Set<() => void>>();
const jobCompletionWaiters = new Map<string, Set<(job: BridgeJob) => void>>();
const bridgeUpdateListeners = new Map<string, Set<(jobs: BridgeJob[]) => void>>();
const completedL3Results = new Map<string, { raw: string; expiresAt: number }>();
// 暂存待设备领取的图片附件（内存暂存 30 分钟，领单即取即清，不写进数据库设置字段）。
const pendingJobAttachments = new Map<string, { images: ImageRef[]; expiresAt: number }>();
const l3JobContextMap = new Map<string, L3JobContext & { createdAt: number }>();

export function normalizeBridgeState(raw: unknown): BridgeState {
  const parsed = bridgeStateSchema.parse(raw ?? {});
  return {
    devices: parsed.devices.slice(0, BRIDGE_DEVICE_LIMIT),
    jobs: pruneBridgeJobs(parsed.jobs, BRIDGE_JOB_LIMIT),
    primaryEngine: parsed.primaryEngine ?? DEFAULT_PRIMARY_ENGINE,
  };
}

export async function readBridge(db: Db): Promise<BridgeState> {
  const kb = await readKb(db);
  return normalizeBridgeState(kb.bridge);
}

export async function mutateBridge<T>(
  db: Db,
  userId: string,
  fn: (
    bridge: BridgeState,
    settings: KbSettings,
  ) =>
    | { bridge?: Partial<BridgeState>; chatSessions?: ChatSessionRecord[]; result: T }
    | Promise<{ bridge?: Partial<BridgeState>; chatSessions?: ChatSessionRecord[]; result: T }>,
): Promise<T> {
  let emittedJobs: BridgeJob[] | null = null;
  const outResult = await mutateKb(
    db,
    userId,
    async (kb) => {
      const currentBridge = normalizeBridgeState(kb.bridge);
      const out = await fn(currentBridge, kb);
      const hasBridgePatch = out.bridge !== undefined;
      if (!hasBridgePatch && out.chatSessions === undefined) {
        return { result: out.result };
      }
      const patch: Partial<KbSettings> = {};
      if (hasBridgePatch) {
        const nextJobs = pruneBridgeJobs(out.bridge!.jobs ?? currentBridge.jobs, BRIDGE_JOB_LIMIT);
        emittedJobs = nextJobs;
        patch.bridge = {
          devices: (out.bridge!.devices ?? currentBridge.devices).slice(0, BRIDGE_DEVICE_LIMIT),
          jobs: nextJobs,
          primaryEngine: out.bridge!.primaryEngine ?? currentBridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE,
        };
      }
      if (out.chatSessions !== undefined) {
        patch.chatSessions = out.chatSessions;
      }
      return { patch, result: out.result };
    },
    { errorMessage: '保存跨设备状态失败' },
  );
  if (emittedJobs) emitBridgeUpdate(userId, emittedJobs);
  return outResult;
}

export function subscribeBridgeUpdates(userId: string, listener: (jobs: BridgeJob[]) => void): () => void {
  let set = bridgeUpdateListeners.get(userId);
  if (!set) {
    set = new Set();
    bridgeUpdateListeners.set(userId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) bridgeUpdateListeners.delete(userId);
  };
}

export function emitBridgeUpdate(userId: string, jobs: BridgeJob[]): void {
  const set = bridgeUpdateListeners.get(userId);
  if (!set || set.size === 0) return;
  for (const fn of [...set]) {
    try {
      fn(jobs);
    } catch {
      // 忽略单个断开连接的监听异常
    }
  }
}

export function getLivePresence(userId: string, deviceId: string): LivePresence | undefined {
  return livePresence.get(presenceKey(userId, deviceId));
}

export function setLivePresence(userId: string, deviceId: string, presence: LivePresence): void {
  livePresence.set(presenceKey(userId, deviceId), presence);
}

export function touchLivePresence(userId: string, deviceId: string, nowIso: string): void {
  const key = presenceKey(userId, deviceId);
  const prev = livePresence.get(key);
  if (prev) livePresence.set(key, { ...prev, lastSeenAt: nowIso });
}

export function deleteLivePresence(userId: string, deviceId: string): void {
  livePresence.delete(presenceKey(userId, deviceId));
}

export function mergePresenceIntoDevices(userId: string, devices: BridgeDevice[]): BridgeDevice[] {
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

// 共用的目标设备选取与离线检查（供 L1 理解/改卡、L2 对话接管与 L3 治理复用）：
// 支持按 deviceId 精确匹配，跨端同步后自动按 hostname 或唯一 agy-app 设备回配；离线时允许入队等待，不抛出让前端回退。
export function pickTargetEngineDevice(
  userId: string,
  bridge: BridgeState,
  input: { deviceId?: string | undefined; agentId?: string | undefined; model?: string | undefined },
) {
  const primary = bridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE;
  const agentId = (input.agentId || primary.agentId || 'agy-app').trim().slice(0, 80) || 'agy-app';
  const model = assertAllowedBridgeModel(
    input.model !== undefined ? input.model : primary.model,
    DEFAULT_PRIMARY_ENGINE_MODEL,
  );
  const merged = mergePresenceIntoDevices(userId, bridge.devices);
  const activeDevices = merged.filter((d) => !d.revokedAt);

  const requestedId = (input.deviceId || primary.deviceId || '').trim();
  let device = requestedId ? activeDevices.find((d) => d.id === requestedId) : undefined;
  if (!device && primary.deviceHostname.trim()) {
    const wantHost = primary.deviceHostname.trim().toLowerCase();
    device = activeDevices.find((d) => d.hostname.trim().toLowerCase() === wantHost);
  }
  if (!device && agentId === 'agy-app') {
    const agyCandidates = activeDevices.filter((d) => d.sidecarMode || d.agents.some((a) => a.id === 'agy-app'));
    if (agyCandidates.length === 1) device = agyCandidates[0];
    else device = agyCandidates.find((d) => isDeviceOnline(d)) ?? agyCandidates[0];
  }
  if (!device) throw new Error('没找到默认接管设备，请先在「设置 → 外部 Agent 与设备」检查配对状态');

  const online = isDeviceOnline(device);
  const matchedAgent = device.agents.find((a) => a.id === agentId);
  if (online && matchedAgent && !matchedAgent.available) {
    const rtStatus = runtimeStatusOf(matchedAgent);
    // 设备在线但运行时明确 missing / unauthenticated 时提醒机主；offline 仍允许显式排队等待 Sidecar 恢复。
    if (rtStatus === 'missing' || rtStatus === 'unauthenticated') {
      const hint = matchedAgent.loginHint || matchedAgent.detail || '请检查本机 Antigravity Sidecar 运行状态';
      throw new Error(`设备「${device.name}」上的「${matchedAgent.label}」当前不可用（${hint}）`);
    }
  }
  return { device, deviceId: device.id, agentId, matchedAgent, model, online };
}

export function wakeDevice(userId: string, deviceId: string): void {
  const key = presenceKey(userId, deviceId);
  const set = waiters.get(key);
  if (!set) return;
  for (const notify of [...set]) notify();
}

export function waitForDeviceWake(userId: string, deviceId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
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

export function notifyJobFinished(job: BridgeJob): void {
  const set = jobCompletionWaiters.get(job.id);
  if (!set) return;
  jobCompletionWaiters.delete(job.id);
  for (const fn of [...set]) fn(job);
}

export function waitForBridgeJobCompletion(
  caller: Caller,
  jobId: string,
  timeoutMs = 45_000,
): Promise<BridgeJob | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (job: BridgeJob | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      const set = jobCompletionWaiters.get(jobId);
      set?.delete(onDone);
      if (set && set.size === 0) jobCompletionWaiters.delete(jobId);
      resolve(job);
    };
    const onDone = (job: BridgeJob) => finish(job);
    let set = jobCompletionWaiters.get(jobId);
    if (!set) {
      set = new Set();
      jobCompletionWaiters.set(jobId, set);
    }
    set.add(onDone);
    const timer = setTimeout(() => finish(null), Math.max(1000, timeoutMs));
    const poller = setInterval(() => {
      void readBridge(caller.db)
        .then((bridge) => {
          const hit = bridge.jobs.find((j) => j.id === jobId);
          if (hit && (hit.status === 'done' || hit.status === 'failed' || hit.status === 'cancelled')) {
            finish(hit);
          }
        })
        .catch(() => undefined);
    }, 1500);
  });
}

export function storeL3JobResult(jobId: string, raw: string): void {
  const now = Date.now();
  for (const [k, v] of completedL3Results) {
    if (v.expiresAt < now) completedL3Results.delete(k);
  }
  completedL3Results.set(jobId, { raw: raw.slice(0, 60000), expiresAt: now + 10 * 60_000 });
}

export function consumeL3JobResult(jobId: string): string | null {
  const entry = completedL3Results.get(jobId);
  if (!entry) return null;
  completedL3Results.delete(jobId);
  return entry.expiresAt >= Date.now() ? entry.raw : null;
}

export function storeL3JobContext(jobId: string, ctx: L3JobContext): void {
  const now = Date.now();
  if (l3JobContextMap.size > 100) {
    for (const [k, v] of l3JobContextMap) {
      if (now - v.createdAt > 10 * 60_000) l3JobContextMap.delete(k);
    }
  }
  l3JobContextMap.set(jobId, { ...ctx, createdAt: now });
}

export function consumeL3JobContext(jobId: string): L3JobContext | null {
  const entry = l3JobContextMap.get(jobId);
  if (!entry) return null;
  l3JobContextMap.delete(jobId);
  return { call: entry.call, system: entry.system, schema: entry.schema, user: entry.user };
}

export function storePendingJobImages(jobId: string, images: ImageRef[] | undefined): void {
  if (!images?.length) return;
  const now = Date.now();
  for (const [k, v] of pendingJobAttachments) {
    if (v.expiresAt < now) pendingJobAttachments.delete(k);
  }
  pendingJobAttachments.set(jobId, { images: images.slice(0, 3), expiresAt: now + 30 * 60_000 });
}

export function consumePendingJobImages(jobId: string): ImageRef[] {
  const entry = pendingJobAttachments.get(jobId);
  if (!entry) return [];
  pendingJobAttachments.delete(jobId);
  return entry.expiresAt >= Date.now() ? entry.images : [];
}
