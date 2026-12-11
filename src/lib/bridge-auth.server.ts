// 跨设备 CLI 桥接鉴权、设备登记/吊销与主 AI 引擎配置：
// - 鉴权密钥仅存 SHA-256 哈希与末 4 位，永不下发明文或哈希给浏览器；
// - 支持一次性短效安装令牌（xbi_）换取长期凭据（xsb_）；wechat 模式下退出登录立即作废全部设备凭据。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { validUuid } from './agent-errors';
import {
  bridgeSupported,
  deleteLivePresence,
  getLivePresence,
  mergePresenceIntoDevices,
  mutateBridge,
  notifyJobFinished,
  readBridge,
  setLivePresence,
  wakeDevice,
} from './bridge-store.server';
import { LOCAL_USER_ID, localRequestAllowed, type Caller, type Db } from './caller.server';
import {
  BRIDGE_CONCURRENCY_MAX,
  BRIDGE_DEVICE_LIMIT,
  DEFAULT_PRIMARY_ENGINE,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  INSTALL_TOKEN_TTL_MS,
  bridgeAgentSchema,
  formatBridgeToken,
  formatInstallToken,
  isForbiddenBridgeModel,
  parseBridgeToken,
  parseInstallToken,
  runtimeStatusOf,
  toPublicBridgeDevices,
  type BridgeAgent,
  type BridgeDevice,
  type BridgeDeviceRole,
  type BridgeJob,
  type PrimaryEngineConfig,
  type PublicBridgeDevice,
} from './device-bridge';
import { serverAuthMode } from './hosting';
import { log } from './log.server';

export class BridgeError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
  }
}

export interface BridgeAuthContext {
  caller: Caller;
  deviceId: string;
  deviceName: string;
}

const sha256Hex = (v: string): string => createHash('sha256').update(v).digest('hex');
const liveFeishuReady = new Map<string, boolean>();
const feishuKey = (userId: string, deviceId: string): string => `${userId}:${deviceId}`;

export const noStore = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export function verifySecretHash(expectedHex: string, secret: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(expectedHex) || !secret) return false;
  const actualHex = sha256Hex(secret);
  const a = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const b = Buffer.from(actualHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function issueBridgeToken(
  ownerId: string,
  deviceId: string,
): { token: string; tokenHash: string; tokenLast4: string } {
  const secret = randomBytes(24).toString('base64url');
  return {
    token: formatBridgeToken(ownerId, deviceId, secret),
    tokenHash: sha256Hex(secret),
    tokenLast4: secret.slice(-4),
  };
}

function issueInstallToken(ownerId: string, deviceId: string, nowMs = Date.now()) {
  const secret = randomBytes(24).toString('base64url');
  return {
    installToken: formatInstallToken(ownerId, deviceId, secret),
    installTokenHash: sha256Hex(secret),
    installTokenExpiresAt: new Date(nowMs + INSTALL_TOKEN_TTL_MS).toISOString(),
  };
}

async function currentSessionVersion(userId: string): Promise<number> {
  if (serverAuthMode() !== 'wechat') return 1;
  const { pool } = await import('./selfhost-db.server');
  const row = await pool().query<{ session_version: number }>('SELECT session_version FROM public.workbench_accounts WHERE id = $1', [userId]);
  const v = row.rows[0]?.session_version;
  if (typeof v !== 'number') throw new BridgeError('账号状态不可用，请重新登录', 401);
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

export async function authenticateBridgeToken(rawToken: string, request?: Request): Promise<BridgeAuthContext | null> {
  if (!bridgeSupported()) return null;
  const parsed = parseBridgeToken(rawToken);
  if (!parsed) return null;

  const owner = await resolveBridgeOwnerSession(parsed.ownerId, request);
  if (!owner) return null;

  const bridge = await readBridge(owner.db);
  const device = bridge.devices.find((d) => d.id === parsed.deviceId && !d.revokedAt);
  if (!device) return null;
  if (serverAuthMode() === 'wechat' && device.sessionVersion !== owner.sessionVersion) return null;
  if (!verifySecretHash(device.tokenHash, parsed.secret)) return null;

  return { caller: { db: owner.db, userId: parsed.ownerId }, deviceId: device.id, deviceName: device.name };
}

export async function resolveBridgeCaller(request: Request): Promise<BridgeAuthContext | Response> {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return noStore({ error: '缺少设备凭据' }, 401);
  const auth = await authenticateBridgeToken(token, request);
  if (!auth) return noStore({ error: '设备凭据无效、已断开或登录已失效' }, 401);
  return auth;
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

  const result = await mutateBridge(owner.db, parsed.ownerId, (bridge) => {
    const device = bridge.devices.find((d) => d.id === parsed.deviceId && !d.revokedAt);
    if (!device || !device.installTokenHash) return { result: null as { ok: true; deviceId: string; deviceName: string; token: string } | null };
    if (serverAuthMode() === 'wechat' && device.sessionVersion !== owner.sessionVersion) return { result: null as { ok: true; deviceId: string; deviceName: string; token: string } | null };
    const expMs = Date.parse(device.installTokenExpiresAt);
    if (!Number.isFinite(expMs) || expMs < Date.now()) return { result: null as { ok: true; deviceId: string; deviceName: string; token: string } | null };
    if (!verifySecretHash(device.installTokenHash, parsed.secret)) return { result: null as { ok: true; deviceId: string; deviceName: string; token: string } | null };

    const fresh = issueBridgeToken(parsed.ownerId, device.id);
    const devices = bridge.devices.map((d) =>
      d.id === device.id
        ? {
            ...d,
            tokenHash: fresh.tokenHash,
            tokenLast4: fresh.tokenLast4,
            installTokenHash: '',
            installTokenExpiresAt: '',
          }
        : d,
    );
    return {
      bridge: { devices },
      result: { ok: true as const, deviceId: device.id, deviceName: device.name, token: fresh.token },
    };
  });

  if (result) log('info', 'bridge.device_exchanged', {});
  return result;
}

function normalizeDeviceTags(raw?: readonly string[]): string[] {
  return [...new Set((raw ?? []).map((t) => t.trim().slice(0, 40)).filter(Boolean))].slice(0, 12);
}

export async function updatePrimaryEngine(
  caller: Caller,
  input: {
    mode: 'builtin' | 'device';
    deviceId?: string | undefined;
    agentId?: string | undefined;
    model?: string | undefined;
    strictNoFallback?: boolean | undefined;
  },
): Promise<PrimaryEngineConfig> {
  if (!bridgeSupported()) throw new BridgeError('当前运行模式暂不支持主 AI 引擎切换');
  const now = new Date().toISOString();
  if (isForbiddenBridgeModel(input.model)) {
    throw new BridgeError(
      `拒绝使用或降级到模型「${(input.model ?? '').trim()}」：根据 Gemini 4 Neon 锁定策略，禁止切换到 hydrogen / flash / flash_lite`,
      400,
    );
  }
  return mutateBridge(caller.db, caller.userId, (bridge) => {
    const prev = bridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE;
    const rawModel = (input.model !== undefined ? input.model : prev.model).trim().slice(0, 120);
    if (isForbiddenBridgeModel(rawModel)) {
      throw new BridgeError(
        `拒绝使用或降级到模型「${rawModel}」：根据 Gemini 4 Neon 锁定策略，禁止切换到 hydrogen / flash / flash_lite`,
        400,
      );
    }
    const resolvedModel = rawModel || DEFAULT_PRIMARY_ENGINE_MODEL;
    let next: PrimaryEngineConfig;
    if (input.mode === 'device') {
      const devId = validUuid(input.deviceId ?? '');
      const hit = bridge.devices.find((d) => d.id === devId && !d.revokedAt);
      if (!hit) throw new BridgeError('没找到目标设备，请先在设置中完成设备接入', 404);
      const live = getLivePresence(caller.userId, hit.id);
      next = {
        mode: 'device',
        deviceId: devId,
        deviceHostname: (live?.hostname || hit.hostname || prev.deviceHostname || '').trim().slice(0, 120),
        deviceName: (hit.name || prev.deviceName || '').trim().slice(0, 80),
        agentId: (input.agentId ?? prev.agentId ?? 'agy-app').trim().slice(0, 80) || 'agy-app',
        model: resolvedModel,
        strictNoFallback: input.strictNoFallback ?? prev.strictNoFallback ?? true,
        updatedAt: now,
      };
    } else {
      next = {
        mode: 'builtin',
        deviceId: (input.deviceId ?? prev.deviceId).trim().slice(0, 80),
        deviceHostname: prev.deviceHostname ?? '',
        deviceName: prev.deviceName ?? '',
        agentId: (input.agentId ?? prev.agentId ?? 'agy-app').trim().slice(0, 80) || 'agy-app',
        model: resolvedModel,
        strictNoFallback: input.strictNoFallback ?? prev.strictNoFallback ?? true,
        updatedAt: now,
      };
    }
    return { bridge: { primaryEngine: next }, result: next };
  });
}

export async function registerBridgeDevice(
  caller: Caller,
  input: { name: string; role?: BridgeDeviceRole; tags?: string[] },
): Promise<{ device: PublicBridgeDevice; token: string; installToken: string; installTokenExpiresAt: string }> {
  if (!bridgeSupported()) throw new BridgeError('当前运行模式暂不支持跨设备桥接');
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new BridgeError('请填写设备名称');
  const role: BridgeDeviceRole = input.role ?? 'general';
  const tags = normalizeDeviceTags(input.tags);
  const sessionVersion = await currentSessionVersion(caller.userId);
  const deviceId = randomUUID();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const issued = issueBridgeToken(caller.userId, deviceId);
  const install = issueInstallToken(caller.userId, deviceId, nowMs);

  const device: BridgeDevice = {
    id: deviceId,
    name,
    role,
    platform: '',
    hostname: '',
    tags,
    agents: [],
    tokenHash: issued.tokenHash,
    tokenLast4: issued.tokenLast4,
    installTokenHash: install.installTokenHash,
    installTokenExpiresAt: install.installTokenExpiresAt,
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

  await mutateBridge(caller.db, caller.userId, (bridge) => {
    const active = bridge.devices.filter((d) => !d.revokedAt);
    if (active.length >= BRIDGE_DEVICE_LIMIT) {
      throw new BridgeError(`最多登记 ${BRIDGE_DEVICE_LIMIT} 台设备，请先清理不用的设备`);
    }
    const devices = [device, ...bridge.devices.filter((d) => !d.revokedAt || bridge.devices.length < BRIDGE_DEVICE_LIMIT)].slice(0, BRIDGE_DEVICE_LIMIT);
    return { bridge: { devices }, result: undefined };
  });

  log('info', 'bridge.device_registered', { role });
  const { tokenHash: _h, installTokenHash: _ih, ...pub } = device;
  return {
    device: { ...pub, online: false, connectionStatus: 'pending' },
    token: issued.token,
    installToken: install.installToken,
    installTokenExpiresAt: install.installTokenExpiresAt,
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
  if (!bridgeSupported()) throw new BridgeError('当前运行模式暂不支持跨设备桥接');
  const id = validUuid(input.id);

  const updated = await mutateBridge(caller.db, caller.userId, (bridge) => {
    const hit = bridge.devices.find((d) => d.id === id && !d.revokedAt);
    if (!hit) throw new BridgeError('没找到这台设备', 404);
    const nextDevice: BridgeDevice = {
      ...hit,
      ...(input.maxConcurrency !== undefined ? { maxConcurrency: Math.min(BRIDGE_CONCURRENCY_MAX, Math.max(1, Math.round(input.maxConcurrency))) } : {}),
      ...(input.maxLoadAvg !== undefined ? { maxLoadAvg: Math.max(0, Number(input.maxLoadAvg.toFixed(1))) } : {}),
      ...(input.minFreeMemMb !== undefined ? { minFreeMemMb: Math.max(0, Math.round(input.minFreeMemMb)) } : {}),
      ...(input.tags !== undefined ? { tags: normalizeDeviceTags(input.tags) } : {}),
    };
    const devices = bridge.devices.map((d) => (d.id === id ? nextDevice : d));
    return { bridge: { devices }, result: nextDevice };
  });

  wakeDevice(caller.userId, id);
  const merged = mergePresenceIntoDevices(caller.userId, [updated]);
  return toPublicBridgeDevices(merged)[0]!;
}

export async function revokeBridgeDevice(caller: Caller, deviceId: string): Promise<void> {
  if (!bridgeSupported()) return;
  const id = validUuid(deviceId);
  const now = new Date().toISOString();
  const cancelledJobs = await mutateBridge(caller.db, caller.userId, (bridge) => {
    const devices = bridge.devices.map((d) =>
      d.id === id ? { ...d, revokedAt: d.revokedAt || now, installTokenHash: '', installTokenExpiresAt: '' } : d,
    );
    const cancelled: BridgeJob[] = [];
    const jobs = bridge.jobs.map((j) => {
      if (j.deviceId === id && (j.status === 'queued' || j.status === 'running')) {
        const nextJob: BridgeJob = { ...j, status: 'cancelled', finishedAt: now, error: '设备已断开' };
        cancelled.push(nextJob);
        return nextJob;
      }
      return j;
    });
    return { bridge: { devices, jobs }, result: cancelled };
  });
  for (const job of cancelledJobs) notifyJobFinished(job);
  deleteLivePresence(caller.userId, id);
  liveFeishuReady.delete(feishuKey(caller.userId, id));
  wakeDevice(caller.userId, id);
  log('info', 'bridge.device_revoked', {});
}

export async function removeBridgeDevice(caller: Caller, deviceId: string): Promise<void> {
  if (!bridgeSupported()) return;
  const id = validUuid(deviceId);
  await mutateBridge(caller.db, caller.userId, (bridge) => {
    const devices = bridge.devices.filter((d) => d.id !== id);
    if (devices.length === bridge.devices.length) return { result: undefined };
    return { bridge: { devices }, result: undefined };
  });
  deleteLivePresence(caller.userId, id);
  liveFeishuReady.delete(feishuKey(caller.userId, id));
  wakeDevice(caller.userId, id);
}

export const heartbeatBodySchema = z.object({
  platform: z.string().max(80).default(''),
  hostname: z.string().max(120).default(''),
  agents: z.array(bridgeAgentSchema).max(30).default([]),
  sidecarMode: z.boolean().default(false),
  defaultCwd: z.string().max(300).default(''),
  recentDirs: z.array(z.string().max(300)).max(20).default([]),
  loadAvg: z.number().nonnegative().optional(),
  freeMemMb: z.number().int().nonnegative().optional(),
  feishuReady: z.boolean().optional(),
});

export async function recordDeviceHeartbeat(
  auth: BridgeAuthContext,
  input: z.infer<typeof heartbeatBodySchema>,
): Promise<{
  ok: true;
  serverTime: string;
  cancelJobIds: string[];
  watchJobs: { id: string; kind: BridgeJob['kind']; conversationId: string }[];
  backfillTraceJobs: { id: string; conversationId: string }[];
}> {
  const now = new Date().toISOString();
  const prevLive = getLivePresence(auth.caller.userId, auth.deviceId);
  const fKey = feishuKey(auth.caller.userId, auth.deviceId);
  const prevFeishuReady = liveFeishuReady.get(fKey);
  if (input.feishuReady !== undefined) {
    liveFeishuReady.set(fKey, input.feishuReady);
  }
  setLivePresence(auth.caller.userId, auth.deviceId, {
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

  const pickHeartbeatJobs = (jobs: readonly BridgeJob[]) => {
    const validCid = (j: BridgeJob) => {
      const cid = j.conversationId.trim();
      return cid && cid !== j.taskId && cid !== j.id ? cid : '';
    };
    const cancelIds = jobs.filter((j) => j.deviceId === auth.deviceId && j.status === 'cancelled').map((j) => j.id);
    const queued = jobs.some((j) => j.deviceId === auth.deviceId && j.status === 'queued');
    const watch = jobs
      .filter((j) => j.deviceId === auth.deviceId && j.status === 'running' && j.deliveryMode === 'mcp_async' && validCid(j))
      .map((j) => ({ id: j.id, kind: j.kind, conversationId: validCid(j) }))
      .slice(0, 8);
    const backfill = jobs
      .filter(
        (j) =>
          j.deviceId === auth.deviceId &&
          (j.status === 'done' || j.status === 'failed') &&
          j.kind !== 'l3_json' &&
          j.kind !== 'probe' &&
          !(j.agentTrace && j.agentTrace.length > 0) &&
          validCid(j),
      )
      .map((j) => ({ id: j.id, conversationId: validCid(j) }))
      .slice(0, 6);
    return { cancelJobIds: cancelIds, hasQueued: queued, watchJobs: watch, backfillTraceJobs: backfill };
  };

  let cancelJobIds: string[] = [];
  let hasQueued = false;
  let watchJobs: { id: string; kind: BridgeJob['kind']; conversationId: string }[] = [];
  let backfillTraceJobs: { id: string; conversationId: string }[] = [];
  const agentsSig = (xs: BridgeAgent[]) =>
    xs
      .map(
        (a) =>
          `${a.id}:${a.available ? 1 : 0}:${runtimeStatusOf(a)}:${a.detail}:${(a.models ?? []).map((m) => m.id).join(',')}`,
      )
      .join('|');
  const feishuChanged = input.feishuReady !== undefined && prevFeishuReady !== input.feishuReady;
  const shouldPersist =
    !prevLive ||
    prevLive.platform !== input.platform ||
    prevLive.hostname !== input.hostname ||
    prevLive.sidecarMode !== input.sidecarMode ||
    prevLive.defaultCwd !== input.defaultCwd ||
    prevLive.recentDirs.join('|') !== input.recentDirs.join('|') ||
    agentsSig(prevLive.agents) !== agentsSig(input.agents) ||
    feishuChanged;

  if (shouldPersist) {
    const hb = await mutateBridge(auth.caller.db, auth.caller.userId, (bridge) => {
      const picked = pickHeartbeatJobs(bridge.jobs);
      const devices = bridge.devices.map((d) =>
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
              ...(input.feishuReady !== undefined ? { feishuReady: input.feishuReady } : {}),
            }
          : d,
      );
      return { bridge: { devices }, result: picked };
    });
    cancelJobIds = hb.cancelJobIds;
    hasQueued = hb.hasQueued;
    watchJobs = hb.watchJobs;
    backfillTraceJobs = hb.backfillTraceJobs;
  } else {
    const bridge = await readBridge(auth.caller.db);
    const picked = pickHeartbeatJobs(bridge.jobs);
    cancelJobIds = picked.cancelJobIds;
    hasQueued = picked.hasQueued;
    watchJobs = picked.watchJobs;
    backfillTraceJobs = picked.backfillTraceJobs;
  }

  if (hasQueued) wakeDevice(auth.caller.userId, auth.deviceId);
  return { ok: true, serverTime: now, cancelJobIds, watchJobs, backfillTraceJobs };
}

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
  const auth = await resolveBridgeCaller(request);
  if (auth instanceof Response) return auth;
  const parsed = heartbeatBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return noStore({ error: '心跳参数不合法' }, 400);
  try {
    return noStore(await recordDeviceHeartbeat(auth, parsed.data));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '心跳处理失败' }, 500);
  }
}
