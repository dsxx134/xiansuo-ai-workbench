// 服务端运行可观测性模块：进程内轻量指标聚合（请求状态、滚动延迟分位、AI/DB 计数、排空状态）与去重限流运维告警。
// 严禁在指标或告警载荷中携带正文、客户信息、数据库地址、Webhook 地址或任何密钥。
import { log } from './log.server';
import { getDrainStatus } from './runtime-drain.server';

export const MAX_LATENCY_SAMPLES = 200;
export const DEFAULT_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
export const DEFAULT_ALERT_TIMEOUT_MS = 5_000;
const MAX_ALERT_KEYS = 500;

export type MetricEventKind =
  | 'http'
  | 'ai_ok'
  | 'ai_fail'
  | 'ai_timeout'
  | 'ai_quota_blocked'
  | 'db_error'
  | 'ai_quality_step'
  | 'ai_quality_revise'
  | 'ux_first_pass'
  | 'ux_redo'
  | 'ux_back'
  | 'ux_manual_edit'
  | 'ux_fallback'
  | 'ai_path_bypass'
  | 'ai_false_blocker'
  | 'ai_self_check_retry';

export interface MetricEventMeta {
  ms?: number | undefined;
  status?: number | undefined;
  route?: string | undefined;
  error?: string | undefined;
  excessivePlaceholders?: boolean | undefined;
  bannedMarkdown?: boolean | undefined;
  lazyRewrite?: boolean | undefined;
  budgetTruncated?: boolean | undefined;
}

export interface MetricsSnapshot {
  startedAt: string;
  uptimeSec: number;
  draining: boolean;
  inFlight: number;
  requests: {
    total: number;
    '2xx': number;
    '4xx': number;
    '5xx': number;
  };
  latency: {
    count: number;
    maxSamples: number;
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
  };
  ai: {
    ok: number;
    fail: number;
    timeout: number;
    quotaBlocked: number;
  };
  aiQuality: {
    stepsEvaluated: number;
    excessivePlaceholderSteps: number;
    bannedMarkdownSteps: number;
    revisesEvaluated: number;
    lazyRewrites: number;
    budgetTruncations: number;
  };
  aiAutonomy: {
    pathBypasses: number;
    falseBlockers: number;
    selfCheckRetries: number;
  };
  ux: {
    firstPassConfirms: number;
    redos: number;
    backs: number;
    manualEdits: number;
    fallbacks: number;
  };
  db: {
    errors: number;
  };
  alerts: {
    sent: number;
    suppressed: number;
    failed: number;
  };
}

export type AlertSeverity = 'info' | 'warn' | 'critical';

export interface OpsAlertOptions {
  severity?: AlertSeverity | undefined;
  cooldownMs?: number | undefined;
  webhookUrl?: string | undefined;
  timeoutMs?: number | undefined;
  nowMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export interface OpsAlertResult {
  sent: boolean;
  reason?: 'no_webhook' | 'invalid_url' | 'cooldown' | 'http_error' | 'network_error' | undefined;
  status?: number | undefined;
}

let startedAtMs = Date.now();
let reqTotal = 0;
let req2xx = 0;
let req4xx = 0;
let req5xx = 0;
let aiOk = 0;
let aiFail = 0;
let aiTimeout = 0;
let aiQuotaBlocked = 0;
let aiQualityStepsEvaluated = 0;
let aiQualityExcessivePlaceholderSteps = 0;
let aiQualityBannedMarkdownSteps = 0;
let aiQualityRevisesEvaluated = 0;
let aiQualityLazyRewrites = 0;
let aiQualityBudgetTruncations = 0;
let aiAutonomyPathBypasses = 0;
let aiAutonomyFalseBlockers = 0;
let aiAutonomySelfCheckRetries = 0;
let uxFirstPassConfirms = 0;
let uxRedos = 0;
let uxBacks = 0;
let uxManualEdits = 0;
let uxFallbacks = 0;
let dbErrors = 0;
let alertsSent = 0;
let alertsSuppressed = 0;
let alertsFailed = 0;

const latencyRing = new Float64Array(MAX_LATENCY_SAMPLES);
let latencyCount = 0;
let latencyCursor = 0;

const lastAlertAt = new Map<string, number>();

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function nearestRank(sorted: number[], pct: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return round2(sorted[idx] ?? 0);
}

export function recordMetricEvent(kind: MetricEventKind, meta: MetricEventMeta = {}): void {
  switch (kind) {
    case 'http': {
      reqTotal += 1;
      const s = meta.status;
      if (typeof s === 'number' && Number.isFinite(s)) {
        if (s >= 200 && s < 300) req2xx += 1;
        else if (s >= 400 && s < 500) req4xx += 1;
        else if (s >= 500 && s < 600) req5xx += 1;
      }
      break;
    }
    case 'ai_ok':
      aiOk += 1;
      break;
    case 'ai_fail':
      aiFail += 1;
      break;
    case 'ai_timeout':
      aiTimeout += 1;
      break;
    case 'ai_quota_blocked':
      aiQuotaBlocked += 1;
      break;
    case 'db_error':
      dbErrors += 1;
      break;
    case 'ai_quality_step':
      aiQualityStepsEvaluated += 1;
      if (meta.excessivePlaceholders) aiQualityExcessivePlaceholderSteps += 1;
      if (meta.bannedMarkdown) aiQualityBannedMarkdownSteps += 1;
      if (meta.budgetTruncated) aiQualityBudgetTruncations += 1;
      break;
    case 'ai_quality_revise':
      aiQualityRevisesEvaluated += 1;
      if (meta.lazyRewrite) aiQualityLazyRewrites += 1;
      break;
    case 'ux_first_pass':
      uxFirstPassConfirms += 1;
      break;
    case 'ux_redo':
      uxRedos += 1;
      break;
    case 'ux_back':
      uxBacks += 1;
      break;
    case 'ux_manual_edit':
      uxManualEdits += 1;
      break;
    case 'ux_fallback':
      uxFallbacks += 1;
      break;
    case 'ai_path_bypass':
      aiAutonomyPathBypasses += 1;
      break;
    case 'ai_false_blocker':
      aiAutonomyFalseBlockers += 1;
      break;
    case 'ai_self_check_retry':
      aiAutonomySelfCheckRetries += 1;
      break;
  }

  if (typeof meta.ms === 'number' && Number.isFinite(meta.ms) && meta.ms >= 0) {
    latencyRing[latencyCursor] = meta.ms;
    latencyCursor = (latencyCursor + 1) % MAX_LATENCY_SAMPLES;
    if (latencyCount < MAX_LATENCY_SAMPLES) latencyCount += 1;
  }
}

export function getUptimeSec(nowMs = Date.now()): number {
  return Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
}

export function getMetricsSnapshot(nowMs = Date.now()): MetricsSnapshot {
  const samples: number[] = [];
  for (let i = 0; i < latencyCount; i += 1) {
    samples.push(latencyRing[i] ?? 0);
  }
  samples.sort((a, b) => a - b);

  const drain = getDrainStatus();
  return {
    startedAt: new Date(startedAtMs).toISOString(),
    uptimeSec: getUptimeSec(nowMs),
    draining: drain.draining,
    inFlight: drain.activeCount,
    requests: {
      total: reqTotal,
      '2xx': req2xx,
      '4xx': req4xx,
      '5xx': req5xx,
    },
    latency: {
      count: latencyCount,
      maxSamples: MAX_LATENCY_SAMPLES,
      p50Ms: nearestRank(samples, 50),
      p95Ms: nearestRank(samples, 95),
      maxMs: samples.length > 0 ? round2(samples[samples.length - 1] ?? 0) : 0,
    },
    ai: {
      ok: aiOk,
      fail: aiFail,
      timeout: aiTimeout,
      quotaBlocked: aiQuotaBlocked,
    },
    aiQuality: {
      stepsEvaluated: aiQualityStepsEvaluated,
      excessivePlaceholderSteps: aiQualityExcessivePlaceholderSteps,
      bannedMarkdownSteps: aiQualityBannedMarkdownSteps,
      revisesEvaluated: aiQualityRevisesEvaluated,
      lazyRewrites: aiQualityLazyRewrites,
      budgetTruncations: aiQualityBudgetTruncations,
    },
    aiAutonomy: {
      pathBypasses: aiAutonomyPathBypasses,
      falseBlockers: aiAutonomyFalseBlockers,
      selfCheckRetries: aiAutonomySelfCheckRetries,
    },
    ux: {
      firstPassConfirms: uxFirstPassConfirms,
      redos: uxRedos,
      backs: uxBacks,
      manualEdits: uxManualEdits,
      fallbacks: uxFallbacks,
    },
    db: {
      errors: dbErrors,
    },
    alerts: {
      sent: alertsSent,
      suppressed: alertsSuppressed,
      failed: alertsFailed,
    },
  };
}

export function resetMetricsForTest(nowMs = Date.now()): void {
  startedAtMs = nowMs;
  reqTotal = 0;
  req2xx = 0;
  req4xx = 0;
  req5xx = 0;
  aiOk = 0;
  aiFail = 0;
  aiTimeout = 0;
  aiQuotaBlocked = 0;
  aiQualityStepsEvaluated = 0;
  aiQualityExcessivePlaceholderSteps = 0;
  aiQualityBannedMarkdownSteps = 0;
  aiQualityRevisesEvaluated = 0;
  aiQualityLazyRewrites = 0;
  aiQualityBudgetTruncations = 0;
  aiAutonomyPathBypasses = 0;
  aiAutonomyFalseBlockers = 0;
  aiAutonomySelfCheckRetries = 0;
  uxFirstPassConfirms = 0;
  uxRedos = 0;
  uxBacks = 0;
  uxManualEdits = 0;
  uxFallbacks = 0;
  dbErrors = 0;
  alertsSent = 0;
  alertsSuppressed = 0;
  alertsFailed = 0;
  latencyRing.fill(0);
  latencyCount = 0;
  latencyCursor = 0;
  lastAlertAt.clear();
}

export function isFeishuWebhookUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'feishu.cn' ||
      host.endsWith('.feishu.cn') ||
      host === 'larksuite.com' ||
      host.endsWith('.larksuite.com')
    );
  } catch {
    return false;
  }
}

export function sanitizeAlertText(raw: string, maxLen: number): string {
  return raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/\S+/gi, '[redacted-uri]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-key]')
    .replace(/\b((?:api[_-]?key|secret|token|password|passwd)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .trim()
    .slice(0, maxLen);
}

export function buildOpsAlertPayload(
  webhookUrl: string,
  title: string,
  detail: string,
  severity: AlertSeverity,
  ts: string,
): Record<string, unknown> {
  const safeTitle = sanitizeAlertText(title, 160);
  const safeDetail = sanitizeAlertText(detail, 600);
  if (isFeishuWebhookUrl(webhookUrl)) {
    return {
      msg_type: 'text',
      content: {
        text: `[${severity.toUpperCase()}] ${safeTitle}\n${safeDetail}\nTime: ${ts}`,
      },
    };
  }
  return {
    title: safeTitle,
    detail: safeDetail,
    ts,
    severity,
  };
}

export async function sendOpsAlert(
  key: string,
  title: string,
  detail: string,
  opts: OpsAlertOptions = {},
): Promise<OpsAlertResult> {
  try {
    const rawUrl = (opts.webhookUrl ?? process.env['ALERT_WEBHOOK_URL'] ?? '').trim();
    if (!rawUrl) return { sent: false, reason: 'no_webhook' };

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      alertsFailed += 1;
      return { sent: false, reason: 'invalid_url' };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      alertsFailed += 1;
      return { sent: false, reason: 'invalid_url' };
    }

    const now = opts.nowMs ?? Date.now();
    const cooldownMs = Math.max(0, opts.cooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS);
    const safeKey = key.trim().slice(0, 120) || 'default';
    const prev = lastAlertAt.get(safeKey);
    if (prev !== undefined && cooldownMs > 0 && now - prev < cooldownMs) {
      alertsSuppressed += 1;
      return { sent: false, reason: 'cooldown' };
    }

    if (lastAlertAt.size >= MAX_ALERT_KEYS && !lastAlertAt.has(safeKey)) {
      const oldestKey = lastAlertAt.keys().next().value;
      if (oldestKey !== undefined) lastAlertAt.delete(oldestKey);
    }
    // 先占位再发网络请求，避免高并发故障瞬间穿透冷却窗口。
    lastAlertAt.set(safeKey, now);

    const severity: AlertSeverity = opts.severity ?? 'critical';
    const payload = buildOpsAlertPayload(rawUrl, title, detail, severity, new Date(now).toISOString());
    const timeoutMs = Math.max(100, opts.timeoutMs ?? DEFAULT_ALERT_TIMEOUT_MS);
    const fetchFn = opts.fetchImpl ?? fetch;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const res = await fetchFn(rawUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        alertsFailed += 1;
        log('warn', 'ops.alert_http_error', { key: safeKey, severity, status: res.status });
        return { sent: false, reason: 'http_error', status: res.status };
      }
      alertsSent += 1;
      log('info', 'ops.alert_sent', { key: safeKey, severity });
      return { sent: true, status: res.status };
    } catch (err) {
      alertsFailed += 1;
      const code =
        typeof err === 'object' && err !== null && 'name' in err && typeof err.name === 'string'
          ? err.name
          : 'FETCH_ERROR';
      log('warn', 'ops.alert_failed', { key: safeKey, severity, errorCode: code });
      return { sent: false, reason: 'network_error' };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    alertsFailed += 1;
    return { sent: false, reason: 'network_error' };
  }
}
