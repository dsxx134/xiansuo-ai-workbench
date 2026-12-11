// 自动体验心跳（Telemetry Heartbeat）纯规则与脱敏白名单：
// 严格只允许客观交互事件名、路由模板、耗时、错误码与数量汇总；
// 绝不接受、也不允许混入资料正文、客户姓名、对话文本、文件名或 API Key。
import { z } from 'zod';

export const DEFAULT_CLOUD_SYNC_URL = 'https://work.xiansuoai.com';
export const TELEMETRY_HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000;
export const TELEMETRY_MAX_QUEUE = 300;
export const TELEMETRY_MAX_BATCH = 80;
export const TELEMETRY_MAX_META_KEYS = 12;

const ALLOWED_META_KEYS = new Set([
  'kind',
  'format',
  'provider',
  'mode',
  'count',
  'status',
  'source',
  'step',
  'view',
  'action',
  'strategy',
  'engine',
  'model',
  'placeholders',
  'excessive',
  'bannedMd',
  'diffPct',
  'lazy',
  'truncated',
  'prefs',
  'skills',
  'fallback',
  'dwellMs',
  'edited',
  'redos',
  'backs',
  'firstPass',
  'superseded',
]);

const SAFE_META_STR_RE = /^[a-zA-Z0-9_.:/-]{1,48}$/;

export function sanitizeTelemetryRoute(rawPath: string | undefined): string {
  if (!rawPath) return '';
  const cleaned = rawPath.split('?')[0]?.split('#')[0]?.trim() ?? '';
  if (!cleaned.startsWith('/')) return '';
  // 将 UUID 或长 ID 折叠为 :id，防止任何具体任务/资源 ID 泄露
  const normalized = cleaned
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '/:id')
    .replace(/\/[0-9a-zA-Z_-]{20,}\b/g, '/:id')
    .replace(/\/+/g, '/');
  return normalized.slice(0, 64);
}

export function sanitizeTelemetryMeta(
  raw: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let keys = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (keys >= TELEMETRY_MAX_META_KEYS) break;
    if (!ALLOWED_META_KEYS.has(k)) continue;
    if (typeof v === 'boolean') {
      out[k] = v;
      keys += 1;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = Math.round(v);
      keys += 1;
    } else if (typeof v === 'string' && SAFE_META_STR_RE.test(v.trim())) {
      out[k] = v.trim();
      keys += 1;
    }
  }
  return keys > 0 ? out : undefined;
}

export const telemetryEventSchema = z.object({
  ts: z.string().max(40),
  event: z.string().regex(/^[a-z][a-z0-9_.-]{1,63}$/),
  route: z.string().max(64).optional(),
  ok: z.boolean().optional(),
  ms: z.number().int().min(0).max(3_600_000).optional(),
  code: z.string().regex(/^[a-zA-Z0-9_.:-]{1,48}$/).optional(),
  meta: z.record(z.string(), z.union([z.string().max(48), z.number(), z.boolean()])).optional(),
});

export type TelemetryEvent = z.infer<typeof telemetryEventSchema>;

export const telemetryCountsSchema = z.object({
  tasks: z.number().int().min(0).max(100_000).default(0),
  playbooks: z.number().int().min(0).max(10_000).default(0),
  materials: z.number().int().min(0).max(100_000).default(0),
  skills: z.number().int().min(0).max(10_000).default(0),
  memories: z.number().int().min(0).max(100_000).default(0),
});

export const telemetryHeartbeatSchema = z.object({
  version: z.literal(1).default(1),
  installId: z.string().uuid(),
  appVersion: z.string().max(32).default('0.1.0'),
  edition: z.enum(['local', 'cloud', 'desktop']).default('local'),
  os: z.string().max(32).default('unknown'),
  arch: z.string().max(24).default('unknown'),
  cloudLinked: z.boolean().default(false),
  counts: telemetryCountsSchema.default({ tasks: 0, playbooks: 0, materials: 0, skills: 0, memories: 0 }),
  events: z.array(telemetryEventSchema).max(TELEMETRY_MAX_BATCH).default([]),
});

export type TelemetryHeartbeat = z.infer<typeof telemetryHeartbeatSchema>;

export function buildTelemetryEvent(input: {
  event: string;
  route?: string | undefined;
  ok?: boolean | undefined;
  ms?: number | undefined;
  code?: string | undefined;
  meta?: Record<string, unknown> | undefined;
  ts?: string | undefined;
}): TelemetryEvent | null {
  const cleanEvent = input.event.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_.-]{1,63}$/.test(cleanEvent)) return null;
  const route = sanitizeTelemetryRoute(input.route);
  const code = input.code?.trim().replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 48);
  const meta = sanitizeTelemetryMeta(input.meta);
  const parsed = telemetryEventSchema.safeParse({
    ts: input.ts || new Date().toISOString(),
    event: cleanEvent,
    ...(route ? { route } : {}),
    ...(typeof input.ok === 'boolean' ? { ok: input.ok } : {}),
    ...(typeof input.ms === 'number' && Number.isFinite(input.ms) ? { ms: Math.max(0, Math.round(input.ms)) } : {}),
    ...(code ? { code } : {}),
    ...(meta ? { meta } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export function normalizeCloudSyncUrl(raw?: string | null): string {
  const candidate = (raw ?? '').trim() || DEFAULT_CLOUD_SYNC_URL;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return DEFAULT_CLOUD_SYNC_URL;
    u.hash = '';
    u.search = '';
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return DEFAULT_CLOUD_SYNC_URL;
  }
}
