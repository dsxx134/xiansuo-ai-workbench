// Wave 2 / P1-A 安全加固测试：
// 覆盖滑动窗口 + LRU 限流、有界 JSON 流式读取（413）、生产 X-Forwarded-Host 防伪造、
// wechat Origin CSRF 防护、oauth-callback HTML 转义防 XSS、发版排空 503、OAuth/MCP/Telemetry/AI/Bridge 限流与 AsyncLocalStorage reqId 日志串联。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  session: { data: {} as { userId?: unknown; v?: number }, update: vi.fn(), clear: vi.fn() },
  poolQuery: vi.fn(),
  useSession: vi.fn(),
  selfDb: vi.fn((userId: string) => ({ forUser: userId })),
  completeOAuthMock: vi.fn(),
  currentRequest: null as Request | null,
  publicOrigin: '',
}));
mockState.useSession.mockImplementation(async (_config: unknown) => mockState.session);

const { session, poolQuery, useSession, selfDb, completeOAuthMock } = mockState;

vi.mock('@tanstack/react-start/server', () => ({
  useSession: (c: unknown) => mockState.useSession(c),
  getRequest: () => {
    if (!mockState.currentRequest) throw new Error('no request');
    return mockState.currentRequest;
  },
}));

vi.mock('@/lib/selfhost-db.server', () => ({
  selfDb: (id: string) => mockState.selfDb(id),
  pool: () => ({ query: (...a: unknown[]) => mockState.poolQuery(...a) }),
}));

vi.mock('@/lib/local-cloud-sync.server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/local-cloud-sync.server')>();
  return {
    ...actual,
    completeLocalCloudSyncOAuth: (...args: unknown[]) => mockState.completeOAuthMock(...args),
  };
});

vi.mock('@/lib/hosting', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/hosting')>();
  return {
    ...actual,
    get PUBLIC_ORIGIN() {
      return mockState.publicOrigin;
    },
  };
});

import {
  InvalidJsonError,
  PayloadTooLargeError,
  checkRateLimit,
  getRateLimitBucketSizeForTest,
  guardMcpRequest,
  rateLimitResponse,
  readBoundedJson,
  resetRateLimitsForTest,
} from '@/lib/rate-limit.server';
import { isPreviewRequest, resolveCaller, signPreviewToken } from '@/lib/caller.server';
import { getLogContext, log, runWithLogContext, setLogContextUser } from '@/lib/log.server';
import { beginDrain, resetDrainForTest } from '@/lib/runtime-drain.server';
import {
  assistantResponse,
  draftPlaybookResponse,
  learnPreferencesResponse,
  reviseResponse,
  runStepResponse,
  summarizePreferencesResponse,
  tuneResponse,
  understandResponse,
} from '@/lib/workbench-ai.server';
import { handleBridgeComplete, handleBridgePoll } from '@/lib/bridge-dispatch.server';
import { decodeSyncRequestJson } from '@/lib/workspace-bundle.server';
import { oauthEnabled, registerResponse, tokenResponse } from '@/cloud/oauth-server.server';
import { Route as OAuthCallbackRoute, escapeHtml } from '@/routes/api/sync/oauth-callback';
import { Route as TelemetryRoute } from '@/routes/api/public/telemetry';

const ORIG_ENV = {
  AUTH_MODE: process.env['AUTH_MODE'],
  SESSION_SECRET: process.env['SESSION_SECRET'],
  VITE_PUBLIC_URL: process.env['VITE_PUBLIC_URL'],
  ALLOW_PREVIEW_FORWARDED_HOST: process.env['ALLOW_PREVIEW_FORWARDED_HOST'],
  DISABLE_RATE_LIMIT: process.env['DISABLE_RATE_LIMIT'],
  RATE_LIMIT_LLM_PER_MIN: process.env['RATE_LIMIT_LLM_PER_MIN'],
  RATE_LIMIT_MCP_PER_MIN: process.env['RATE_LIMIT_MCP_PER_MIN'],
  RATE_LIMIT_OAUTH_PER_MIN: process.env['RATE_LIMIT_OAUTH_PER_MIN'],
  RATE_LIMIT_TELEMETRY_PER_HOUR: process.env['RATE_LIMIT_TELEMETRY_PER_HOUR'],
};

function restoreEnv() {
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  resetDrainForTest();
  mockState.currentRequest = null;
  mockState.publicOrigin = '';
  useSession.mockImplementation(async (_config: unknown) => session);
  session.data = {};
  poolQuery.mockResolvedValue({ rows: [{ session_version: 1 }] });
  process.env['SESSION_SECRET'] = 's'.repeat(32);
  process.env['AUTH_MODE'] = 'wechat';
  delete process.env['VITE_PUBLIC_URL'];
  delete process.env['ALLOW_PREVIEW_FORWARDED_HOST'];
  delete process.env['DISABLE_RATE_LIMIT'];
  delete process.env['RATE_LIMIT_LLM_PER_MIN'];
  delete process.env['RATE_LIMIT_MCP_PER_MIN'];
  delete process.env['RATE_LIMIT_OAUTH_PER_MIN'];
  delete process.env['RATE_LIMIT_TELEMETRY_PER_HOUR'];
});

afterEach(() => {
  resetRateLimitsForTest();
  resetDrainForTest();
  restoreEnv();
});

describe('有界 LRU 滑动窗口限流器（src/lib/rate-limit.server.ts）', () => {
  it('滑动窗口内严格按上限放行/拒绝，窗口滑过后自动恢复', () => {
    const t0 = 1_700_000_000_000;
    const opts = { limit: 3, windowMs: 10_000 };

    expect(checkRateLimit('test-win', 'u1', { ...opts, nowMs: t0 })).toMatchObject({ allowed: true, remaining: 2 });
    expect(checkRateLimit('test-win', 'u1', { ...opts, nowMs: t0 + 1000 })).toMatchObject({ allowed: true, remaining: 1 });
    expect(checkRateLimit('test-win', 'u1', { ...opts, nowMs: t0 + 2000 })).toMatchObject({ allowed: true, remaining: 0 });

    const blocked = checkRateLimit('test-win', 'u1', { ...opts, nowMs: t0 + 3000 });
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSec).toBe(7);

    // 窗口滑过 t0 + 10_000 后，最早的命中过期，重新放行
    const recovered = checkRateLimit('test-win', 'u1', { ...opts, nowMs: t0 + 10_001 });
    expect(recovered.allowed).toBe(true);
  });

  it('超过 maxKeys 时仅按 LRU 淘汰最久未活跃键，绝不全量清空绕过限流', () => {
    const t0 = 1_700_000_000_000;
    const opts = { limit: 2, windowMs: 60_000, maxKeys: 3, nowMs: t0 };

    // attacker 耗尽配额
    expect(checkRateLimit('lru', 'attacker', opts).allowed).toBe(true);
    expect(checkRateLimit('lru', 'attacker', opts).allowed).toBe(true);
    expect(checkRateLimit('lru', 'attacker', opts).allowed).toBe(false);

    // 写入 2 个普通键（共 3 个键，未超 maxKeys=3）
    expect(checkRateLimit('lru', 'idle-1', opts).allowed).toBe(true);
    expect(checkRateLimit('lru', 'idle-2', opts).allowed).toBe(true);
    expect(getRateLimitBucketSizeForTest('lru')).toBe(3);

    // attacker 再次尝试（即使被拒也会刷新其 MRU 位置，防止被洪泛新键挤出）
    expect(checkRateLimit('lru', 'attacker', opts).allowed).toBe(false);

    // 洪泛新键 flood-1：仅淘汰最旧的 idle-1，attacker 仍被锁住！
    expect(checkRateLimit('lru', 'flood-1', opts).allowed).toBe(true);
    expect(getRateLimitBucketSizeForTest('lru')).toBe(3);
    expect(checkRateLimit('lru', 'attacker', opts).allowed).toBe(false);

    // 再洪泛新键 flood-2：淘汰 idle-2，attacker 依然被锁住！
    expect(checkRateLimit('lru', 'flood-2', opts).allowed).toBe(true);
    expect(getRateLimitBucketSizeForTest('lru')).toBe(3);
    expect(checkRateLimit('lru', 'attacker', opts).allowed).toBe(false);
  });

  it('rateLimitResponse 返回 HTTP 429、Retry-After 与 JSON { error }；仅 DISABLE_RATE_LIMIT=1 时旁路', async () => {
    const res = rateLimitResponse(12, '慢点发');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('12');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: '慢点发' });

    process.env['DISABLE_RATE_LIMIT'] = '1';
    for (let i = 0; i < 10; i += 1) {
      expect(checkRateLimit('bypass', 'u1', { limit: 1, windowMs: 60_000 }).allowed).toBe(true);
    }
  });
});

describe('有界流式 JSON 读取与同步请求体上限（413 / 400）', () => {
  it('readBoundedJson 正常解析范围内 JSON，超字节流式拦截抛出 PayloadTooLargeError (413)', async () => {
    const okReq = new Request('https://work.xiansuoai.com/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(await readBoundedJson(okReq, 1024)).toEqual({ hello: 'world' });

    // 流式分块无 Content-Length 头，在 JSON.parse 之前拦截超限负载
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode('x'.repeat(600));
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const streamReq = new Request('https://work.xiansuoai.com/api/test', {
      method: 'POST',
      body: bigStream,
      duplex: 'half',
    } as RequestInit);
    await expect(readBoundedJson(streamReq, 1000)).rejects.toThrow(PayloadTooLargeError);

    // Content-Length 直接超限时零读取快返 413
    const clReq = new Request('https://work.xiansuoai.com/api/test', {
      method: 'POST',
      headers: { 'Content-Length': String(2048) },
      body: '{}',
    });
    await expect(readBoundedJson(clReq, 1024)).rejects.toThrow(PayloadTooLargeError);

    // 畸形 JSON 抛出 InvalidJsonError (400)
    const badJsonReq = new Request('https://work.xiansuoai.com/api/test', {
      method: 'POST',
      body: '{not-json',
    });
    await expect(readBoundedJson(badJsonReq, 1024)).rejects.toThrow(InvalidJsonError);
  });

  it('decodeSyncRequestJson 对非 gzip 普通 JSON 同样强制 30 MB 上限', async () => {
    const over30MbHeaderReq = new Request('https://work.xiansuoai.com/api/sync/bundle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(31 * 1024 * 1024) },
      body: '{}',
    });
    await expect(decodeSyncRequestJson(over30MbHeaderReq)).rejects.toThrow(PayloadTooLargeError);

    const overCustomCap = new Request('https://work.xiansuoai.com/api/sync/bundle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: 'a'.repeat(2048) }),
    });
    await expect(decodeSyncRequestJson(overCustomCap, { maxBytes: 1024 })).rejects.toThrow(PayloadTooLargeError);
  });
});

describe('认证与 CSRF 加固（src/lib/caller.server.ts）', () => {
  it('生产环境下伪造 X-Forwarded-Host: x.lovable.app 绝不启用预览模式或 x-xiansuo-session', async () => {
    process.env['VITE_PUBLIC_URL'] = 'https://work.xiansuoai.com';
    const validToken = await signPreviewToken('acc-1', 1);

    // 1. 生产域名 + 伪造 X-Forwarded-Host -> 必须拒绝
    const spoofedProd = new Request('https://work.xiansuoai.com/_serverFn/work', {
      headers: {
        host: 'work.xiansuoai.com',
        'x-forwarded-host': 'x.lovable.app',
        'x-xiansuo-session': validToken,
      },
    });
    expect(isPreviewRequest(spoofedProd)).toBe(false);
    expect(await resolveCaller(spoofedProd)).toBeNull();

    // 2. 生产服务器反代回环地址 + 伪造 X-Forwarded-Host -> 必须拒绝
    const spoofedLoopbackOnProd = new Request('http://127.0.0.1:3300/_serverFn/work', {
      headers: {
        host: '127.0.0.1:3300',
        'x-forwarded-host': 'x.lovable.app',
        'x-xiansuo-session': validToken,
      },
    });
    expect(isPreviewRequest(spoofedLoopbackOnProd)).toBe(false);
    expect(await resolveCaller(spoofedLoopbackOnProd)).toBeNull();

    // 3. 即使未设 VITE_PUBLIC_URL，直接访问正式域名时伪造 X-Forwarded-Host 依然拒绝
    delete process.env['VITE_PUBLIC_URL'];
    expect(isPreviewRequest(spoofedProd)).toBe(false);
    expect(await resolveCaller(spoofedProd)).toBeNull();

    // 4. 仅显式配置 ALLOW_PREVIEW_FORWARDED_HOST=1 时才信任 x-forwarded-host
    process.env['VITE_PUBLIC_URL'] = 'https://work.xiansuoai.com';
    process.env['ALLOW_PREVIEW_FORWARDED_HOST'] = '1';
    expect(isPreviewRequest(spoofedLoopbackOnProd)).toBe(true);
  });

  it('wechat 模式拦截不匹配 Origin 的跨源/降级/null 请求，放行同源与配置公网源', async () => {
    session.data = { userId: 'acc-1', v: 1 };
    process.env['VITE_PUBLIC_URL'] = 'https://work.xiansuoai.com';

    // 同源 Origin -> 放行
    const sameOrigin = new Request('https://work.xiansuoai.com/api/run-step', {
      method: 'POST',
      headers: { cookie: 'xiansuo-work=sealed', origin: 'https://work.xiansuoai.com' },
    });
    expect((await resolveCaller(sameOrigin))?.userId).toBe('acc-1');

    // 反代本地回环 + 匹配 VITE_PUBLIC_URL Origin -> 放行
    const proxiedSameOrigin = new Request('http://127.0.0.1:3300/api/run-step', {
      method: 'POST',
      headers: {
        cookie: 'xiansuo-work=sealed',
        host: 'work.xiansuoai.com',
        'x-forwarded-proto': 'https',
        origin: 'https://work.xiansuoai.com',
      },
    });
    expect((await resolveCaller(proxiedSameOrigin))?.userId).toBe('acc-1');

    // 不匹配 Origin（即使 sec-fetch-site 为 same-site 或缺失）-> 拒绝
    const evilOrigin = new Request('https://work.xiansuoai.com/api/run-step', {
      method: 'POST',
      headers: {
        cookie: 'xiansuo-work=sealed',
        'sec-fetch-site': 'same-site',
        origin: 'https://evil.xiansuoai.com',
      },
    });
    expect(await resolveCaller(evilOrigin)).toBeNull();

    // Origin: null -> 拒绝
    const nullOrigin = new Request('https://work.xiansuoai.com/api/run-step', {
      method: 'POST',
      headers: { cookie: 'xiansuo-work=sealed', origin: 'null' },
    });
    expect(await resolveCaller(nullOrigin)).toBeNull();

    // 协议降级 Origin (http vs https) -> 拒绝
    const downgradeOrigin = new Request('https://work.xiansuoai.com/api/run-step', {
      method: 'POST',
      headers: {
        cookie: 'xiansuo-work=sealed',
        'x-forwarded-proto': 'http',
        origin: 'http://work.xiansuoai.com',
      },
    });
    expect(await resolveCaller(downgradeOrigin)).toBeNull();
  });
});

describe('本机回环 oauth-callback HTML 转义防反射型 XSS', () => {
  it('对 e.message 与 res.cloudUrl 中的 <script>alert(1)</script> 进行严格 HTML 转义', async () => {
    expect(escapeHtml(`<script>alert("1"&'2')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;1&quot;&amp;&#39;2&#39;)&lt;/script&gt;',
    );

    process.env['AUTH_MODE'] = 'local';
    const getHandler = (OAuthCallbackRoute.options.server as unknown as {
      handlers: { GET: (ctx: { request: Request }) => Promise<Response> };
    }).handlers.GET;

    // 异常路径注入 XSS
    completeOAuthMock.mockRejectedValueOnce(new Error('bad <script>alert(1)</script>'));
    const errRes = await getHandler({
      request: new Request('http://localhost:3300/api/sync/oauth-callback?code=c1&state=s1', {
        headers: { host: 'localhost:3300' },
      }),
    });
    expect(errRes.status).toBe(400);
    const errHtml = await errRes.text();
    expect(errHtml).not.toContain('<script>alert(1)</script>');
    expect(errHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    // 成功路径 cloudUrl 注入 XSS
    completeOAuthMock.mockResolvedValueOnce({ cloudUrl: 'https://evil.test/"<script>alert(1)</script>' });
    const okRes = await getHandler({
      request: new Request('http://127.0.0.1:3300/api/sync/oauth-callback?code=c2&state=s2', {
        headers: { host: '127.0.0.1:3300' },
      }),
    });
    expect(okRes.status).toBe(200);
    const okHtml = await okRes.text();
    expect(okHtml).not.toContain('<script>alert(1)</script>');
    expect(okHtml).toContain('&quot;&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('发版排空 503 与接口限流 / 413 接线验证', () => {
  it('isDraining() 开启时全部 8 个 AI 路由与 /api/bridge/poll 统一返回 503 + Retry-After: 5', async () => {
    beginDrain();
    const makePost = (path: string) =>
      new Request(`https://work.xiansuoai.com${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });

    const aiResponses = await Promise.all([
      understandResponse(makePost('/api/understand')),
      runStepResponse(makePost('/api/run-step')),
      draftPlaybookResponse(makePost('/api/draft-playbook')),
      reviseResponse(makePost('/api/revise')),
      assistantResponse(makePost('/api/assistant')),
      summarizePreferencesResponse(makePost('/api/summarize-preferences')),
      learnPreferencesResponse(makePost('/api/learn-preferences')),
      tuneResponse(makePost('/api/tune')),
    ]);

    for (const res of aiResponses) {
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.json()).toMatchObject({ draining: true });
    }

    const pollRes = await handleBridgePoll(new Request('https://work.xiansuoai.com/api/bridge/poll?wait=0'));
    expect(pollRes.status).toBe(503);
    expect(pollRes.headers.get('retry-after')).toBe('5');
  });

  it('AI 路由拦截超大请求体 (413) 与超频调用 (429)', async () => {
    session.data = { userId: 'acc-ai', v: 1 };
    process.env['RATE_LIMIT_LLM_PER_MIN'] = '2';

    const makeReq = (headers: Record<string, string> = {}, body = '{}') =>
      new Request('https://work.xiansuoai.com/api/draft-playbook', {
        method: 'POST',
        headers: { cookie: 'xiansuo-work=sealed', 'Content-Type': 'application/json', ...headers },
        body,
      });

    // 超 8MB 直接 413
    const tooLarge = await draftPlaybookResponse(makeReq({ 'Content-Length': String(9 * 1024 * 1024) }));
    expect(tooLarge.status).toBe(413);

    // 第 2 次进入业务校验（400），第 3 次触发 llm 限流返回 429 + Retry-After
    const second = await draftPlaybookResponse(makeReq());
    expect(second.status).toBe(400);
    const third = await draftPlaybookResponse(makeReq());
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBeTruthy();
  });

  it('OAuth /oauth/register 与 /oauth/token 按单 IP 限流，不互相 DoS', async () => {
    mockState.publicOrigin = 'https://work.xiansuoai.com';
    process.env['AUTH_MODE'] = 'wechat';
    process.env['RATE_LIMIT_OAUTH_PER_MIN'] = '2';
    // 开源导出版使用公共 stub（oauthEnabled() 恒为 false），仅在云端完整版执行此用例。
    if (!oauthEnabled()) return;

    const regReq = (ip: string) =>
      new Request('https://work.xiansuoai.com/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify({ redirect_uris: ['https://evil.example/cb#bad'] }),
      });

    // IP A 消耗 2 次配额（格式错返回 400），第 3 次（含 /oauth/token）触发 429
    expect((await registerResponse(regReq('198.51.100.1'))).status).toBe(400);
    expect((await registerResponse(regReq('198.51.100.1'))).status).toBe(400);
    const blockedA = await tokenResponse(
      new Request('https://work.xiansuoai.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.1' },
        body: '{}',
      }),
    );
    expect(blockedA.status).toBe(429);
    expect(blockedA.headers.get('retry-after')).toBeTruthy();

    // 另一独立 IP B 完全不受 IP A 影响，不会全站 DoS
    const okB = await registerResponse(regReq('198.51.100.2'));
    expect(okB.status).toBe(400);
  });

  it('/api/public/telemetry 拦截 >512KB 请求体 (413) 与超频心跳 (429)', async () => {
    process.env['RATE_LIMIT_TELEMETRY_PER_HOUR'] = '2';
    const postTelemetry = (TelemetryRoute.options.server as unknown as {
      handlers: { POST: (ctx: { request: Request }) => Promise<Response> };
    }).handlers.POST;

    const tooBig = await postTelemetry({
      request: new Request('https://work.xiansuoai.com/api/public/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10', 'Content-Length': String(600 * 1024) },
        body: '{}',
      }),
    });
    expect(tooBig.status).toBe(413);

    const bad2 = await postTelemetry({
      request: new Request('https://work.xiansuoai.com/api/public/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: '{}',
      }),
    });
    expect(bad2.status).toBe(400);

    const limited3 = await postTelemetry({
      request: new Request('https://work.xiansuoai.com/api/public/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: '{}',
      }),
    });
    expect(limited3.status).toBe(429);
    expect(limited3.headers.get('retry-after')).toBeTruthy();
  });

  it('/mcp 与 /api/bridge/complete 均按配额限流返回 429 + Retry-After', async () => {
    process.env['RATE_LIMIT_MCP_PER_MIN'] = '1';

    // 第 1 次消耗配额（超 8MB 直接 413），第 2 次返回 429
    const r1 = guardMcpRequest(
      new Request('https://work.xiansuoai.com/mcp', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.88', 'Content-Length': String(9 * 1024 * 1024) },
        body: '{}',
      }),
    );
    expect(r1?.status).toBe(413);

    const r2 = guardMcpRequest(
      new Request('https://work.xiansuoai.com/mcp', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.88' },
        body: '{}',
      }),
    );
    expect(r2?.status).toBe(429);
    expect(r2?.headers.get('retry-after')).toBeTruthy();

    // Bridge 未认证洪泛也会按 IP 触发 429
    const bridgeReq = () =>
      new Request('https://work.xiansuoai.com/api/bridge/complete', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.99' },
        body: '{}',
      });
    // 用较低限额：先打满 ip:203.0.113.99 的 bridge 桶（直接走 checkRateLimit 预热 300 次）
    for (let i = 0; i < 300; i += 1) {
      checkRateLimit('bridge', 'ip:203.0.113.99');
    }
    const bridgeBlocked = await handleBridgeComplete(bridgeReq());
    expect(bridgeBlocked.status).toBe(429);
    expect(bridgeBlocked.headers.get('retry-after')).toBeTruthy();
  });
});

describe('AsyncLocalStorage 日志 reqId / userId 自动串联（src/lib/log.server.ts）', () => {
  it('同一请求异步链路自动携带 reqId 与 resolveCaller 后的 userId，并发请求互不污染', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      session.data = { userId: 'acc-log-1', v: 1 };

      await Promise.all([
        runWithLogContext({ reqId: 'req-alpha' }, async () => {
          expect(getLogContext()?.reqId).toBe('req-alpha');
          log('error', 'db.failed', { errorCode: '57P01' });
          await resolveCaller(
            new Request('https://work.xiansuoai.com/api/understand', {
              headers: { cookie: 'xiansuo-work=sealed' },
            }),
          );
          await Promise.resolve();
          log('error', 'model.failed', { status: 502 });
        }),
        runWithLogContext({ reqId: 'req-beta' }, async () => {
          setLogContextUser('acc-log-2');
          await new Promise((r) => setTimeout(r, 5));
          log('info', 'downstream.ok', { ok: true });
        }),
      ]);

      // 上下文外不带 reqId / userId
      log('info', 'outside.event', { ok: true });

      const errRecords = errSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      const infoRecords = logSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

      const dbFailed = errRecords.find((r) => r['event'] === 'db.failed');
      const modelFailed = errRecords.find((r) => r['event'] === 'model.failed');
      const betaEvent = infoRecords.find((r) => r['event'] === 'downstream.ok');
      const outsideEvent = infoRecords.find((r) => r['event'] === 'outside.event');

      expect(dbFailed).toMatchObject({ reqId: 'req-alpha', errorCode: '57P01' });
      expect(dbFailed?.['userId']).toBeUndefined();
      expect(modelFailed).toMatchObject({ reqId: 'req-alpha', userId: 'acc-log-1', status: 502 });
      expect(betaEvent).toMatchObject({ reqId: 'req-beta', userId: 'acc-log-2', ok: true });
      expect(outsideEvent?.['reqId']).toBeUndefined();
      expect(outsideEvent?.['userId']).toBeUndefined();
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
