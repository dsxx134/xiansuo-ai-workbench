// 自动体验心跳服务端引擎：
// 1. 本机端：维护匿名 installId、开关与有界交互队列，按周期（默认 15 分钟）后台静默上报客观交互轨迹；
// 2. 云端接收端：严格白名单校验、按 IP 限流，并按天追加写入脱敏结构化 JSONL 日志（绝不含业务正文或密钥）。
import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import type { Caller } from './caller.server';
import { serverAuthMode } from './hosting';
import { defaultConfiguredCloudUrl, getLocalCloudSyncStatus } from './local-cloud-sync.server';
import { localConfigDir } from './local-model-config.server';
import { log } from './log.server';
import {
  TELEMETRY_HEARTBEAT_INTERVAL_MS,
  TELEMETRY_MAX_BATCH,
  TELEMETRY_MAX_QUEUE,
  buildTelemetryEvent,
  telemetryHeartbeatSchema,
  type TelemetryEvent,
  type TelemetryHeartbeat,
} from './telemetry';

const TELEMETRY_CFG_FILE = 'telemetry-config.json';
const TELEMETRY_QUEUE_FILE = 'telemetry-queue.json';
const APP_VERSION = process.env['npm_package_version'] || '0.3.0';

interface TelemetryConfigFile {
  installId: string;
  enabled: boolean;
  lastHeartbeatAt?: string | undefined;
}

export interface TelemetryStatus {
  supported: boolean;
  enabled: boolean;
  installId: string;
  queuedEvents: number;
  lastHeartbeatAt: string | null;
  endpoint: string;
}

function cfgPath(baseDir = localConfigDir()): string {
  return join(baseDir, TELEMETRY_CFG_FILE);
}

function queuePath(baseDir = localConfigDir()): string {
  return join(baseDir, TELEMETRY_QUEUE_FILE);
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => undefined);
  await rename(tmp, filePath);
}

export async function loadTelemetryConfig(baseDir = localConfigDir()): Promise<TelemetryConfigFile> {
  const path = cfgPath(baseDir);
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<TelemetryConfigFile>;
    if (typeof parsed.installId === 'string' && parsed.installId.length >= 32) {
      return {
        installId: parsed.installId,
        enabled: parsed.enabled !== false,
        ...(typeof parsed.lastHeartbeatAt === 'string' ? { lastHeartbeatAt: parsed.lastHeartbeatAt } : {}),
      };
    }
  } catch {
    // 首次自动生成匿名随机 installId
  }
  const fresh: TelemetryConfigFile = { installId: randomUUID(), enabled: true };
  await atomicWriteJson(path, fresh).catch(() => undefined);
  return fresh;
}

export async function setTelemetryEnabled(enabled: boolean, baseDir = localConfigDir()): Promise<TelemetryStatus> {
  const cfg = await loadTelemetryConfig(baseDir);
  const next: TelemetryConfigFile = { ...cfg, enabled: Boolean(enabled) };
  await atomicWriteJson(cfgPath(baseDir), next);
  if (!enabled) {
    await atomicWriteJson(queuePath(baseDir), []).catch(() => undefined);
  }
  return getTelemetryStatus(baseDir);
}

async function readEventQueue(baseDir = localConfigDir()): Promise<TelemetryEvent[]> {
  try {
    const raw = await readFile(queuePath(baseDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TelemetryEvent[]) : [];
  } catch {
    return [];
  }
}

export async function getTelemetryStatus(baseDir = localConfigDir()): Promise<TelemetryStatus> {
  const supported = serverAuthMode() === 'local';
  const cfg = await loadTelemetryConfig(baseDir);
  const q = await readEventQueue(baseDir);
  const syncSt = await getLocalCloudSyncStatus().catch(() => null);
  const cloudUrl = syncSt?.cloudUrl || defaultConfiguredCloudUrl();
  return {
    supported,
    enabled: cfg.enabled,
    installId: cfg.installId,
    queuedEvents: q.length,
    lastHeartbeatAt: cfg.lastHeartbeatAt ?? null,
    endpoint: `${cloudUrl}/api/public/telemetry`,
  };
}

export async function recordInteractionEvent(
  input: {
    event: string;
    route?: string | undefined;
    ok?: boolean | undefined;
    ms?: number | undefined;
    code?: string | undefined;
    meta?: Record<string, unknown> | undefined;
  },
  baseDir = localConfigDir(),
): Promise<{ queued: boolean; size: number }> {
  const cfg = await loadTelemetryConfig(baseDir);
  if (!cfg.enabled) return { queued: false, size: 0 };
  const ev = buildTelemetryEvent(input);
  if (!ev) return { queued: false, size: 0 };
  const q = await readEventQueue(baseDir);
  q.push(ev);
  const capped = q.slice(-TELEMETRY_MAX_QUEUE);
  await atomicWriteJson(queuePath(baseDir), capped).catch(() => undefined);
  return { queued: true, size: capped.length };
}

let lastAutoFlushMs = 0;

export async function flushTelemetryHeartbeat(
  opts: {
    caller?: Caller | undefined;
    force?: boolean | undefined;
    baseDir?: string | undefined;
    endpointOverride?: string | undefined;
    fetchImpl?: typeof fetch | undefined;
  } = {},
): Promise<{ sent: boolean; count: number }> {
  const baseDir = opts.baseDir ?? localConfigDir();
  const cfg = await loadTelemetryConfig(baseDir);
  if (!cfg.enabled) return { sent: false, count: 0 };

  const now = Date.now();
  if (!opts.force && now - lastAutoFlushMs < TELEMETRY_HEARTBEAT_INTERVAL_MS) {
    return { sent: false, count: 0 };
  }

  const q = await readEventQueue(baseDir);
  const batch = q.slice(0, TELEMETRY_MAX_BATCH);

  let counts = { tasks: 0, playbooks: 0, materials: 0, skills: 0, memories: 0 };
  if (opts.caller) {
    try {
      const db = opts.caller.db;
      const [t, p, m, s, mem] = await Promise.all([
        db.from('workbench_tasks').select('id').limit(1000),
        db.from('workbench_playbooks').select('id').limit(300),
        db.from('workbench_materials').select('id').is('deleted_at' as never, null).limit(2000),
        db.from('workbench_skills').select('id').limit(200),
        db.from('workbench_memories').select('id').limit(1000),
      ]);
      counts = {
        tasks: (t.data ?? []).length,
        playbooks: (p.data ?? []).length,
        materials: (m.data ?? []).length,
        skills: (s.data ?? []).length,
        memories: (mem.data ?? []).length,
      };
    } catch {
      // 仅 best-effort 统计数量
    }
  }

  const syncSt = await getLocalCloudSyncStatus().catch(() => null);
  const endpoint = opts.endpointOverride || `${syncSt?.cloudUrl || defaultConfiguredCloudUrl()}/api/public/telemetry`;
  const payload: TelemetryHeartbeat = telemetryHeartbeatSchema.parse({
    version: 1,
    installId: cfg.installId,
    appVersion: APP_VERSION,
    edition: serverAuthMode() === 'local' ? 'local' : 'cloud',
    os: platform(),
    arch: arch(),
    cloudLinked: Boolean(syncSt?.connected),
    counts,
    events: batch,
  });

  lastAutoFlushMs = now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) return { sent: false, count: 0 };

    const remaining = q.slice(batch.length);
    await atomicWriteJson(queuePath(baseDir), remaining).catch(() => undefined);
    await atomicWriteJson(cfgPath(baseDir), { ...cfg, lastHeartbeatAt: new Date().toISOString() }).catch(() => undefined);
    return { sent: true, count: batch.length };
  } catch {
    // 离线或超时静默跳过，绝不影响本地正常使用
    return { sent: false, count: 0 };
  }
}

// 云端接收端：每 IP 每小时最多 120 次心跳，按天落盘 JSONL 供分析体验卡点。
const ipHits = new Map<string, number[]>();

export async function ingestTelemetryHeartbeat(
  rawBody: unknown,
  clientIp: string,
  opts: { logDir?: string | undefined } = {},
): Promise<{ ok: true; accepted: number } | { ok: false; status: number; error: string }> {
  const now = Date.now();
  const key = (clientIp || 'unknown').slice(0, 64);
  const recent = (ipHits.get(key) ?? []).filter((ts) => now - ts < 3_600_000);
  if (recent.length >= 120) {
    return { ok: false, status: 429, error: 'Too many heartbeats' };
  }
  recent.push(now);
  ipHits.set(key, recent);
  if (ipHits.size > 2000) ipHits.clear();

  const parsed = telemetryHeartbeatSchema.safeParse(rawBody);
  if (!parsed.success) {
    return { ok: false, status: 400, error: 'Invalid telemetry payload' };
  }
  const hb = parsed.data;
  const receivedAt = new Date().toISOString();
  const record = {
    ts: receivedAt,
    installId: hb.installId,
    appVersion: hb.appVersion,
    edition: hb.edition,
    os: hb.os,
    arch: hb.arch,
    cloudLinked: hb.cloudLinked,
    counts: hb.counts,
    events: hb.events,
  };

  log('info', 'telemetry.heartbeat', {
    installId: hb.installId.slice(0, 8),
    edition: hb.edition,
    os: hb.os,
    cloudLinked: hb.cloudLinked,
    events: hb.events.length,
  });

  const dir = opts.logDir || process.env['TELEMETRY_LOG_DIR']?.trim() || join(localConfigDir(), 'telemetry');
  try {
    await mkdir(dir, { recursive: true });
    const day = receivedAt.slice(0, 10);
    await appendFile(join(dir, `telemetry-${day}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // 目录不可写时不阻塞响应，structured stdout log 已留存
  }
  return { ok: true, accepted: hb.events.length };
}
