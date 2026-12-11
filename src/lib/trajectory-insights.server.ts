// 历史轨迹与运行日志服务端采集器：
// 在严格字节与行数上限内读取近期 Telemetry JSONL、待发送队列、结构化 work-*.log 与可选 workbench_events（绝不读取正文/detail），
// 交由纯模块 trajectory-insights.ts 聚合为 UX/AI 质量洞察报告。
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TelemetryEvent } from './telemetry';
import {
  analyzeTrajectoryInsights,
  clampWindowDays,
  parseTelemetryJsonl,
  parseWorkLogJsonl,
  type HistoricalTaskEvent,
  type ParsedWorkLog,
  type TrajectoryInsightReport,
} from './trajectory-insights';

function resolveLocalConfigDir(): string {
  const explicit = process.env['XIANSHUO_DATA_DIR']?.trim();
  if (explicit) return explicit;
  const base = process.env['XDG_CONFIG_HOME']?.trim() || join(homedir(), '.config');
  return join(base, 'xiansuo-workbench');
}

export const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 24 * 1024 * 1024;
export const DEFAULT_MAX_LINES_PER_FILE = 50_000;
export const MAX_HISTORICAL_TASK_EVENTS = 5_000;

const DATED_TELEMETRY_RE = /(\d{4}-\d{2}-\d{2})\.jsonl$/i;
const DATED_WORK_LOG_RE = /^work-(\d{4}-\d{2}-\d{2})\.log$/i;

/** 仅需最小只读子集，同时兼容 Supabase 客户端与 selfhost-db.server.ts */
export interface TaskEventQueryBuilder {
  select: (cols: string) => {
    order: (col: string, opts?: { ascending?: boolean }) => {
      limit: (n: number) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
    };
  };
}

export interface InsightsDbHandle {
  from: (table: 'workbench_events') => TaskEventQueryBuilder;
}

export interface InsightsPoolHandle {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
}

export interface CollectTrajectoryInsightsOptions {
  windowDays?: number | undefined;
  nowMs?: number | undefined;
  /** 显式覆盖遥测目录（提供时仅扫描指定目录，便于 CLI 与单元测试隔离） */
  telemetryDir?: string | undefined;
  telemetryDirs?: readonly string[] | undefined;
  /** 显式覆盖待发送队列文件 telemetry-queue.json */
  queueFile?: string | undefined;
  /** 显式覆盖本机配置目录（用于定位默认 telemetry/ 与 telemetry-queue.json） */
  configDir?: string | undefined;
  /** 是否读取 telemetry-queue.json（默认：未传显式 telemetryDir 时为 true，传了显式目录时仅当传入 queueFile 才读） */
  includeQueue?: boolean | undefined;
  /** 显式覆盖结构化运行日志目录（默认读取 process.env.LOG_DIR） */
  logDir?: string | undefined;
  /** 可选数据库句柄（Supabase / SelfDb），仅查询 task_id, action, created_at，绝不查 detail */
  db?: InsightsDbHandle | undefined;
  /** 可选 PostgreSQL 连接池句柄，仅查询 task_id, action, created_at，绝不查 detail */
  pool?: InsightsPoolHandle | undefined;
  /** 可选已由调用方加载的历史任务事件 */
  taskEvents?: readonly HistoricalTaskEvent[] | undefined;
  maxFileBytes?: number | undefined;
  maxTotalBytes?: number | undefined;
  maxLinesPerFile?: number | undefined;
}

export interface CollectedTrajectoryInsights {
  ok: true;
  sources: {
    telemetryFiles: number;
    logFiles: number;
    taskEvents: number;
  };
  report: TrajectoryInsightReport;
}

function dayCutoffString(nowMs: number, windowDays: number): string {
  // 多预留 1 天自然日缓冲，避免 UTC 与本地时区跨日误差漏掉边界文件
  const slackMs = (windowDays + 1) * 86_400_000;
  return new Date(nowMs - slackMs).toISOString().slice(0, 10);
}

function capTailLines(text: string, maxLines: number): string {
  if (maxLines <= 0) return '';
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) return text;
  return lines.slice(-maxLines).join('\n');
}

async function readBoundedTail(
  filePath: string,
  maxBytes: number,
  remainingBudget: number,
  maxLines: number,
): Promise<{ text: string; bytesRead: number } | null> {
  if (remainingBudget <= 0) return null;
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size === 0) return null;

  const limit = Math.min(maxBytes, remainingBudget);
  const toRead = Math.min(info.size, limit);
  const offset = info.size - toRead;
  const fh = await open(filePath, 'r').catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    // 若从文件中间截断，丢弃第一行不完整片段以免 JSON.parse 异常
    if (offset > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return { text: capTailLines(text, maxLines), bytesRead };
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function listCandidateFiles(
  dir: string,
  matcher: (name: string, cutoffDay: string) => boolean,
  cutoffDay: string,
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  // 按文件名倒序优先扫描最新日期文件，保证字节配额优先覆盖近期数据
  return entries
    .filter((name) => matcher(name, cutoffDay))
    .sort((a, b) => b.localeCompare(a))
    .map((name) => join(dir, name));
}

function dedupeDirs(dirs: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const abs = resolve(trimmed);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

function normalizeDbEventRow(raw: unknown): HistoricalTaskEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const taskId = typeof rec['task_id'] === 'string' ? rec['task_id'].trim() : '';
  const kindRaw = rec['action'] ?? rec['kind'];
  const kind = typeof kindRaw === 'string' ? kindRaw.trim() : '';
  const createdAt = typeof rec['created_at'] === 'string' ? rec['created_at'].trim() : '';
  if (!taskId || !kind || !createdAt) return null;
  // 严格只透传 task_id / kind / created_at，绝不透传 detail 或 payload 文本
  return { task_id: taskId, kind, created_at: createdAt };
}

async function loadTaskEventsFromDb(
  opts: CollectTrajectoryInsightsOptions,
  cutoffIso: string,
): Promise<HistoricalTaskEvent[]> {
  const out: HistoricalTaskEvent[] = [];
  if (opts.taskEvents?.length) {
    for (const ev of opts.taskEvents) {
      const normalized = normalizeDbEventRow(ev);
      if (normalized) {
        out.push({
          ...normalized,
          ...(ev.payload !== undefined ? { payload: ev.payload } : {}),
        });
      }
    }
  }

  if (opts.db) {
    try {
      const res = await opts.db
        .from('workbench_events')
        .select('task_id,action,created_at')
        .order('created_at', { ascending: false })
        .limit(MAX_HISTORICAL_TASK_EVENTS);
      if (!res.error && Array.isArray(res.data)) {
        for (const row of res.data) {
          const normalized = normalizeDbEventRow(row);
          if (normalized) out.push(normalized);
        }
      }
    } catch {
      // 历史库查询失败时降级继续，不阻塞文件级洞察输出
    }
  } else if (opts.pool) {
    try {
      const res = await opts.pool.query(
        'SELECT task_id, action, created_at FROM public.workbench_events WHERE created_at >= $1 ORDER BY created_at DESC LIMIT $2',
        [cutoffIso, MAX_HISTORICAL_TASK_EVENTS],
      );
      if (Array.isArray(res.rows)) {
        for (const row of res.rows) {
          const normalized = normalizeDbEventRow(row);
          if (normalized) out.push(normalized);
        }
      }
    } catch {
      // 降级跳过，绝不影响返回
    }
  }

  return out;
}

/**
 * 从本机/服务端遥测目录、待发送队列、`LOG_DIR` 结构化日志及可选数据库 `workbench_events` 中采集近期历史数据，
 * 在有界内存与耗时内产出 UX/AI 洞察报告。
 */
export async function collectTrajectoryInsights(
  opts: CollectTrajectoryInsightsOptions = {},
): Promise<CollectedTrajectoryInsights> {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const windowDays = clampWindowDays(opts.windowDays);
  const cutoffDay = dayCutoffString(nowMs, windowDays);
  const cutoffIso = new Date(nowMs - windowDays * 86_400_000).toISOString();

  const maxFileBytes = Math.max(1024, opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const maxTotalBytes = Math.max(maxFileBytes, opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
  const maxLinesPerFile = Math.max(100, opts.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE);
  let remainingBytes = maxTotalBytes;

  const hasExplicitTelemetry = Boolean(opts.telemetryDir || opts.telemetryDirs?.length);
  const cfgDir = opts.configDir?.trim() || resolveLocalConfigDir();
  const telemetryDirs = hasExplicitTelemetry
    ? dedupeDirs([opts.telemetryDir, ...(opts.telemetryDirs ?? [])])
    : dedupeDirs([process.env['TELEMETRY_LOG_DIR'], join(cfgDir, 'telemetry')]);

  const includeQueue = opts.includeQueue ?? (!hasExplicitTelemetry || Boolean(opts.queueFile));
  const queueFile = opts.queueFile?.trim() || (includeQueue ? join(cfgDir, 'telemetry-queue.json') : '');

  const logDir = opts.logDir !== undefined ? opts.logDir.trim() : process.env['LOG_DIR']?.trim() || '';

  const telemetryEvents: TelemetryEvent[] = [];
  const archivedFingerprints = new Set<string>();
  const telemetryFingerprint = (ev: TelemetryEvent): string =>
    `${ev.ts}|${ev.event}|${ev.route ?? ''}|${ev.code ?? ''}|${ev.ms ?? ''}|${ev.ok ?? ''}`;
  let telemetryFiles = 0;

  // 1a. 读取遥测 JSONL 文件（含云端 telemetry-YYYY-MM-DD.jsonl 与本机归档 telemetry-local-YYYY-MM-DD.jsonl）
  for (const dir of telemetryDirs) {
    const files = await listCandidateFiles(
      dir,
      (name, cutoff) => {
        if (!name.toLowerCase().endsWith('.jsonl')) return false;
        const m = DATED_TELEMETRY_RE.exec(name);
        if (m && m[1] && m[1] < cutoff) return false;
        return true;
      },
      cutoffDay,
    );
    for (const file of files) {
      const read = await readBoundedTail(file, maxFileBytes, remainingBytes, maxLinesPerFile);
      if (!read) continue;
      remainingBytes -= read.bytesRead;
      telemetryFiles += 1;
      const parsed = parseTelemetryJsonl(read.text);
      for (const ev of parsed) {
        archivedFingerprints.add(telemetryFingerprint(ev));
        telemetryEvents.push(ev);
      }
      if (remainingBytes <= 0) break;
    }
    if (remainingBytes <= 0) break;
  }

  // 1b. 读取待发送队列 telemetry-queue.json（自动去重已在本地归档 JSONL 中落盘的同毫秒事件）
  if (queueFile && remainingBytes > 0) {
    const read = await readBoundedTail(queueFile, maxFileBytes, remainingBytes, maxLinesPerFile);
    if (read) {
      remainingBytes -= read.bytesRead;
      telemetryFiles += 1;
      const parsed = parseTelemetryJsonl(read.text);
      for (const ev of parsed) {
        if (archivedFingerprints.has(telemetryFingerprint(ev))) continue;
        telemetryEvents.push(ev);
      }
    }
  }

  // 2. 读取 LOG_DIR 下的 work-YYYY-MM-DD.log 结构化日志
  const workLogs: ParsedWorkLog[] = [];
  let logFiles = 0;
  if (logDir && remainingBytes > 0) {
    const files = await listCandidateFiles(
      logDir,
      (name, cutoff) => {
        const m = DATED_WORK_LOG_RE.exec(name);
        if (m && m[1]) return m[1] >= cutoff;
        return false;
      },
      cutoffDay,
    );
    for (const file of files) {
      const read = await readBoundedTail(file, maxFileBytes, remainingBytes, maxLinesPerFile);
      if (!read) continue;
      remainingBytes -= read.bytesRead;
      logFiles += 1;
      const parsed = parseWorkLogJsonl(read.text);
      for (const entry of parsed) workLogs.push(entry);
      if (remainingBytes <= 0) break;
    }
  }

  // 3. 可选加载历史 workbench_events（零 PII）
  const taskEvents = await loadTaskEventsFromDb(opts, cutoffIso);

  const report = analyzeTrajectoryInsights({
    taskEvents,
    telemetryEvents,
    workLogs,
    windowDays,
    nowMs,
  });

  return {
    ok: true,
    sources: {
      telemetryFiles,
      logFiles,
      taskEvents: report.sampleCounts.taskEvents,
    },
    report,
  };
}
