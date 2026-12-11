// 服务端通用限流器、请求体字节硬上限读取器与发版排空 503 统一出口：
// - 滑动窗口 + 有界 LRU 逐出（超上限只淘汰最久未活跃键，杜绝 Map.clear() 清空绕过）；
// - 流式分块计数读取请求体，在 JSON.parse / gunzip 前拦截超大负载返回 413，防御 OOM；
// - 默认开启限流；仅当测试夹具显式设置 DISABLE_RATE_LIMIT=1 时旁路。

export type RateLimitBucket = 'llm' | 'bridge' | 'mcp' | 'sync' | 'oauth' | 'telemetry';

export interface RateLimitConfig {
  limit: number;
  windowMs: number;
  maxKeys?: number | undefined;
}

export interface RateLimitOptions {
  limit?: number | undefined;
  windowMs?: number | undefined;
  maxKeys?: number | undefined;
  nowMs?: number | undefined;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterSec: number;
}

export const DEFAULT_RATE_LIMIT_MAX_KEYS = 5000;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function defaultConfigFor(bucket: string): RateLimitConfig {
  switch (bucket) {
    case 'llm':
      return { limit: envPositiveInt('RATE_LIMIT_LLM_PER_MIN', 60), windowMs: 60_000 };
    case 'bridge':
      return { limit: envPositiveInt('RATE_LIMIT_BRIDGE_PER_MIN', 300), windowMs: 60_000 };
    case 'mcp':
      return { limit: envPositiveInt('RATE_LIMIT_MCP_PER_MIN', 180), windowMs: 60_000 };
    case 'sync':
      return { limit: envPositiveInt('RATE_LIMIT_SYNC_PER_MIN', 60), windowMs: 60_000 };
    case 'oauth':
      return { limit: envPositiveInt('RATE_LIMIT_OAUTH_PER_MIN', 30), windowMs: 60_000 };
    case 'telemetry':
      return { limit: envPositiveInt('RATE_LIMIT_TELEMETRY_PER_HOUR', 120), windowMs: 3_600_000 };
    default:
      return { limit: 60, windowMs: 60_000 };
  }
}

const buckets = new Map<string, Map<string, number[]>>();

function getBucketStore(bucket: string): Map<string, number[]> {
  let store = buckets.get(bucket);
  if (!store) {
    store = new Map<string, number[]>();
    buckets.set(bucket, store);
  }
  return store;
}

function normalizeKey(key: string): string {
  const clean = (key || '').trim().slice(0, 128);
  return clean || 'anonymous';
}

function resolveLimitParams(bucket: string, options?: RateLimitOptions) {
  const defaults = defaultConfigFor(bucket);
  const limit = Math.max(1, Math.floor(options?.limit ?? defaults.limit));
  const windowMs = Math.max(1_000, Math.floor(options?.windowMs ?? defaults.windowMs));
  const maxKeys = Math.max(
    1,
    Math.floor(options?.maxKeys ?? defaults.maxKeys ?? envPositiveInt('RATE_LIMIT_MAX_KEYS', DEFAULT_RATE_LIMIT_MAX_KEYS)),
  );
  const nowMs = options?.nowMs ?? Date.now();
  return { limit, windowMs, maxKeys, nowMs };
}

function pruneWindow(timestamps: number[] | undefined, nowMs: number, windowMs: number): number[] {
  if (!timestamps?.length) return [];
  const cutoff = nowMs - windowMs;
  let firstValid = 0;
  while (firstValid < timestamps.length && timestamps[firstValid]! <= cutoff) {
    firstValid += 1;
  }
  return firstValid === 0 ? timestamps.slice() : timestamps.slice(firstValid);
}

function evictLeastRecentlyUsed(store: Map<string, number[]>, maxKeys: number): void {
  while (store.size > maxKeys) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

export function checkRateLimit(
  bucket: RateLimitBucket | (string & {}),
  key: string,
  options?: RateLimitOptions,
): RateLimitResult {
  const { limit, windowMs, maxKeys, nowMs } = resolveLimitParams(bucket, options);
  if (process.env['DISABLE_RATE_LIMIT'] === '1') {
    return { allowed: true, remaining: limit, limit, retryAfterSec: 0 };
  }

  const store = getBucketStore(bucket);
  const normKey = normalizeKey(key);
  const recent = pruneWindow(store.get(normKey), nowMs, windowMs);

  // 刷新 LRU 位置：无论放行还是拒绝，当前活跃键都移到 Map 尾部，避免被洪泛新键挤出从而绕过限流。
  if (store.has(normKey)) {
    store.delete(normKey);
  }

  if (recent.length >= limit) {
    store.set(normKey, recent);
    evictLeastRecentlyUsed(store, maxKeys);
    const oldestHit = recent[0] ?? nowMs;
    const retryMs = Math.max(1_000, windowMs - (nowMs - oldestHit));
    return {
      allowed: false,
      remaining: 0,
      limit,
      retryAfterSec: Math.max(1, Math.ceil(retryMs / 1_000)),
    };
  }

  recent.push(nowMs);
  store.set(normKey, recent);
  evictLeastRecentlyUsed(store, maxKeys);

  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    limit,
    retryAfterSec: 0,
  };
}

/** 只读探测某个键当前是否已触顶（不计入新命中），用于在鉴权/查库前直接挡掉已被拉黑的洪泛源。 */
export function isRateLimited(
  bucket: RateLimitBucket | (string & {}),
  key: string,
  options?: RateLimitOptions,
): { limited: boolean; retryAfterSec: number } {
  const { limit, windowMs, nowMs } = resolveLimitParams(bucket, options);
  if (process.env['DISABLE_RATE_LIMIT'] === '1') {
    return { limited: false, retryAfterSec: 0 };
  }
  const store = buckets.get(bucket);
  if (!store) return { limited: false, retryAfterSec: 0 };
  const normKey = normalizeKey(key);
  const recent = pruneWindow(store.get(normKey), nowMs, windowMs);
  if (recent.length < limit) {
    return { limited: false, retryAfterSec: 0 };
  }
  const oldestHit = recent[0] ?? nowMs;
  const retryMs = Math.max(1_000, windowMs - (nowMs - oldestHit));
  return { limited: true, retryAfterSec: Math.max(1, Math.ceil(retryMs / 1_000)) };
}

export function resetRateLimitsForTest(): void {
  buckets.clear();
}

export function getRateLimitBucketSizeForTest(bucket: string): number {
  return buckets.get(bucket)?.size ?? 0;
}

export function rateLimitResponse(
  retryAfterSec: number,
  message = '请求过于频繁，请稍后再试',
  extraHeaders?: Record<string, string>,
): Response {
  const retry = String(Math.max(1, Math.ceil(retryAfterSec || 1)));
  return Response.json(
    { error: message },
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': retry,
        ...(extraHeaders ?? {}),
      },
    },
  );
}

export function drainResponse(retryAfterSec = 5): Response {
  const retry = String(Math.max(1, Math.ceil(retryAfterSec)));
  return Response.json(
    { error: '服务正在发版切换，请几秒后重试', draining: true },
    {
      status: 503,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': retry,
      },
    },
  );
}

export function clientIpFromRequest(request: Request): string {
  const raw =
    request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]
    || request.headers.get('x-real-ip')
    || 'local';
  const clean = raw.trim().slice(0, 64);
  return clean || 'local';
}

export class PayloadTooLargeError extends Error {
  readonly status = 413;
  readonly maxBytes: number;

  constructor(maxBytes: number, message?: string) {
    const label = maxBytes >= 1024 * 1024 ? `${(maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB` : `${Math.max(1, Math.round(maxBytes / 1024))} KB`;
    super(message ?? `请求体超过大小限制（上限 ${label}）`);
    this.name = 'PayloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export class InvalidJsonError extends Error {
  readonly status = 400;

  constructor(message = '请求体不是合法的 JSON') {
    super(message);
    this.name = 'InvalidJsonError';
  }
}

function checkContentLengthHeader(request: Request, maxBytes: number): void {
  const raw = request.headers.get('content-length');
  if (!raw) return;
  const declared = Number(raw.trim());
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
}

/** 按字节上限流式读取请求体；只要累计字节超过 maxBytes 立即取消读取并抛出 PayloadTooLargeError（413）。 */
export async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const cap = Math.max(1, Math.floor(maxBytes));
  checkContentLengthHeader(request, cap);

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > cap) throw new PayloadTooLargeError(cap);
    return buf;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(cap);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const bytes = await readBoundedBytes(request, maxBytes);
  return new TextDecoder('utf-8').decode(bytes);
}

export async function readBoundedJson<T = unknown>(request: Request, maxBytes: number): Promise<T> {
  const text = await readBoundedText(request, maxBytes);
  if (!text.trim()) {
    throw new InvalidJsonError('请求体不能为空');
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new InvalidJsonError();
  }
}

export const MAX_MCP_BODY_BYTES = 8 * 1024 * 1024;

/** /mcp 路由由 @lovable.dev/mcp-js 自动生成，统一在全局请求中间件调用本守卫做限流与包体上限拦截。 */
export function guardMcpRequest(request: Request): Response | null {
  const url = new URL(request.url);
  if (url.pathname !== '/mcp' || request.method === 'OPTIONS') return null;
  const rl = checkRateLimit('mcp', clientIpFromRequest(request));
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSec, 'MCP 请求过于频繁，请稍后再试', {
      'Access-Control-Allow-Origin': '*',
    });
  }
  const rawLen = request.headers.get('content-length');
  if (rawLen) {
    const declared = Number(rawLen.trim());
    if (Number.isFinite(declared) && declared > MAX_MCP_BODY_BYTES) {
      return Response.json(
        { error: 'MCP 请求体超过大小限制（上限 8 MB）' },
        {
          status: 413,
          headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
        },
      );
    }
  }
  return null;
}
