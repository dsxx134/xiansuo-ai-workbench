// 历史轨迹、交互遥测与运行日志 UX/AI 洞察纯分析引擎（零 I/O、零 PII）：
// 统一解析云端心跳/本地单事件 Telemetry JSONL、服务端结构化 work-*.log 以及历史 workbench_events，
// 输出任务体验漏斗、高频摩擦步骤、路由停留与报错热点、运行时 AI 质量计分板，以及按严重级别排序的可执行建议。
import { sanitizeTelemetryRoute, type TelemetryEvent } from './telemetry';

export const DEFAULT_WINDOW_DAYS = 14;
export const MAX_WINDOW_DAYS = 90;
export const SHORT_BOUNCE_THRESHOLD_MS = 3_000;
export const EXCESSIVE_PLACEHOLDER_LIMIT = 3;
export const LAZY_REWRITE_DIFF_PCT_THRESHOLD = 15;

const EVENT_NAME_RE = /^[a-z][a-z0-9_.-]{1,63}$/;
const SAFE_CODE_RE = /^[a-zA-Z0-9_.:-]{1,48}$/;
const SAFE_TOKEN_RE = /^[a-zA-Z0-9_.:/-]{1,64}$/;
const SAFE_STEP_ID_RE = /^[a-zA-Z0-9_.:-]{1,32}$/;

const SAFE_TELEMETRY_META_KEYS = new Set([
  'kind',
  'format',
  'provider',
  'mode',
  'count',
  'status',
  'source',
  'step',
  'stepId',
  'stepIndex',
  'view',
  'action',
  'strategy',
  'route',
  'engine',
  'model',
  'dwellMs',
  'firstPass',
  'edited',
  'redo',
  'redos',
  'backs',
  'fallback',
  'reason',
  'placeholders',
  'placeholderCount',
  'maxPlaceholders',
  'maxPlaceholdersPerCard',
  'excessive',
  'excessiveCount',
  'excessivePlaceholders',
  'bannedMd',
  'bannedMarkdown',
  'bannedMarkdownCount',
  'mismatch',
  'unmatched',
  'truncated',
  'prefs',
  'skills',
  'diffPct',
  'rewriteDiffPct',
  'changePct',
  'changedPct',
  'diffRatio',
  'changeRatio',
  'lazy',
  'lazyRewrite',
  'superseded',
  'items',
  'questions',
]);

export interface ParsedWorkLog {
  ts: string;
  level: string;
  event: string;
  ms?: number | undefined;
  timeoutMs?: number | undefined;
  status?: number | undefined;
  path?: string | undefined;
  route?: string | undefined;
  method?: string | undefined;
  code?: string | undefined;
  errorCode?: string | undefined;
  ok?: boolean | undefined;
  call?: string | undefined;
  model?: string | undefined;
  taskId?: string | undefined;
  stepId?: string | undefined;
  step?: string | number | undefined;
  stepIndex?: number | undefined;
  dwellMs?: number | undefined;
  firstPass?: boolean | undefined;
  placeholderCount?: number | undefined;
  maxPlaceholdersPerCard?: number | undefined;
  excessiveCount?: number | undefined;
  excessivePlaceholders?: boolean | undefined;
  bannedMarkdownCount?: number | undefined;
  bannedMarkdown?: boolean | undefined;
  mismatch?: boolean | undefined;
  diffPct?: number | undefined;
  lazyRewrite?: boolean | undefined;
  superseded?: number | undefined;
  count?: number | undefined;
  items?: number | undefined;
  questions?: number | undefined;
  reason?: string | undefined;
  mode?: string | undefined;
  source?: string | undefined;
  kind?: string | undefined;
}

export interface HistoricalTaskEvent {
  task_id: string;
  kind: string;
  /** 兼容数据库 workbench_events 原始列名 action */
  action?: string | undefined;
  payload?: unknown;
  created_at: string;
}

export interface TrajectoryInsightsInput {
  taskEvents?: readonly HistoricalTaskEvent[] | undefined;
  telemetryEvents?: readonly TelemetryEvent[] | undefined;
  workLogs?: readonly ParsedWorkLog[] | undefined;
  windowDays?: number | undefined;
  nowMs?: number | undefined;
}

export interface StepHotspot {
  key: string;
  label: string;
  redoCount: number;
  manualEditCount: number;
  failCount: number;
  backCount: number;
  frictionTotal: number;
}

export interface UxFunnelMetrics {
  totalTasksObserved: number;
  completedTasks: number;
  firstPassConfirmCount: number;
  redoCount: number;
  backCount: number;
  manualEditCount: number;
  pauseCount: number;
  failCount: number;
  fallbackCount: number;
  /** 0..1 */
  firstPassRate: number;
  /** 0..1 */
  redoRate: number;
  /** 0..1 */
  manualEditRate: number;
  stepHotspots: StepHotspot[];
}

export interface RouteMetric {
  route: string;
  views: number;
  avgDwellMs: number;
  p95DwellMs: number;
  dwellSamples: number;
  uiErrors: number;
  http4xx: number;
  http5xx: number;
  errorCount: number;
  errorCodes: string[];
  apiRequests: number;
  p95Ms: number;
}

export interface RouteNavigationMetrics {
  totalViews: number;
  totalUiErrors: number;
  totalHttp4xx: number;
  totalHttp5xx: number;
  avgDwellMs: number;
  p95DwellMs: number;
  /** 0..1 */
  shortBounceRate: number;
  topRoutes: RouteMetric[];
  errorHotspots: RouteMetric[];
  slowApiRoutes: RouteMetric[];
}

export interface AiQualityScorecard {
  stepsEvaluated: number;
  avgPlaceholders: number;
  excessivePlaceholderCount: number;
  /** 0..1 */
  excessivePlaceholderRate: number;
  bannedMarkdownCount: number;
  /** 0..1 */
  bannedMarkdownRate: number;
  revisesEvaluated: number;
  /** 0..100 */
  avgRewriteDiffPct: number;
  lazyRewriteCount: number;
  /** 0..1 */
  lazyRewriteRate: number;
  modelCallsTotal: number;
  modelOkCount: number;
  modelFailedCount: number;
  /** 0..1 */
  modelErrorRate: number;
  modelTimeoutCount: number;
  modelP95Ms: number;
  preferenceSupersededCount: number;
}

export type RecommendationSeverity = 'high' | 'medium' | 'low';
export type RecommendationCategory = 'ux' | 'ai_quality' | 'reliability' | 'navigation';

export interface TrajectoryRecommendation {
  id: string;
  severity: RecommendationSeverity;
  category: RecommendationCategory;
  title: string;
  detail: string;
  metric: string;
}

export interface TrajectoryInsightReport {
  generatedAt: string;
  windowDays: number;
  windowStart: string;
  windowEnd: string;
  sampleCounts: {
    taskEvents: number;
    telemetryEvents: number;
    workLogs: number;
  };
  uxFunnel: UxFunnelMetrics;
  navigation: RouteNavigationMetrics;
  aiQuality: AiQualityScorecard;
  recommendations: TrajectoryRecommendation[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function finiteNonNeg(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function finiteInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined;
}

function safeCode(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return SAFE_CODE_RE.test(trimmed) ? trimmed : undefined;
}

function safeToken(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return SAFE_TOKEN_RE.test(trimmed) ? trimmed : undefined;
}

function safeStepId(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 99) {
    return String(v);
  }
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return SAFE_STEP_ID_RE.test(trimmed) ? trimmed : undefined;
}

function nearestRank(samples: readonly number[], pct: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return round2(sorted[idx] ?? 0);
}

function average(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const x of samples) sum += x;
  return round2(sum / samples.length);
}

export function clampWindowDays(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_WINDOW_DAYS;
  return Math.max(1, Math.min(MAX_WINDOW_DAYS, Math.floor(raw)));
}

function sanitizeInsightMeta(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 16) break;
    if (!SAFE_TELEMETRY_META_KEYS.has(k)) continue;
    if (typeof v === 'boolean') {
      out[k] = v;
      count += 1;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = round2(v);
      count += 1;
    } else if (typeof v === 'string') {
      const tok = safeToken(v);
      if (tok) {
        out[k] = tok;
        count += 1;
      }
    }
  }
  return count > 0 ? out : undefined;
}

function parseSingleTelemetryEvent(raw: unknown, fallbackTs?: string): TelemetryEvent | null {
  if (!isRecord(raw)) return null;
  const rawEvent = typeof raw['event'] === 'string' ? raw['event'].trim().toLowerCase() : '';
  if (!EVENT_NAME_RE.test(rawEvent)) return null;
  const rawTs = typeof raw['ts'] === 'string' && raw['ts'].trim() ? raw['ts'].trim().slice(0, 40) : fallbackTs ?? '';
  if (!rawTs || !Number.isFinite(Date.parse(rawTs))) return null;

  const route = sanitizeTelemetryRoute(typeof raw['route'] === 'string' ? raw['route'] : undefined);
  const ok = typeof raw['ok'] === 'boolean' ? raw['ok'] : undefined;
  const rawMs = finiteNonNeg(raw['ms']);
  const ms = rawMs !== undefined && rawMs <= 3_600_000 ? Math.round(rawMs) : undefined;
  const code = safeCode(raw['code']);
  const meta = sanitizeInsightMeta(raw['meta']);

  return {
    ts: rawTs,
    event: rawEvent,
    ...(route ? { route } : {}),
    ...(ok !== undefined ? { ok } : {}),
    ...(ms !== undefined ? { ms } : {}),
    ...(code ? { code } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * 解析遥测 JSONL：同时兼容云端心跳包（每行含 `{ ts, events: TelemetryEvent[] }`）
 * 与本地单事件归档 JSONL（每行一条 `TelemetryEvent`），自动跳过损坏行并做零 PII 脱敏。
 */
export function parseTelemetryJsonl(text: string): TelemetryEvent[] {
  if (!text) return [];
  const trimmedWhole = text.trim();
  if (!trimmedWhole) return [];

  // 兼容直接传入 telemetry-queue.json（顶层 JSON 数组）
  if (trimmedWhole.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmedWhole) as unknown;
      if (Array.isArray(arr)) {
        const events: TelemetryEvent[] = [];
        for (const item of arr) {
          const ev = parseSingleTelemetryEvent(item);
          if (ev) events.push(ev);
        }
        return events;
      }
    } catch {
      // 回落按行解析
    }
  }

  const out: TelemetryEvent[] = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const ev = parseSingleTelemetryEvent(item);
        if (ev) out.push(ev);
      }
      continue;
    }
    if (!isRecord(parsed)) continue;

    if (Array.isArray(parsed['events'])) {
      const hbTs = typeof parsed['ts'] === 'string' ? parsed['ts'].trim().slice(0, 40) : undefined;
      for (const item of parsed['events']) {
        const ev = parseSingleTelemetryEvent(item, hbTs);
        if (ev) out.push(ev);
      }
      continue;
    }

    const single = parseSingleTelemetryEvent(parsed);
    if (single) out.push(single);
  }
  return out;
}

function extractDiffPct(raw: Record<string, unknown>): number | undefined {
  for (const key of ['diffPct', 'rewriteDiffPct', 'changePct', 'changedPct', 'diffPercent'] as const) {
    const v = raw[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      return round2(Math.min(100, v));
    }
  }
  for (const key of ['diffRatio', 'changeRatio', 'rewriteRatio'] as const) {
    const v = raw[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      return round2(Math.min(100, v <= 1 ? v * 100 : v));
    }
  }
  return undefined;
}

function extractBoolOrPosFlag(raw: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  let sawExplicitFalse = false;
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === 'boolean') {
      if (v) return true;
      sawExplicitFalse = true;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      if (v > 0) return true;
      sawExplicitFalse = true;
    }
  }
  return sawExplicitFalse ? false : undefined;
}

/**
 * 解析 `log.server.ts` 输出的单行 JSON 结构化运行日志（`work-YYYY-MM-DD.log`）。
 * 仅保留数值、布尔与脱敏路由/错误码字段，绝不保留正文、提示词或客户文本。
 */
export function parseWorkLogJsonl(text: string): ParsedWorkLog[] {
  if (!text) return [];
  const out: ParsedWorkLog[] = [];
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    const event = typeof parsed['event'] === 'string' ? parsed['event'].trim().toLowerCase() : '';
    const ts = typeof parsed['ts'] === 'string' ? parsed['ts'].trim().slice(0, 40) : '';
    if (!event || !EVENT_NAME_RE.test(event)) continue;
    if (!ts || !Number.isFinite(Date.parse(ts))) continue;

    const level = typeof parsed['level'] === 'string' ? parsed['level'].trim().toLowerCase() : 'info';
    const ms = finiteNonNeg(parsed['ms']);
    const timeoutMs = finiteNonNeg(parsed['timeoutMs']);
    const status = finiteInt(parsed['status']);
    const path = sanitizeTelemetryRoute(typeof parsed['path'] === 'string' ? parsed['path'] : undefined);
    const route = sanitizeTelemetryRoute(typeof parsed['route'] === 'string' ? parsed['route'] : undefined);
    const method = safeCode(parsed['method'])?.toUpperCase();
    const code = safeCode(parsed['code']);
    const errorCode = safeCode(parsed['errorCode']);
    const ok = typeof parsed['ok'] === 'boolean' ? parsed['ok'] : undefined;
    const call = safeToken(parsed['call']);
    const model = safeToken(parsed['model']);
    const taskId = safeToken(parsed['taskId'] ?? parsed['task_id']);
    const stepId = safeStepId(parsed['stepId'] ?? parsed['step_id']);
    const rawStep = parsed['step'];
    const step =
      typeof rawStep === 'number' && Number.isInteger(rawStep) && rawStep >= 0 && rawStep <= 99
        ? rawStep
        : safeStepId(rawStep);
    const stepIndex =
      typeof parsed['stepIndex'] === 'number' && Number.isInteger(parsed['stepIndex']) && parsed['stepIndex'] >= 0 && parsed['stepIndex'] <= 99
        ? parsed['stepIndex']
        : undefined;
    const dwellMs = finiteNonNeg(parsed['dwellMs']);
    const firstPass = typeof parsed['firstPass'] === 'boolean' ? parsed['firstPass'] : undefined;

    const placeholderCount = finiteNonNeg(parsed['placeholderCount'] ?? parsed['placeholders']);
    const maxPlaceholdersPerCard = finiteNonNeg(parsed['maxPlaceholdersPerCard'] ?? parsed['maxPlaceholders']);
    const excessiveCount = finiteNonNeg(parsed['excessiveCount'] ?? parsed['excessive']);
    const excessivePlaceholders = extractBoolOrPosFlag(parsed, ['excessivePlaceholders', 'excessive', 'excessiveCount']);
    const bannedMarkdownCount = finiteNonNeg(parsed['bannedMarkdownCount'] ?? parsed['bannedMd']);
    const bannedMarkdown = extractBoolOrPosFlag(parsed, ['bannedMarkdown', 'bannedMarkdownCount', 'bannedMd']);
    const mismatch = typeof parsed['mismatch'] === 'boolean' ? parsed['mismatch'] : typeof parsed['unmatched'] === 'boolean' ? parsed['unmatched'] : undefined;
    const diffPct = extractDiffPct(parsed);
    const lazyRewrite = extractBoolOrPosFlag(parsed, ['lazyRewrite', 'lazy']);
    const superseded = finiteNonNeg(parsed['superseded']);
    const count = finiteNonNeg(parsed['count']);
    const items = finiteNonNeg(parsed['items']);
    const questions = finiteNonNeg(parsed['questions']);
    const reason = safeToken(parsed['reason']);
    const mode = safeToken(parsed['mode']);
    const source = safeToken(parsed['source']);
    const kind = safeToken(parsed['kind']);

    out.push({
      ts,
      level,
      event,
      ...(ms !== undefined ? { ms: round2(ms) } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs: round2(timeoutMs) } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(path ? { path } : {}),
      ...(route ? { route } : {}),
      ...(method ? { method } : {}),
      ...(code ? { code } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(ok !== undefined ? { ok } : {}),
      ...(call ? { call } : {}),
      ...(model ? { model } : {}),
      ...(taskId ? { taskId } : {}),
      ...(stepId ? { stepId } : {}),
      ...(step !== undefined ? { step } : {}),
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      ...(dwellMs !== undefined ? { dwellMs: round2(dwellMs) } : {}),
      ...(firstPass !== undefined ? { firstPass } : {}),
      ...(placeholderCount !== undefined ? { placeholderCount: Math.round(placeholderCount) } : {}),
      ...(maxPlaceholdersPerCard !== undefined ? { maxPlaceholdersPerCard: Math.round(maxPlaceholdersPerCard) } : {}),
      ...(excessiveCount !== undefined ? { excessiveCount: Math.round(excessiveCount) } : {}),
      ...(excessivePlaceholders !== undefined ? { excessivePlaceholders } : {}),
      ...(bannedMarkdownCount !== undefined ? { bannedMarkdownCount: Math.round(bannedMarkdownCount) } : {}),
      ...(bannedMarkdown !== undefined ? { bannedMarkdown } : {}),
      ...(mismatch !== undefined ? { mismatch } : {}),
      ...(diffPct !== undefined ? { diffPct } : {}),
      ...(lazyRewrite !== undefined ? { lazyRewrite } : {}),
      ...(superseded !== undefined ? { superseded: Math.round(superseded) } : {}),
      ...(count !== undefined ? { count: Math.round(count) } : {}),
      ...(items !== undefined ? { items: Math.round(items) } : {}),
      ...(questions !== undefined ? { questions: Math.round(questions) } : {}),
      ...(reason ? { reason } : {}),
      ...(mode ? { mode } : {}),
      ...(source ? { source } : {}),
      ...(kind ? { kind } : {}),
    });
  }

  return out;
}

interface RouteBucket {
  route: string;
  views: number;
  dwellSamples: number[];
  uiErrors: number;
  http4xx: number;
  http5xx: number;
  errorCodes: Map<string, number>;
  apiRequests: number;
  latencySamples: number[];
}

interface StepFrictionBucket {
  key: string;
  label: string;
  redoCount: number;
  manualEditCount: number;
  failCount: number;
  backCount: number;
}

const FALLBACK_EVENT_LABELS: Record<string, string> = {
  redo: '重做步骤 (redo)',
  'ux.task.redo': '重做步骤 (ux.task.redo)',
  edit: '手动改稿 (edit)',
  edititem: '卡片手动改稿 (editItem)',
  restoreitemprev: '恢复上一版 (restoreItemPrev)',
  'ux.task.manual_edit': '手动改稿 (ux.task.manual_edit)',
  manual_edit: '手动改稿 (manual_edit)',
  back: '退回上一步 (back)',
  'ux.task.back': '退回上一步 (ux.task.back)',
  fail: '步骤失败 (fail)',
  'ai.step_failed': 'AI 步骤失败 (ai.step_failed)',
  'ux.task.fail': '任务失败 (ux.task.fail)',
};

function resolveSafeHotspot(opts: {
  stepId?: string | undefined;
  stepIndex?: number | undefined;
  step?: string | number | undefined;
  eventKind: string;
}): { key: string; label: string } {
  const sid = safeStepId(opts.stepId);
  if (sid) return { key: `step:${sid}`, label: `步骤 ${sid}` };
  if (typeof opts.stepIndex === 'number' && Number.isInteger(opts.stepIndex) && opts.stepIndex >= 0 && opts.stepIndex <= 99) {
    return { key: `step:#${opts.stepIndex + 1}`, label: `第 ${opts.stepIndex + 1} 步` };
  }
  if (typeof opts.step === 'number' && Number.isInteger(opts.step) && opts.step >= 0 && opts.step <= 99) {
    return { key: `step:#${opts.step + 1}`, label: `第 ${opts.step + 1} 步` };
  }
  const sStr = safeStepId(opts.step);
  if (sStr) return { key: `step:${sStr}`, label: `步骤 ${sStr}` };

  const normalized = opts.eventKind.trim().toLowerCase();
  const safeKind = EVENT_NAME_RE.test(normalized) ? normalized : 'unknown';
  return {
    key: `event:${safeKind}`,
    label: FALLBACK_EVENT_LABELS[safeKind] ?? `事件 ${safeKind}`,
  };
}

function extractSafeStepFromPayload(payload: unknown): {
  stepId?: string | undefined;
  stepIndex?: number | undefined;
  step?: string | number | undefined;
  firstPass?: boolean | undefined;
  isDone?: boolean | undefined;
} {
  if (!isRecord(payload)) return {};
  const stepId = safeStepId(payload['stepId'] ?? payload['step_id']);
  const stepIndex =
    typeof payload['stepIndex'] === 'number' && Number.isInteger(payload['stepIndex']) && payload['stepIndex'] >= 0 && payload['stepIndex'] <= 99
      ? payload['stepIndex']
      : undefined;
  const rawStep = payload['step'];
  const step =
    typeof rawStep === 'number' && Number.isInteger(rawStep) && rawStep >= 0 && rawStep <= 99
      ? rawStep
      : safeStepId(rawStep);
  const firstPass = typeof payload['firstPass'] === 'boolean' ? payload['firstPass'] : undefined;
  const isDone = payload['status'] === 'done' || payload['completed'] === true;
  return {
    ...(stepId ? { stepId } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(firstPass !== undefined ? { firstPass } : {}),
    ...(isDone ? { isDone: true } : {}),
  };
}

function getOrCreateRoute(map: Map<string, RouteBucket>, route: string): RouteBucket {
  let b = map.get(route);
  if (!b) {
    b = {
      route,
      views: 0,
      dwellSamples: [],
      uiErrors: 0,
      http4xx: 0,
      http5xx: 0,
      errorCodes: new Map<string, number>(),
      apiRequests: 0,
      latencySamples: [],
    };
    map.set(route, b);
  }
  return b;
}

function addErrorCode(bucket: RouteBucket, code: string | undefined): void {
  if (!code) return;
  bucket.errorCodes.set(code, (bucket.errorCodes.get(code) ?? 0) + 1);
}

function addHotspotFriction(
  map: Map<string, StepFrictionBucket>,
  target: { key: string; label: string },
  field: 'redoCount' | 'manualEditCount' | 'failCount' | 'backCount',
): void {
  let b = map.get(target.key);
  if (!b) {
    b = {
      key: target.key,
      label: target.label,
      redoCount: 0,
      manualEditCount: 0,
      failCount: 0,
      backCount: 0,
    };
    map.set(target.key, b);
  }
  b[field] += 1;
}

function pctStr(rate01: number): string {
  return `${round2(rate01 * 100)}%`;
}

function buildRecommendations(
  uxFunnel: UxFunnelMetrics,
  navigation: RouteNavigationMetrics,
  aiQuality: AiQualityScorecard,
  dwellSampleCount: number,
): TrajectoryRecommendation[] {
  const recs: TrajectoryRecommendation[] = [];

  // 1. 高重做率
  if (uxFunnel.redoCount >= 2 && uxFunnel.redoRate >= 0.35) {
    const topRedo = [...uxFunnel.stepHotspots].sort((a, b) => b.redoCount - a.redoCount)[0];
    const hotspotHint =
      topRedo && topRedo.redoCount > 0 ? `高频重做集中在「${topRedo.label}」（${topRedo.redoCount} 次）` : `累计重做 ${uxFunnel.redoCount} 次`;
    recs.push({
      id: 'ux.high_redo_rate',
      severity: uxFunnel.redoRate >= 0.45 || uxFunnel.redoCount >= 4 ? 'high' : 'medium',
      category: 'ux',
      title: `步骤重做率偏高（${pctStr(uxFunnel.redoRate)}）`,
      detail: `${hotspotHint}，建议把反复补充的口径直接固化进对应业务 SOP 步骤说明，或通过调优偏好沉淀写法要求。`,
      metric: `redoRate=${pctStr(uxFunnel.redoRate)}, redoCount=${uxFunnel.redoCount}`,
    });
  }

  // 2. 高手动改稿率
  if (uxFunnel.manualEditCount >= 2 && uxFunnel.manualEditRate >= 0.35) {
    const topEdit = [...uxFunnel.stepHotspots].sort((a, b) => b.manualEditCount - a.manualEditCount)[0];
    const hotspotHint =
      topEdit && topEdit.manualEditCount > 0 ? `集中在「${topEdit.label}」（${topEdit.manualEditCount} 次）` : `累计手改 ${uxFunnel.manualEditCount} 次`;
    recs.push({
      id: 'ux.high_manual_edit_rate',
      severity: uxFunnel.manualEditRate >= 0.5 || uxFunnel.manualEditCount >= 5 ? 'high' : 'medium',
      category: 'ux',
      title: `手动改稿率偏高（${pctStr(uxFunnel.manualEditRate)}）`,
      detail: `${hotspotHint}，说明初稿口吻或结构未对齐预期；建议从改稿对比中提炼偏好（调优记录）并补充该步骤的写法范本。`,
      metric: `manualEditRate=${pctStr(uxFunnel.manualEditRate)}, manualEditCount=${uxFunnel.manualEditCount}`,
    });
  }

  // 3. 高内置回退率
  const fallbackRate =
    uxFunnel.totalTasksObserved > 0 ? clamp01(uxFunnel.fallbackCount / uxFunnel.totalTasksObserved) : uxFunnel.fallbackCount > 0 ? 1 : 0;
  if (uxFunnel.fallbackCount >= 2 || (uxFunnel.fallbackCount >= 1 && uxFunnel.totalTasksObserved >= 2 && fallbackRate >= 0.25)) {
    recs.push({
      id: 'reliability.high_fallback',
      severity: uxFunnel.fallbackCount >= 3 || fallbackRate >= 0.35 ? 'high' : 'medium',
      category: 'reliability',
      title: `触发回退内置引擎 ${uxFunnel.fallbackCount} 次`,
      detail: '桌面端 Antigravity 桥接可能存在响应超时或离线排队等待过长；建议核查设备桥接心跳、派发租约超时与排队提示体验。',
      metric: `fallbackCount=${uxFunnel.fallbackCount}, fallbackRate=${pctStr(fallbackRate)}`,
    });
  }

  // 4. 路由 UI / HTTP 报错热点
  const topErrRoute = navigation.errorHotspots[0];
  if (topErrRoute && (topErrRoute.http5xx >= 1 || topErrRoute.errorCount >= 2)) {
    const codeText = topErrRoute.errorCodes.length > 0 ? `（主要错误码：${topErrRoute.errorCodes.join('、')}）` : '';
    recs.push({
      id: 'navigation.route_error_hotspot',
      severity: topErrRoute.http5xx >= 1 || topErrRoute.errorCount >= 5 ? 'high' : 'medium',
      category: 'reliability',
      title: `路由 ${topErrRoute.route} 报错集中（${topErrRoute.errorCount} 次）`,
      detail: `该路径累计出现 UI 异常 ${topErrRoute.uiErrors} 次、4xx ${topErrRoute.http4xx} 次、5xx ${topErrRoute.http5xx} 次${codeText}；建议按该路由模板与错误码优先排查。`,
      metric: `route=${topErrRoute.route}, errors=${topErrRoute.errorCount}, 5xx=${topErrRoute.http5xx}`,
    });
  }

  // 5. 过多【待补充】占位
  if (aiQuality.stepsEvaluated >= 2 && aiQuality.excessivePlaceholderRate >= 0.2) {
    recs.push({
      id: 'ai.excessive_placeholders',
      severity: aiQuality.excessivePlaceholderRate >= 0.35 ? 'high' : 'medium',
      category: 'ai_quality',
      title: `【待补充】超标率偏高（${pctStr(aiQuality.excessivePlaceholderRate)}）`,
      detail: `近 ${aiQuality.stepsEvaluated} 次步骤评估中平均含 ${aiQuality.avgPlaceholders} 处占位、${aiQuality.excessivePlaceholderCount} 次超标；建议加强知识库上下文召回与 Step-0 信息补齐，并运行 npm run eval 回归基线。`,
      metric: `excessivePlaceholderRate=${pctStr(aiQuality.excessivePlaceholderRate)}, avgPlaceholders=${aiQuality.avgPlaceholders}`,
    });
  }

  // 6. 敷衍改写
  if (
    aiQuality.revisesEvaluated >= 2 &&
    (aiQuality.lazyRewriteRate >= 0.25 || (aiQuality.avgRewriteDiffPct > 0 && aiQuality.avgRewriteDiffPct < LAZY_REWRITE_DIFF_PCT_THRESHOLD))
  ) {
    recs.push({
      id: 'ai.lazy_rewrite',
      severity: aiQuality.lazyRewriteRate >= 0.4 ? 'high' : 'medium',
      category: 'ai_quality',
      title: `单卡改写敷衍率偏高（${pctStr(aiQuality.lazyRewriteRate)}）`,
      detail: `共评估 ${aiQuality.revisesEvaluated} 次改写，平均文本差异率仅 ${aiQuality.avgRewriteDiffPct}%（敷衍 ${aiQuality.lazyRewriteCount} 次）；建议收紧改写提示词约束并核对 Eval 反敷衍用例（C 组）。`,
      metric: `lazyRewriteRate=${pctStr(aiQuality.lazyRewriteRate)}, avgRewriteDiffPct=${aiQuality.avgRewriteDiffPct}%`,
    });
  }

  // 7. 禁令 Markdown 残留
  if (aiQuality.stepsEvaluated >= 2 && aiQuality.bannedMarkdownRate >= 0.15) {
    recs.push({
      id: 'ai.banned_markdown',
      severity: aiQuality.bannedMarkdownRate >= 0.3 ? 'high' : 'medium',
      category: 'ai_quality',
      title: `纯文本成果残留原始 Markdown（${pctStr(aiQuality.bannedMarkdownRate)}）`,
      detail: `近 ${aiQuality.stepsEvaluated} 次步骤中有 ${aiQuality.bannedMarkdownCount} 次出现 # 标题或代码块围栏；建议收紧步骤格式约束并复测 Eval 规则遵守用例。`,
      metric: `bannedMarkdownRate=${pctStr(aiQuality.bannedMarkdownRate)}, count=${aiQuality.bannedMarkdownCount}`,
    });
  }

  // 8. 模型报错或超时率高
  if ((aiQuality.modelCallsTotal >= 3 && aiQuality.modelErrorRate >= 0.15) || aiQuality.modelTimeoutCount >= 2) {
    recs.push({
      id: 'reliability.model_errors',
      severity: aiQuality.modelErrorRate >= 0.25 || aiQuality.modelTimeoutCount >= 3 ? 'high' : 'medium',
      category: 'reliability',
      title: `模型调用异常/超时偏高（错误率 ${pctStr(aiQuality.modelErrorRate)}，超时 ${aiQuality.modelTimeoutCount} 次）`,
      detail: `模型调用 P95 耗时 ${aiQuality.modelP95Ms}ms；建议核查模型中转稳定性、LLM_TIMEOUT_MS/LLM_IDLE_TIMEOUT_MS 配置及告警通知。`,
      metric: `modelErrorRate=${pctStr(aiQuality.modelErrorRate)}, timeouts=${aiQuality.modelTimeoutCount}, p95Ms=${aiQuality.modelP95Ms}`,
    });
  }

  // 9. 频繁退回上一步或短停留跳出（Step-0 / 步骤交接摩擦）
  if (uxFunnel.backCount >= 2 || (dwellSampleCount >= 4 && navigation.shortBounceRate >= 0.4)) {
    const reasons: string[] = [];
    if (uxFunnel.backCount >= 2) reasons.push(`退回上一步 ${uxFunnel.backCount} 次`);
    if (dwellSampleCount >= 4 && navigation.shortBounceRate >= 0.4) {
      reasons.push(`短停留跳出率 ${pctStr(navigation.shortBounceRate)}（<3s）`);
    }
    recs.push({
      id: 'ux.handoff_backtrack_friction',
      severity: uxFunnel.backCount >= 4 || navigation.shortBounceRate >= 0.6 ? 'high' : 'medium',
      category: 'ux',
      title: `步骤交接或 Step-0 存在认知摩擦（${reasons.join('，')}）`,
      detail: '用户频繁回退检查上一步或快速切离页面；建议在确认页前置展示关键产物摘要与依赖资料，降低上下文切换成本。',
      metric: `backCount=${uxFunnel.backCount}, shortBounceRate=${pctStr(navigation.shortBounceRate)}`,
    });
  }

  // 10. 慢接口延迟
  const slowestApi = navigation.slowApiRoutes[0];
  if (slowestApi && slowestApi.apiRequests >= 2 && slowestApi.p95Ms >= 3_000) {
    recs.push({
      id: 'navigation.slow_api_route',
      severity: slowestApi.p95Ms >= 8_000 ? 'high' : 'low',
      category: 'navigation',
      title: `接口 ${slowestApi.route} 响应偏慢（P95 ${slowestApi.p95Ms}ms）`,
      detail: `该接口共记录 ${slowestApi.apiRequests} 次请求，建议检查对应数据库查询、外部连接器或流式首字节延迟。`,
      metric: `route=${slowestApi.route}, p95Ms=${slowestApi.p95Ms}`,
    });
  }

  // 11. 步骤失败偏高
  if (uxFunnel.failCount >= 2) {
    const topFail = [...uxFunnel.stepHotspots].sort((a, b) => b.failCount - a.failCount)[0];
    const hint = topFail && topFail.failCount > 0 ? `最高发环节为「${topFail.label}」（${topFail.failCount} 次）` : `累计失败 ${uxFunnel.failCount} 次`;
    recs.push({
      id: 'reliability.step_failures',
      severity: uxFunnel.failCount >= 4 ? 'high' : 'medium',
      category: 'reliability',
      title: `任务执行失败偏多（${uxFunnel.failCount} 次）`,
      detail: `${hint}；建议结合 ai.step_failed 与 model.failed 日志定位具体超时或格式校验失败原因。`,
      metric: `failCount=${uxFunnel.failCount}`,
    });
  }

  const weight: Record<RecommendationSeverity, number> = { high: 0, medium: 1, low: 2 };
  recs.sort((a, b) => {
    const diff = weight[a.severity] - weight[b.severity];
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });
  return recs.slice(0, 8);
}

/**
 * 综合历史 `workbench_events`、遥测事件与结构化运行日志，计算 UX 体验漏斗、路由导航摩擦、
 * 运行时 AI 质量计分板，并生成按严重级别排序的可执行建议。
 */
export function analyzeTrajectoryInsights(input: TrajectoryInsightsInput): TrajectoryInsightReport {
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const windowDays = clampWindowDays(input.windowDays);
  const cutoffMs = nowMs - windowDays * 86_400_000;

  const inWindow = (ts: string): boolean => {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) && parsed >= cutoffMs;
  };

  const isTracePatchEvent = (e: HistoricalTaskEvent): boolean =>
    (e.action ?? '').trim().toLowerCase() === 'trace_patch' ||
    (e.kind ?? '').trim().toLowerCase() === 'trace_patch';

  const taskEvents = (input.taskEvents ?? []).filter((e) => !isTracePatchEvent(e) && inWindow(e.created_at));
  const telemetryEvents = (input.telemetryEvents ?? []).filter((e) => inWindow(e.ts));
  const workLogs = (input.workLogs ?? []).filter((e) => inWindow(e.ts));

  // ── 1. UX Task Funnel & Friction ──────────────────────────────────────────
  const observedTaskIds = new Set<string>();
  const completedTaskIds = new Set<string>();
  let anonymousTaskStarts = 0;
  let anonymousCompletedTasks = 0;

  let confirmCount = 0;
  let firstPassConfirmCount = 0;
  let outputCount = 0;
  let redoCount = 0;
  let backCount = 0;
  let manualEditCount = 0;
  let pauseCount = 0;
  let failCount = 0;
  let fallbackCount = 0;

  const hotspotMap = new Map<string, StepFrictionBucket>();

  // 1a. 按任务时间线分析历史 workbench_events
  const eventsByTask = new Map<string, HistoricalTaskEvent[]>();
  for (const ev of taskEvents) {
    const tid = ev.task_id?.trim();
    if (!tid) continue;
    observedTaskIds.add(tid);
    const list = eventsByTask.get(tid);
    if (list) list.push(ev);
    else eventsByTask.set(tid, [ev]);
  }

  for (const [tid, list] of eventsByTask.entries()) {
    list.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    let stepDirty = false;
    for (const ev of list) {
      const kind = (ev.kind || ev.action || '').trim().toLowerCase();
      if (!kind) continue;
      const pInfo = extractSafeStepFromPayload(ev.payload);

      if (kind === 'start' || kind === 'ux.task.start') {
        stepDirty = false;
      } else if (kind === 'output') {
        outputCount += 1;
        if (pInfo.isDone) completedTaskIds.add(tid);
      } else if (kind === 'redo' || kind === 'ux.task.redo') {
        redoCount += 1;
        stepDirty = true;
        addHotspotFriction(hotspotMap, resolveSafeHotspot({ ...pInfo, eventKind: kind }), 'redoCount');
      } else if (
        kind === 'edit' ||
        kind === 'edititem' ||
        kind === 'restoreitemprev' ||
        kind === 'manual_edit' ||
        kind === 'ux.task.manual_edit'
      ) {
        manualEditCount += 1;
        stepDirty = true;
        addHotspotFriction(hotspotMap, resolveSafeHotspot({ ...pInfo, eventKind: kind }), 'manualEditCount');
      } else if (kind === 'back' || kind === 'ux.task.back') {
        backCount += 1;
        stepDirty = true;
        addHotspotFriction(hotspotMap, resolveSafeHotspot({ ...pInfo, eventKind: kind }), 'backCount');
      } else if (kind === 'pause' || kind === 'ux.task.pause') {
        pauseCount += 1;
      } else if (kind === 'fail' || kind === 'ai.step_failed' || kind === 'ux.task.fail') {
        failCount += 1;
        addHotspotFriction(hotspotMap, resolveSafeHotspot({ ...pInfo, eventKind: kind }), 'failCount');
      } else if (kind === 'fallback' || kind === 'ux.fallback.builtin') {
        fallbackCount += 1;
      } else if (kind === 'resolve' || kind === 'confirm' || kind === 'step_confirm' || kind === 'ux.step.confirm') {
        confirmCount += 1;
        const isFirstPass = pInfo.firstPass !== undefined ? pInfo.firstPass : !stepDirty;
        if (isFirstPass) firstPassConfirmCount += 1;
        stepDirty = false;
        if (pInfo.isDone) completedTaskIds.add(tid);
      } else if (
        kind === 'done' ||
        kind === 'complete' ||
        kind === 'completed' ||
        kind === 'task.done' ||
        kind === 'task.completed' ||
        kind === 'ux.task.complete' ||
        kind === 'ux.task.done'
      ) {
        completedTaskIds.add(tid);
      } else if (kind === 'tick' && pInfo.isDone) {
        completedTaskIds.add(tid);
      }
    }
  }

  // ── 2. Route Navigation & 3. Runtime AI Quality + live ux.* events ────────
  const routeMap = new Map<string, RouteBucket>();
  const allDwellSamples: number[] = [];
  let shortBounces = 0;
  let totalViews = 0;
  let totalUiErrors = 0;
  let totalHttp4xx = 0;
  let totalHttp5xx = 0;

  let stepsEvaluated = 0;
  let totalPlaceholders = 0;
  let excessivePlaceholderCount = 0;
  let bannedMarkdownCount = 0;

  let revisesEvaluated = 0;
  let totalRewriteDiffPct = 0;
  let rewriteDiffSamples = 0;
  let lazyRewriteCount = 0;

  let modelOkCount = 0;
  let modelFailedCount = 0;
  let modelTimeoutCount = 0;
  const modelLatencies: number[] = [];
  let preferenceSupersededCount = 0;

  const consumeUxEvent = (ev: {
    event: string;
    ok?: boolean | undefined;
    taskId?: string | undefined;
    stepId?: string | undefined;
    stepIndex?: number | undefined;
    step?: string | number | undefined;
    firstPass?: boolean | undefined;
  }): boolean => {
    const name = ev.event;
    if (ev.taskId) observedTaskIds.add(ev.taskId);

    switch (name) {
      case 'ux.step.confirm': {
        confirmCount += 1;
        if (ev.firstPass !== false && ev.ok !== false) {
          firstPassConfirmCount += 1;
        }
        return true;
      }
      case 'ux.task.redo': {
        redoCount += 1;
        addHotspotFriction(
          hotspotMap,
          resolveSafeHotspot({ stepId: ev.stepId, stepIndex: ev.stepIndex, step: ev.step, eventKind: name }),
          'redoCount',
        );
        return true;
      }
      case 'ux.task.back': {
        backCount += 1;
        addHotspotFriction(
          hotspotMap,
          resolveSafeHotspot({ stepId: ev.stepId, stepIndex: ev.stepIndex, step: ev.step, eventKind: name }),
          'backCount',
        );
        return true;
      }
      case 'ux.task.manual_edit': {
        manualEditCount += 1;
        addHotspotFriction(
          hotspotMap,
          resolveSafeHotspot({ stepId: ev.stepId, stepIndex: ev.stepIndex, step: ev.step, eventKind: name }),
          'manualEditCount',
        );
        return true;
      }
      case 'ux.task.pause': {
        pauseCount += 1;
        return true;
      }
      case 'ux.task.fail':
      case 'ai.step_failed': {
        failCount += 1;
        addHotspotFriction(
          hotspotMap,
          resolveSafeHotspot({ stepId: ev.stepId, stepIndex: ev.stepIndex, step: ev.step, eventKind: name }),
          'failCount',
        );
        return true;
      }
      case 'ux.fallback.builtin': {
        fallbackCount += 1;
        return true;
      }
      case 'ux.task.start':
      case 'ux.task.created': {
        if (!ev.taskId) anonymousTaskStarts += 1;
        return true;
      }
      case 'ux.task.complete':
      case 'ux.task.done':
      case 'task.completed': {
        if (ev.taskId) completedTaskIds.add(ev.taskId);
        else anonymousCompletedTasks += 1;
        return true;
      }
      default:
        return false;
    }
  };

  const consumeAiQualityEvent = (ev: {
    event: string;
    ok?: boolean | undefined;
    ms?: number | undefined;
    timeoutMs?: number | undefined;
    placeholderCount?: number | undefined;
    maxPlaceholdersPerCard?: number | undefined;
    excessiveCount?: number | undefined;
    excessivePlaceholders?: boolean | undefined;
    bannedMarkdownCount?: number | undefined;
    bannedMarkdown?: boolean | undefined;
    diffPct?: number | undefined;
    lazyRewrite?: boolean | undefined;
    supersededCount?: number | undefined;
  }): boolean => {
    switch (ev.event) {
      case 'ai.quality.step':
      case 'step.output_quality_warning': {
        stepsEvaluated += 1;
        const ph = ev.placeholderCount ?? 0;
        totalPlaceholders += ph;
        const hasExcessive =
          ev.excessivePlaceholders === true ||
          (typeof ev.excessiveCount === 'number' && ev.excessiveCount > 0) ||
          (typeof ev.maxPlaceholdersPerCard === 'number' && ev.maxPlaceholdersPerCard > EXCESSIVE_PLACEHOLDER_LIMIT);
        if (hasExcessive) excessivePlaceholderCount += 1;

        const hasBannedMd =
          ev.bannedMarkdown === true ||
          (typeof ev.bannedMarkdownCount === 'number' && ev.bannedMarkdownCount > 0);
        if (hasBannedMd) bannedMarkdownCount += 1;
        return true;
      }
      case 'ai.quality.revise': {
        revisesEvaluated += 1;
        if (typeof ev.diffPct === 'number' && Number.isFinite(ev.diffPct)) {
          totalRewriteDiffPct += ev.diffPct;
          rewriteDiffSamples += 1;
        }
        const isLazy =
          ev.lazyRewrite === true ||
          (ev.lazyRewrite !== false &&
            (ev.ok === false || (typeof ev.diffPct === 'number' && ev.diffPct < LAZY_REWRITE_DIFF_PCT_THRESHOLD)));
        if (isLazy) lazyRewriteCount += 1;
        return true;
      }
      case 'model.ok': {
        modelOkCount += 1;
        if (typeof ev.ms === 'number' && Number.isFinite(ev.ms) && ev.ms >= 0) modelLatencies.push(ev.ms);
        return true;
      }
      case 'model.failed': {
        modelFailedCount += 1;
        if (typeof ev.ms === 'number' && Number.isFinite(ev.ms) && ev.ms >= 0) modelLatencies.push(ev.ms);
        return true;
      }
      case 'model.timeout': {
        modelTimeoutCount += 1;
        const lat = ev.ms ?? ev.timeoutMs;
        if (typeof lat === 'number' && Number.isFinite(lat) && lat >= 0) modelLatencies.push(lat);
        return true;
      }
      case 'memory.preference_superseded': {
        const delta =
          typeof ev.supersededCount === 'number' && Number.isFinite(ev.supersededCount) && ev.supersededCount > 0
            ? Math.round(ev.supersededCount)
            : 1;
        preferenceSupersededCount += delta;
        return true;
      }
      default:
        return false;
    }
  };

  // 2a. 处理 TelemetryEvent
  for (const ev of telemetryEvents) {
    const meta = (isRecord(ev.meta) ? ev.meta : {}) as Record<string, unknown>;
    const route = sanitizeTelemetryRoute(ev.route || (typeof meta['route'] === 'string' ? meta['route'] : undefined));

    if (ev.event === 'route.view') {
      if (route) {
        const b = getOrCreateRoute(routeMap, route);
        b.views += 1;
        totalViews += 1;
      }
      continue;
    }

    if (ev.event === 'route.leave') {
      const dwellMs = finiteNonNeg(meta['dwellMs'] ?? ev.ms);
      if (dwellMs !== undefined && dwellMs <= 3_600_000) {
        allDwellSamples.push(dwellMs);
        if (dwellMs < SHORT_BOUNCE_THRESHOLD_MS) shortBounces += 1;
        if (route) {
          getOrCreateRoute(routeMap, route).dwellSamples.push(dwellMs);
        }
      }
      continue;
    }

    if (ev.event === 'ui.error') {
      const bucket = getOrCreateRoute(routeMap, route || '(unknown)');
      bucket.uiErrors += 1;
      totalUiErrors += 1;
      addErrorCode(bucket, safeCode(ev.code));
      continue;
    }

    const firstPassMeta =
      typeof meta['firstPass'] === 'boolean'
        ? meta['firstPass']
        : meta['redo'] === true ||
            meta['edited'] === true ||
            (typeof meta['redos'] === 'number' && meta['redos'] > 0) ||
            (typeof meta['edited'] === 'number' && meta['edited'] > 0)
          ? false
          : undefined;
    const stepIdMeta = safeStepId(meta['stepId']);
    const stepIndexMeta =
      typeof meta['stepIndex'] === 'number' && Number.isInteger(meta['stepIndex']) && meta['stepIndex'] >= 0
        ? meta['stepIndex']
        : undefined;
    const rawStepMeta = meta['step'];
    const stepMeta =
      typeof rawStepMeta === 'number' && Number.isInteger(rawStepMeta) && rawStepMeta >= 0
        ? rawStepMeta
        : safeStepId(rawStepMeta);

    if (
      consumeUxEvent({
        event: ev.event,
        ok: ev.ok,
        stepId: stepIdMeta,
        stepIndex: stepIndexMeta,
        step: stepMeta,
        firstPass: firstPassMeta,
      })
    ) {
      continue;
    }

    consumeAiQualityEvent({
      event: ev.event,
      ok: ev.ok,
      ms: ev.ms,
      placeholderCount: finiteNonNeg(meta['placeholderCount'] ?? meta['placeholders']),
      maxPlaceholdersPerCard: finiteNonNeg(meta['maxPlaceholdersPerCard'] ?? meta['maxPlaceholders']),
      excessiveCount: finiteNonNeg(meta['excessiveCount'] ?? meta['excessive']),
      excessivePlaceholders: extractBoolOrPosFlag(meta, ['excessivePlaceholders', 'excessive', 'excessiveCount']),
      bannedMarkdownCount: finiteNonNeg(meta['bannedMarkdownCount'] ?? meta['bannedMd']),
      bannedMarkdown: extractBoolOrPosFlag(meta, ['bannedMarkdown', 'bannedMarkdownCount', 'bannedMd']),
      diffPct: extractDiffPct(meta),
      lazyRewrite: extractBoolOrPosFlag(meta, ['lazyRewrite', 'lazy']),
      supersededCount: finiteNonNeg(meta['superseded'] ?? meta['count']),
    });
  }

  // 2b. 处理 ParsedWorkLog
  for (const entry of workLogs) {
    if (entry.event === 'request' || entry.event === 'request.threw') {
      const route = sanitizeTelemetryRoute(entry.path || entry.route) || '(unknown)';
      const bucket = getOrCreateRoute(routeMap, route);
      bucket.apiRequests += 1;
      if (typeof entry.ms === 'number' && Number.isFinite(entry.ms) && entry.ms >= 0) {
        bucket.latencySamples.push(entry.ms);
      }
      const status = entry.status ?? (entry.event === 'request.threw' ? 500 : 200);
      if (status >= 400 && status < 500) {
        bucket.http4xx += 1;
        totalHttp4xx += 1;
        addErrorCode(bucket, entry.errorCode || entry.code || `HTTP_${status}`);
      } else if (status >= 500) {
        bucket.http5xx += 1;
        totalHttp5xx += 1;
        addErrorCode(bucket, entry.errorCode || entry.code || `HTTP_${status}`);
      }
      continue;
    }

    if (entry.event === 'route.view') {
      const route = sanitizeTelemetryRoute(entry.route || entry.path);
      if (route) {
        getOrCreateRoute(routeMap, route).views += 1;
        totalViews += 1;
      }
      continue;
    }

    if (entry.event === 'route.leave') {
      const dwellMs = finiteNonNeg(entry.dwellMs ?? entry.ms);
      const route = sanitizeTelemetryRoute(entry.route || entry.path);
      if (dwellMs !== undefined && dwellMs <= 3_600_000) {
        allDwellSamples.push(dwellMs);
        if (dwellMs < SHORT_BOUNCE_THRESHOLD_MS) shortBounces += 1;
        if (route) getOrCreateRoute(routeMap, route).dwellSamples.push(dwellMs);
      }
      continue;
    }

    if (entry.event === 'ui.error') {
      const route = sanitizeTelemetryRoute(entry.route || entry.path) || '(unknown)';
      const bucket = getOrCreateRoute(routeMap, route);
      bucket.uiErrors += 1;
      totalUiErrors += 1;
      addErrorCode(bucket, entry.code || entry.errorCode);
      continue;
    }

    if (
      consumeUxEvent({
        event: entry.event,
        ok: entry.ok,
        taskId: entry.taskId,
        stepId: entry.stepId,
        stepIndex: entry.stepIndex,
        step: entry.step,
        firstPass: entry.firstPass,
      })
    ) {
      continue;
    }

    consumeAiQualityEvent({
      event: entry.event,
      ok: entry.ok,
      ms: entry.ms,
      timeoutMs: entry.timeoutMs,
      placeholderCount: entry.placeholderCount,
      maxPlaceholdersPerCard: entry.maxPlaceholdersPerCard,
      excessiveCount: entry.excessiveCount,
      excessivePlaceholders: entry.excessivePlaceholders,
      bannedMarkdownCount: entry.bannedMarkdownCount,
      bannedMarkdown: entry.bannedMarkdown,
      diffPct: entry.diffPct,
      lazyRewrite: entry.lazyRewrite,
      supersededCount: entry.superseded ?? entry.count,
    });
  }

  // ── 汇总 UX Funnel ────────────────────────────────────────────────────────
  const totalTasksObserved =
    observedTaskIds.size > 0
      ? observedTaskIds.size + anonymousTaskStarts
      : Math.max(anonymousTaskStarts, anonymousCompletedTasks);
  const completedTasks = completedTaskIds.size + anonymousCompletedTasks;

  const firstPassRate = confirmCount > 0 ? round4(clamp01(firstPassConfirmCount / confirmCount)) : 0;
  const stepBase = Math.max(confirmCount, outputCount, totalTasksObserved);
  const redoRate = stepBase > 0 ? round4(clamp01(redoCount / stepBase)) : redoCount > 0 ? 1 : 0;
  const manualEditRate = stepBase > 0 ? round4(clamp01(manualEditCount / stepBase)) : manualEditCount > 0 ? 1 : 0;

  const stepHotspots: StepHotspot[] = [...hotspotMap.values()]
    .map((b) => ({
      ...b,
      frictionTotal: b.redoCount + b.manualEditCount + b.failCount + b.backCount,
    }))
    .filter((b) => b.frictionTotal > 0)
    .sort((a, b) => {
      if (b.frictionTotal !== a.frictionTotal) return b.frictionTotal - a.frictionTotal;
      if (b.failCount !== a.failCount) return b.failCount - a.failCount;
      if (b.redoCount !== a.redoCount) return b.redoCount - a.redoCount;
      return a.key.localeCompare(b.key);
    })
    .slice(0, 5);

  const uxFunnel: UxFunnelMetrics = {
    totalTasksObserved,
    completedTasks,
    firstPassConfirmCount,
    redoCount,
    backCount,
    manualEditCount,
    pauseCount,
    failCount,
    fallbackCount,
    firstPassRate,
    redoRate,
    manualEditRate,
    stepHotspots,
  };

  // ── 汇总 Route Navigation ─────────────────────────────────────────────────
  const allRouteMetrics: RouteMetric[] = [...routeMap.values()].map((b) => {
    const errorCount = b.uiErrors + b.http4xx + b.http5xx;
    const errorCodes = [...b.errorCodes.entries()]
      .sort((a, c) => (c[1] !== a[1] ? c[1] - a[1] : a[0].localeCompare(c[0])))
      .slice(0, 3)
      .map(([code]) => code);
    return {
      route: b.route,
      views: b.views,
      avgDwellMs: average(b.dwellSamples),
      p95DwellMs: nearestRank(b.dwellSamples, 95),
      dwellSamples: b.dwellSamples.length,
      uiErrors: b.uiErrors,
      http4xx: b.http4xx,
      http5xx: b.http5xx,
      errorCount,
      errorCodes,
      apiRequests: b.apiRequests,
      p95Ms: nearestRank(b.latencySamples, 95),
    };
  });

  const topRoutes = allRouteMetrics
    .filter((r) => r.views > 0)
    .sort((a, b) => (b.views !== a.views ? b.views - a.views : a.route.localeCompare(b.route)))
    .slice(0, 8);

  const errorHotspots = allRouteMetrics
    .filter((r) => r.errorCount > 0)
    .sort((a, b) => {
      if (b.errorCount !== a.errorCount) return b.errorCount - a.errorCount;
      if (b.http5xx !== a.http5xx) return b.http5xx - a.http5xx;
      return a.route.localeCompare(b.route);
    })
    .slice(0, 8);

  const slowApiRoutes = allRouteMetrics
    .filter((r) => r.apiRequests > 0 && r.p95Ms > 0)
    .sort((a, b) => (b.p95Ms !== a.p95Ms ? b.p95Ms - a.p95Ms : a.route.localeCompare(b.route)))
    .slice(0, 8);

  const navigation: RouteNavigationMetrics = {
    totalViews,
    totalUiErrors,
    totalHttp4xx,
    totalHttp5xx,
    avgDwellMs: average(allDwellSamples),
    p95DwellMs: nearestRank(allDwellSamples, 95),
    shortBounceRate: allDwellSamples.length > 0 ? round4(clamp01(shortBounces / allDwellSamples.length)) : 0,
    topRoutes,
    errorHotspots,
    slowApiRoutes,
  };

  // ── 汇总 AI Quality Scorecard ─────────────────────────────────────────────
  // model.timeout 在真实链路中通常会随后触发一次 model.failed，取两者最大值避免重复计入分母
  const modelFailureOutcomes = Math.max(modelFailedCount, modelTimeoutCount);
  const modelCallsTotal = modelOkCount + modelFailureOutcomes;

  const aiQuality: AiQualityScorecard = {
    stepsEvaluated,
    avgPlaceholders: stepsEvaluated > 0 ? round2(totalPlaceholders / stepsEvaluated) : 0,
    excessivePlaceholderCount,
    excessivePlaceholderRate: stepsEvaluated > 0 ? round4(clamp01(excessivePlaceholderCount / stepsEvaluated)) : 0,
    bannedMarkdownCount,
    bannedMarkdownRate: stepsEvaluated > 0 ? round4(clamp01(bannedMarkdownCount / stepsEvaluated)) : 0,
    revisesEvaluated,
    avgRewriteDiffPct: rewriteDiffSamples > 0 ? round2(totalRewriteDiffPct / rewriteDiffSamples) : 0,
    lazyRewriteCount,
    lazyRewriteRate: revisesEvaluated > 0 ? round4(clamp01(lazyRewriteCount / revisesEvaluated)) : 0,
    modelCallsTotal,
    modelOkCount,
    modelFailedCount,
    modelErrorRate: modelCallsTotal > 0 ? round4(clamp01(modelFailureOutcomes / modelCallsTotal)) : 0,
    modelTimeoutCount,
    modelP95Ms: nearestRank(modelLatencies, 95),
    preferenceSupersededCount,
  };

  const recommendations = buildRecommendations(uxFunnel, navigation, aiQuality, allDwellSamples.length);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    windowDays,
    windowStart: new Date(cutoffMs).toISOString(),
    windowEnd: new Date(nowMs).toISOString(),
    sampleCounts: {
      taskEvents: taskEvents.length,
      telemetryEvents: telemetryEvents.length,
      workLogs: workLogs.length,
    },
    uxFunnel,
    navigation,
    aiQuality,
    recommendations,
  };
}

function severityBadge(s: RecommendationSeverity): string {
  if (s === 'high') return '🔴 高';
  if (s === 'medium') return '🟡 中';
  return '🟢 低';
}

function formatMs(ms: number): string {
  if (ms >= 60_000) return `${round2(ms / 60_000)}m`;
  if (ms >= 1_000) return `${round2(ms / 1_000)}s`;
  return `${Math.round(ms)}ms`;
}

/**
 * 将分析结果渲染为简洁、可视化的中文 Markdown 洞察报告（含核心指标表与优先级建议）。
 */
export function formatTrajectoryInsightsMarkdown(report: TrajectoryInsightReport): string {
  const lines: string[] = [];
  const totalSamples =
    report.sampleCounts.taskEvents + report.sampleCounts.telemetryEvents + report.sampleCounts.workLogs;

  lines.push(`# 线索 AI 工作台 · 历史轨迹与 UX/AI 质量洞察报告（近 ${report.windowDays} 天）`);
  lines.push('');
  lines.push(
    `- 统计窗口：\`${report.windowStart.slice(0, 10)}\` ~ \`${report.windowEnd.slice(0, 10)}\`（生成于 \`${report.generatedAt}\`）`,
  );
  lines.push(
    `- 样本量：任务事件 **${report.sampleCounts.taskEvents}** 条 ｜ 遥测事件 **${report.sampleCounts.telemetryEvents}** 条 ｜ 运行日志 **${report.sampleCounts.workLogs}** 条`,
  );
  lines.push('');

  if (totalSamples === 0) {
    lines.push('> 当前统计窗口内未发现可用的历史轨迹、遥测或运行日志样本。');
    lines.push('> 可通过 `--telemetry-dir <目录>`、`--log-dir <目录>` 或 `--days <天数>` 指定日志源重新扫描。');
    lines.push('');
  }

  // 1. UX Task Funnel
  const u = report.uxFunnel;
  lines.push('## 一、任务体验漏斗与摩擦（UX Funnel）');
  lines.push('');
  lines.push('| 指标 | 数值 | 说明 |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| 观察任务数 / 已完成 | ${u.totalTasksObserved} / ${u.completedTasks} | 窗口内独立任务轨迹 |`);
  lines.push(`| 首次确认通过（首次通过率） | ${u.firstPassConfirmCount}（${pctStr(u.firstPassRate)}） | 未经重做/手改/回退即确认 |`);
  lines.push(`| 重做步骤（重做率） | ${u.redoCount}（${pctStr(u.redoRate)}） | 越高代表 SOP 或预期偏差越大 |`);
  lines.push(`| 手动改稿（改稿率） | ${u.manualEditCount}（${pctStr(u.manualEditRate)}） | 适合沉淀为写作/语气偏好 |`);
  lines.push(`| 退回上一步 / 暂停 / 失败 | ${u.backCount} / ${u.pauseCount} / ${u.failCount} | 流程中断与回溯摩擦 |`);
  lines.push(`| 回退内置引擎 | ${u.fallbackCount} | 桌面桥接等待或不可用时回退 |`);
  lines.push('');

  if (u.stepHotspots.length > 0) {
    lines.push('### 高频摩擦步骤 Top 5');
    lines.push('');
    lines.push('| 环节 | 总摩擦 | 重做 | 手改 | 失败 | 退回 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const h of u.stepHotspots) {
      lines.push(`| ${h.label} | ${h.frictionTotal} | ${h.redoCount} | ${h.manualEditCount} | ${h.failCount} | ${h.backCount} |`);
    }
    lines.push('');
  }

  // 2. Route Navigation & Dwell
  const n = report.navigation;
  lines.push('## 二、路由访问、停留与报错热点（Navigation & API）');
  lines.push('');
  lines.push(
    `- 页面访问 **${n.totalViews}** 次 ｜ 平均停留 **${formatMs(n.avgDwellMs)}**（P95 **${formatMs(n.p95DwellMs)}**，短停留跳出率 **${pctStr(n.shortBounceRate)}**） ｜ UI 异常 **${n.totalUiErrors}** ｜ HTTP 4xx **${n.totalHttp4xx}** / 5xx **${n.totalHttp5xx}**`,
  );
  lines.push('');

  if (n.topRoutes.length > 0) {
    lines.push('| 高频路由 | 访问量 | 平均停留 | P95 停留 | 报错数 |');
    lines.push('| --- | ---: | ---: | ---: | ---: |');
    for (const r of n.topRoutes) {
      lines.push(`| \`${r.route}\` | ${r.views} | ${formatMs(r.avgDwellMs)} | ${formatMs(r.p95DwellMs)} | ${r.errorCount} |`);
    }
    lines.push('');
  }

  if (n.errorHotspots.length > 0) {
    lines.push('### 报错热点路由');
    lines.push('');
    lines.push('| 路由模板 | 总报错 | UI 异常 | HTTP 4xx | HTTP 5xx | 主要错误码 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
    for (const r of n.errorHotspots) {
      lines.push(
        `| \`${r.route}\` | ${r.errorCount} | ${r.uiErrors} | ${r.http4xx} | ${r.http5xx} | ${r.errorCodes.join(', ') || '-'} |`,
      );
    }
    lines.push('');
  }

  if (n.slowApiRoutes.length > 0) {
    lines.push('### 接口延迟 Top（P95）');
    lines.push('');
    lines.push('| 接口路由 | 请求数 | P95 耗时 | 4xx / 5xx |');
    lines.push('| --- | ---: | ---: | ---: |');
    for (const r of n.slowApiRoutes.slice(0, 5)) {
      lines.push(`| \`${r.route}\` | ${r.apiRequests} | ${formatMs(r.p95Ms)} | ${r.http4xx} / ${r.http5xx} |`);
    }
    lines.push('');
  }

  // 3. Runtime AI Quality Scorecard
  const a = report.aiQuality;
  lines.push('## 三、运行时 AI 质量计分板（AI Quality Scorecard）');
  lines.push('');
  lines.push('| 维度 | 指标值 | 样本 / 计数 |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| 平均【待补充】数 | ${a.avgPlaceholders} | 评估步骤 ${a.stepsEvaluated} 次 |`);
  lines.push(`| 【待补充】超标率 | ${pctStr(a.excessivePlaceholderRate)} | 超标 ${a.excessivePlaceholderCount} 次 |`);
  lines.push(`| 禁令 Markdown 残留率 | ${pctStr(a.bannedMarkdownRate)} | 命中 ${a.bannedMarkdownCount} 次 |`);
  lines.push(`| 单卡改写平均差异率 | ${a.avgRewriteDiffPct}% | 评估改写 ${a.revisesEvaluated} 次 |`);
  lines.push(`| 敷衍改写率 | ${pctStr(a.lazyRewriteRate)} | 敷衍 ${a.lazyRewriteCount} 次 |`);
  lines.push(`| 模型报错率 / 超时 | ${pctStr(a.modelErrorRate)} / ${a.modelTimeoutCount} 次 | 总调用 ${a.modelCallsTotal} 次（成功 ${a.modelOkCount}） |`);
  lines.push(`| 模型调用 P95 耗时 | ${formatMs(a.modelP95Ms)} | 偏好替代沉淀 ${a.preferenceSupersededCount} 次 |`);
  lines.push('');

  // 4. Actionable Recommendations
  lines.push('## 四、优先级改进建议');
  lines.push('');
  if (report.recommendations.length === 0) {
    lines.push('- ✅ 当前样本未触发高/中危体验或 AI 质量告警阈值。');
  } else {
    lines.push('| 级别 | 类别 | 建议摘要 | 关键依据 |');
    lines.push('| --- | --- | --- | --- |');
    for (const rec of report.recommendations) {
      lines.push(`| ${severityBadge(rec.severity)} | \`${rec.category}\` | **${rec.title}**：${rec.detail} | \`${rec.metric}\` |`);
    }
  }
  lines.push('');

  return lines.join('\n');
}
