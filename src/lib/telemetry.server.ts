// 自动体验心跳服务端引擎：
// 1. 本机端：维护匿名 installId、开关与有界交互队列，按周期（默认 15 分钟）后台静默上报客观交互轨迹；
// 2. 云端接收端：严格白名单校验、按 IP 限流，并按天追加写入脱敏结构化 JSONL 日志（绝不含业务正文或密钥）。
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, rm } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import type { Caller } from './caller.server';
import { serverCapabilities } from './edition';
import { defaultConfiguredCloudUrl, getLocalCloudSyncStatus } from './local-cloud-sync.server';
import { readJsonSafe, updateJsonAtomic, writeJsonAtomic } from './local-json-store.server';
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
export const LOCAL_TELEMETRY_RETENTION_DAYS = 30;
const LOCAL_ARCHIVE_FILE_RE = /^telemetry-local-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const lastLocalSweepByDir = new Map<string, string>();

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

export async function loadTelemetryConfig(baseDir = localConfigDir()): Promise<TelemetryConfigFile> {
  const path = cfgPath(baseDir);
  const parsed = await readJsonSafe<Partial<TelemetryConfigFile> | null>(path, null);
  if (parsed && typeof parsed.installId === 'string' && parsed.installId.length >= 32) {
    return {
      installId: parsed.installId,
      enabled: parsed.enabled !== false,
      ...(typeof parsed.lastHeartbeatAt === 'string' ? { lastHeartbeatAt: parsed.lastHeartbeatAt } : {}),
    };
  }
  const isLocal = serverCapabilities().telemetryEnabled;
  const fresh: TelemetryConfigFile = { installId: randomUUID(), enabled: isLocal };
  if (isLocal) {
    await writeJsonAtomic(path, fresh).catch(() => undefined);
  }
  return fresh;
}

export async function setTelemetryEnabled(enabled: boolean, baseDir = localConfigDir()): Promise<TelemetryStatus> {
  if (!serverCapabilities().telemetryEnabled) {
    return getTelemetryStatus(baseDir);
  }
  const cfg = await loadTelemetryConfig(baseDir);
  const next: TelemetryConfigFile = { ...cfg, enabled: Boolean(enabled) };
  await writeJsonAtomic(cfgPath(baseDir), next);
  if (!enabled) {
    await writeJsonAtomic(queuePath(baseDir), []).catch(() => undefined);
  }
  return getTelemetryStatus(baseDir);
}

async function readEventQueue(baseDir = localConfigDir()): Promise<TelemetryEvent[]> {
  const parsed = await readJsonSafe<unknown>(queuePath(baseDir), []);
  return Array.isArray(parsed) ? (parsed as TelemetryEvent[]) : [];
}

export async function getTelemetryStatus(baseDir = localConfigDir()): Promise<TelemetryStatus> {
  const supported = serverCapabilities().telemetryEnabled;
  if (!supported) {
    return {
      supported: false,
      enabled: false,
      installId: '',
      queuedEvents: 0,
      lastHeartbeatAt: null,
      endpoint: `${defaultConfiguredCloudUrl()}/api/public/telemetry`,
    };
  }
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

export async function sweepLocalTelemetryArchive(
  baseDir = localConfigDir(),
  nowMs = Date.now(),
): Promise<number> {
  const dir = join(baseDir, 'telemetry');
  try {
    const cutoff = new Date(nowMs - LOCAL_TELEMETRY_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
    const files = await readdir(dir);
    let removed = 0;
    for (const file of files) {
      const m = LOCAL_ARCHIVE_FILE_RE.exec(file);
      if (m && m[1]! < cutoff) {
        await rm(join(dir, file), { force: true }).catch(() => undefined);
        removed += 1;
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

async function appendLocalTrajectoryArchive(
  ev: TelemetryEvent,
  baseDir = localConfigDir(),
): Promise<boolean> {
  const dir = join(baseDir, 'telemetry');
  try {
    await mkdir(dir, { recursive: true });
    const rawDay = ev.ts.slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const day = ISO_DAY_RE.test(rawDay) ? rawDay : today;
    await appendFile(join(dir, `telemetry-local-${day}.jsonl`), `${JSON.stringify(ev)}\n`, 'utf8');
    if (lastLocalSweepByDir.get(dir) !== today) {
      if (lastLocalSweepByDir.size >= 64) {
        const oldest = lastLocalSweepByDir.keys().next().value;
        if (oldest !== undefined) lastLocalSweepByDir.delete(oldest);
      }
      lastLocalSweepByDir.set(dir, today);
      await sweepLocalTelemetryArchive(baseDir);
    }
    return true;
  } catch {
    return false;
  }
}

export async function recordInteractionEvent(
  input: {
    event: string;
    route?: string | undefined;
    ok?: boolean | undefined;
    ms?: number | undefined;
    code?: string | undefined;
    meta?: Record<string, unknown> | undefined;
    ts?: string | undefined;
  },
  baseDir = localConfigDir(),
): Promise<{ queued: boolean; size: number }> {
  if (!serverCapabilities().telemetryEnabled) return { queued: false, size: 0 };
  const cfg = await loadTelemetryConfig(baseDir);
  if (!cfg.enabled) return { queued: false, size: 0 };
  const ev = buildTelemetryEvent(input);
  if (!ev) return { queued: false, size: 0 };
  try {
    const capped = await updateJsonAtomic<TelemetryEvent[]>(queuePath(baseDir), [], (cur) => {
      const list = Array.isArray(cur) ? cur : [];
      return [...list, ev].slice(-TELEMETRY_MAX_QUEUE);
    });
    await appendLocalTrajectoryArchive(ev, baseDir);
    return { queued: true, size: capped.length };
  } catch {
    return { queued: false, size: 0 };
  }
}

// 服务端与本机通用脱敏轨迹写入：任何模式都落结构化 JSON 日志，本机开启遥测时同步追加到本地 30 天滚动归档。
export async function recordServerTrajectoryEvent(
  input: {
    event: string;
    route?: string | undefined;
    ok?: boolean | undefined;
    ms?: number | undefined;
    code?: string | undefined;
    meta?: Record<string, unknown> | undefined;
    ts?: string | undefined;
  },
  opts?: {
    baseDir?: string | undefined;
    extraLogFields?: Record<string, string | number | boolean | null | undefined> | undefined;
  },
): Promise<{ logged: boolean; archived: boolean; event: TelemetryEvent | null }> {
  const ev = buildTelemetryEvent(input);
  if (!ev) return { logged: false, archived: false, event: null };

  log('info', ev.event, {
    ...(ev.route ? { route: ev.route } : {}),
    ...(ev.ok !== undefined ? { ok: ev.ok } : {}),
    ...(ev.ms !== undefined ? { ms: ev.ms } : {}),
    ...(ev.code ? { code: ev.code } : {}),
    ...(ev.meta ?? {}),
    ...(opts?.extraLogFields ?? {}),
  });

  if (!serverCapabilities().telemetryEnabled) {
    return { logged: true, archived: false, event: ev };
  }
  const baseDir = opts?.baseDir ?? localConfigDir();
  try {
    const cfg = await loadTelemetryConfig(baseDir);
    if (!cfg.enabled) {
      return { logged: true, archived: false, event: ev };
    }
    const archived = await appendLocalTrajectoryArchive(ev, baseDir);
    return { logged: true, archived, event: ev };
  } catch {
    return { logged: true, archived: false, event: ev };
  }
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
  const caps = serverCapabilities();
  if (!caps.telemetryEnabled) return { sent: false, count: 0 };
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
        db.from('workbench_materials').select('id').is('deleted_at', null).limit(2000),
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
    edition: caps.isLocal ? 'local' : 'cloud',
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

    await updateJsonAtomic<TelemetryEvent[]>(queuePath(baseDir), [], (cur) =>
      Array.isArray(cur) ? cur.slice(batch.length) : [],
    ).catch(() => undefined);
    await updateJsonAtomic<TelemetryConfigFile>(
      cfgPath(baseDir),
      cfg,
      (cur) => ({ ...cur, lastHeartbeatAt: new Date().toISOString() }),
    ).catch(() => undefined);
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
