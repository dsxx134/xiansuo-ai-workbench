import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ALERT_COOLDOWN_MS,
  MAX_LATENCY_SAMPLES,
  buildOpsAlertPayload,
  getMetricsSnapshot,
  isFeishuWebhookUrl,
  recordMetricEvent,
  resetMetricsForTest,
  sanitizeAlertText,
  sendOpsAlert,
} from '@/lib/observability.server';
import { beginDrain, resetDrainForTest, trackInFlight } from '@/lib/runtime-drain.server';

const mockPoolQuery = vi.fn<() => Promise<{ rows: unknown[] }>>();

vi.mock('@/lib/selfhost-db.server', () => ({
  pool: () => ({ query: mockPoolQuery }),
}));

import { Route as HealthRoute } from '@/routes/api/public/health';
import { Route as MetricsRoute } from '@/routes/api/internal/metrics';

type GetHandler = (ctx: { request: Request }) => Promise<Response>;

function extractGetHandler(route: { options: { server?: { handlers?: unknown } } }): GetHandler {
  const handlers = route.options.server?.handlers as { GET?: GetHandler } | undefined;
  if (!handlers?.GET) throw new Error('GET handler not registered on route');
  return handlers.GET;
}

const originalEnv = {
  AUTH_MODE: process.env['AUTH_MODE'],
  ALERT_WEBHOOK_URL: process.env['ALERT_WEBHOOK_URL'],
  INTERNAL_DRAIN_SECRET: process.env['INTERNAL_DRAIN_SECRET'],
  DRAIN_SECRET: process.env['DRAIN_SECRET'],
  LOCAL_ALLOWED_HOSTS: process.env['LOCAL_ALLOWED_HOSTS'],
};

function restoreEnvKey(key: keyof typeof originalEnv): void {
  const val = originalEnv[key];
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
}

beforeEach(() => {
  resetMetricsForTest(1_700_000_000_000);
  resetDrainForTest();
  mockPoolQuery.mockReset();
  delete process.env['ALERT_WEBHOOK_URL'];
  delete process.env['INTERNAL_DRAIN_SECRET'];
  delete process.env['DRAIN_SECRET'];
  delete process.env['LOCAL_ALLOWED_HOSTS'];
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMetricsForTest();
  resetDrainForTest();
  restoreEnvKey('AUTH_MODE');
  restoreEnvKey('ALERT_WEBHOOK_URL');
  restoreEnvKey('INTERNAL_DRAIN_SECRET');
  restoreEnvKey('DRAIN_SECRET');
  restoreEnvKey('LOCAL_ALLOWED_HOSTS');
});

describe('observability.server.ts 指标注册表', () => {
  it('准确计算滚动延迟分位数（p50 / p95 / max）并按 200 样本上限淘汰旧样本', () => {
    const empty = getMetricsSnapshot(1_700_000_010_000);
    expect(empty.uptimeSec).toBe(10);
    expect(empty.latency).toEqual({
      count: 0,
      maxSamples: MAX_LATENCY_SAMPLES,
      p50Ms: 0,
      p95Ms: 0,
      maxMs: 0,
    });

    for (let i = 1; i <= 100; i += 1) {
      recordMetricEvent('http', { status: 200, ms: i, route: '/api/tasks' });
    }
    // 非法延迟值会被安全忽略
    recordMetricEvent('http', { status: 200, ms: -5 });
    recordMetricEvent('http', { status: 200, ms: Number.NaN });

    const snap100 = getMetricsSnapshot(1_700_000_020_000);
    expect(snap100.latency.count).toBe(100);
    expect(snap100.latency.p50Ms).toBe(50);
    expect(snap100.latency.p95Ms).toBe(95);
    expect(snap100.latency.maxMs).toBe(100);

    // 先灌入 200 个高延迟尖刺，再覆盖 200 个新低延迟样本，验证环形缓冲彻底淘汰旧尖刺
    resetMetricsForTest(1_700_000_000_000);
    for (let i = 0; i < MAX_LATENCY_SAMPLES; i += 1) {
      recordMetricEvent('http', { status: 200, ms: 9000 });
    }
    for (let i = 1; i <= MAX_LATENCY_SAMPLES; i += 1) {
      recordMetricEvent('http', { status: 200, ms: i });
    }
    const snapRolled = getMetricsSnapshot(1_700_000_030_000);
    expect(snapRolled.latency.count).toBe(MAX_LATENCY_SAMPLES);
    expect(snapRolled.latency.p50Ms).toBe(100);
    expect(snapRolled.latency.p95Ms).toBe(190);
    expect(snapRolled.latency.maxMs).toBe(200);
  });

  it('统计 HTTP 状态分段、AI 各类结果、DB 错误与实时排空/在途状态', async () => {
    recordMetricEvent('http', { status: 200, ms: 12 });
    recordMetricEvent('http', { status: 204, ms: 15 });
    recordMetricEvent('http', { status: 400, ms: 8 });
    recordMetricEvent('http', { status: 404, ms: 9 });
    recordMetricEvent('http', { status: 500, ms: 40 });
    recordMetricEvent('http', { status: 503, ms: 50 });

    recordMetricEvent('ai_ok', { ms: 320 });
    recordMetricEvent('ai_ok', { ms: 280 });
    recordMetricEvent('ai_fail', { error: 'UPSTREAM_502' });
    recordMetricEvent('ai_timeout', { ms: 30_000 });
    recordMetricEvent('ai_quota_blocked');
    recordMetricEvent('db_error', { route: '/api/public/health', error: 'ECONNREFUSED' });
    recordMetricEvent('db_error', { route: '/api/tasks', error: 'ETIMEDOUT' });

    beginDrain();
    let snapDuringWork = getMetricsSnapshot(1_700_000_045_000);
    await trackInFlight('run-step:test', async () => {
      snapDuringWork = getMetricsSnapshot(1_700_000_045_000);
    });

    expect(snapDuringWork.startedAt).toBe(new Date(1_700_000_000_000).toISOString());
    expect(snapDuringWork.uptimeSec).toBe(45);
    expect(snapDuringWork.draining).toBe(true);
    expect(snapDuringWork.inFlight).toBe(1);
    expect(snapDuringWork.requests).toEqual({ total: 6, '2xx': 2, '4xx': 2, '5xx': 2 });
    expect(snapDuringWork.ai).toEqual({ ok: 2, fail: 1, timeout: 1, quotaBlocked: 1 });
    expect(snapDuringWork.db).toEqual({ errors: 2 });

    const snapAfterWork = getMetricsSnapshot(1_700_000_046_000);
    expect(snapAfterWork.inFlight).toBe(0);
    expect(snapAfterWork.draining).toBe(true);
  });
});

describe('observability.server.ts 运维告警（格式、脱敏与冷却去重）', () => {
  it('区分飞书 Webhook 与通用 Webhook 载荷，且严格脱敏密钥/连接串', () => {
    expect(isFeishuWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc')).toBe(true);
    expect(isFeishuWebhookUrl('https://open.larksuite.com/open-apis/bot/v2/hook/abc')).toBe(true);
    expect(isFeishuWebhookUrl('https://hooks.example.test/ops')).toBe(false);
    // 防止 query 参数伪装 feishu.cn
    expect(isFeishuWebhookUrl('https://hooks.example.test/ops?ref=feishu.cn')).toBe(false);

    const sanitized = sanitizeAlertText(
      'db=postgres://admin:supersecret@10.0.0.1:5432/work auth=Bearer tok_12345 key=sk-secret987654321 api_key=mysecret',
      500,
    );
    expect(sanitized).not.toContain('supersecret');
    expect(sanitized).not.toContain('tok_12345');
    expect(sanitized).not.toContain('sk-secret987654321');
    expect(sanitized).not.toContain('mysecret');
    expect(sanitized).toContain('[redacted-uri]');
    expect(sanitized).toContain('Bearer [redacted]');
    expect(sanitized).toContain('[redacted-key]');
    expect(sanitized).toContain('api_key=[redacted]');

    const ts = '2026-12-10T03:00:00.000Z';
    const feishuPayload = buildOpsAlertPayload(
      'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      'DB probe failed',
      'code=ECONNREFUSED',
      'critical',
      ts,
    );
    expect(feishuPayload).toEqual({
      msg_type: 'text',
      content: {
        text: `[CRITICAL] DB probe failed\ncode=ECONNREFUSED\nTime: ${ts}`,
      },
    });

    const genericPayload = buildOpsAlertPayload(
      'https://hooks.example.test/webhook',
      'DB probe failed',
      'code=ECONNREFUSED',
      'warn',
      ts,
    );
    expect(genericPayload).toEqual({
      title: 'DB probe failed',
      detail: 'code=ECONNREFUSED',
      ts,
      severity: 'warn',
    });
  });

  it('按 key 去重并在 15 分钟冷却期内抑制重复告警，冷却过期后恢复发送；网络失败永不抛错', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    // 未配置 ALERT_WEBHOOK_URL 时安全跳过
    const noHook = await sendOpsAlert('health.db_down', 'Down', 'detail', { fetchImpl: fakeFetch });
    expect(noHook).toEqual({ sent: false, reason: 'no_webhook' });
    expect(calls).toHaveLength(0);

    process.env['ALERT_WEBHOOK_URL'] = 'https://open.feishu.cn/open-apis/bot/v2/hook/test';
    const t0 = 1_700_000_000_000;

    // 第 1 次触发：正常发送飞书格式
    const r1 = await sendOpsAlert('health.db_down', 'DB Down', 'code=57P01', {
      nowMs: t0,
      fetchImpl: fakeFetch,
    });
    expect(r1).toEqual({ sent: true, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body['msg_type']).toBe('text');

    // 1 分钟后同 key：冷却期内被抑制
    const r2 = await sendOpsAlert('health.db_down', 'DB Down', 'code=57P01', {
      nowMs: t0 + 60_000,
      fetchImpl: fakeFetch,
    });
    expect(r2).toEqual({ sent: false, reason: 'cooldown' });
    expect(calls).toHaveLength(1);

    // 同时间不同 key：不受影响，正常发送
    const rOther = await sendOpsAlert('ai.circuit_open', 'AI Down', 'timeout', {
      nowMs: t0 + 60_000,
      severity: 'warn',
      fetchImpl: fakeFetch,
    });
    expect(rOther).toEqual({ sent: true, status: 200 });
    expect(calls).toHaveLength(2);

    // 15 分钟后同 key：冷却结束，再次发送
    const r3 = await sendOpsAlert('health.db_down', 'DB Still Down', 'code=57P01', {
      nowMs: t0 + DEFAULT_ALERT_COOLDOWN_MS,
      fetchImpl: fakeFetch,
    });
    expect(r3).toEqual({ sent: true, status: 200 });
    expect(calls).toHaveLength(3);

    // 网络异常绝不抛错
    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNRESET');
    };
    const rErr = await sendOpsAlert('net.err', 'Net fail', 'timeout', {
      nowMs: t0 + DEFAULT_ALERT_COOLDOWN_MS + 1000,
      webhookUrl: 'https://hooks.example.test/ops',
      fetchImpl: failingFetch,
    });
    expect(rErr).toEqual({ sent: false, reason: 'network_error' });

    const snap = getMetricsSnapshot();
    expect(snap.alerts).toEqual({ sent: 3, suppressed: 1, failed: 1 });
  });
});

describe('/api/public/health 与 /api/internal/metrics 路由行为', () => {
  it('/api/public/health 正常时返回 200 + dbMs/uptimeSec/draining=false；排空态立即返回 503', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    mockPoolQuery.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    const getHealth = extractGetHandler(HealthRoute);

    const resOk = await getHealth({ request: new Request('http://127.0.0.1:3000/api/public/health') });
    expect(resOk.status).toBe(200);
    const bodyOk = (await resOk.json()) as {
      ok: boolean;
      db: string;
      dbMs: number | null;
      draining: boolean;
      uptimeSec: number;
    };
    expect(bodyOk.ok).toBe(true);
    expect(bodyOk.db).toBe('ok');
    expect(typeof bodyOk.dbMs).toBe('number');
    expect(bodyOk.draining).toBe(false);
    expect(typeof bodyOk.uptimeSec).toBe('number');

    // 进入优雅排空态：立即返回 503，通知反代与巡检停止导入新流量
    beginDrain();
    const resDraining = await getHealth({ request: new Request('http://127.0.0.1:3000/api/public/health') });
    expect(resDraining.status).toBe(503);
    const bodyDraining = (await resDraining.json()) as { ok: boolean; draining: boolean; db: string };
    expect(bodyDraining.ok).toBe(false);
    expect(bodyDraining.draining).toBe(true);
    expect(bodyDraining.db).toBe('ok');
  });

  it('/api/public/health 在数据库探针失败时返回 503、累计 db_error 并触发限流运维告警', async () => {
    process.env['AUTH_MODE'] = 'wechat';
    process.env['ALERT_WEBHOOK_URL'] = 'https://hooks.example.test/health-alert';

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));
    mockPoolQuery.mockRejectedValue(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));

    const getHealth = extractGetHandler(HealthRoute);
    const res1 = await getHealth({ request: new Request('http://127.0.0.1:3000/api/public/health') });
    const res2 = await getHealth({ request: new Request('http://127.0.0.1:3000/api/public/health') });

    expect(res1.status).toBe(503);
    expect(res2.status).toBe(503);
    const body1 = (await res1.json()) as { ok: boolean; db: string; dbMs: number | null };
    expect(body1.ok).toBe(false);
    expect(body1.db).toBe('down');
    expect(typeof body1.dbMs).toBe('number');

    // 等待非阻塞 void sendOpsAlert 微任务完成
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const snap = getMetricsSnapshot();
    expect(snap.db.errors).toBe(2);
    expect(snap.alerts.sent).toBe(1);
    expect(snap.alerts.suppressed).toBe(1);
  });

  it('/api/internal/metrics 严格执行回环或 INTERNAL_DRAIN_SECRET 鉴权并返回指标与内存快照', async () => {
    const getMetrics = extractGetHandler(MetricsRoute);

    // 外部来源无密钥：403
    const denied = await getMetrics({
      request: new Request('https://public.example.test/api/internal/metrics', {
        headers: { host: 'public.example.test' },
      }),
    });
    expect(denied.status).toBe(403);

    // 本机回环：200
    recordMetricEvent('http', { status: 200, ms: 25 });
    const localRes = await getMetrics({
      request: new Request('http://127.0.0.1:3000/api/internal/metrics', {
        headers: { host: '127.0.0.1:3000' },
      }),
    });
    expect(localRes.status).toBe(200);
    const localBody = (await localRes.json()) as {
      ok: boolean;
      requests: { total: number; '2xx': number };
      memory: { rssMb: number; heapUsedMb: number };
    };
    expect(localBody.ok).toBe(true);
    expect(localBody.requests.total).toBe(1);
    expect(localBody.requests['2xx']).toBe(1);
    expect(localBody.memory.rssMb).toBeGreaterThan(0);
    expect(localBody.memory.heapUsedMb).toBeGreaterThan(0);

    // 远程携带正确 x-internal-secret 或 Authorization: Bearer：200；错误密钥：403
    process.env['INTERNAL_DRAIN_SECRET'] = 'top-secret-internal-key-2026';

    const viaHeader = await getMetrics({
      request: new Request('https://public.example.test/api/internal/metrics', {
        headers: {
          host: 'public.example.test',
          'x-internal-secret': 'top-secret-internal-key-2026',
        },
      }),
    });
    expect(viaHeader.status).toBe(200);

    const viaBearer = await getMetrics({
      request: new Request('https://public.example.test/api/internal/metrics', {
        headers: {
          host: 'public.example.test',
          authorization: 'Bearer top-secret-internal-key-2026',
        },
      }),
    });
    expect(viaBearer.status).toBe(200);

    const wrongSecret = await getMetrics({
      request: new Request('https://public.example.test/api/internal/metrics', {
        headers: {
          host: 'public.example.test',
          authorization: 'Bearer wrong-secret-internal-key-20',
        },
      }),
    });
    expect(wrongSecret.status).toBe(403);
  });
});

describe('生产运维脚本与 CI 门禁防泄漏校验', () => {
  const root = process.cwd();
  const forbidden = [
    /xiansuoai\.com/i,
    new RegExp(['new', 'api'].join('-'), 'i'),
    new RegExp(['jl', 'prod'].join('-'), 'i'),
    new RegExp(`127\\.0\\.0\\.1:(${['3010', '5291', '55433'].join('|')})`),
  ];

  it('backup.ps1 / watchdog.ps1 / ci.yml 不含任何真实域名、内网端口或密钥且包含关键门禁', () => {
    const backupPath = join(root, 'scripts/deploy/backup.ps1');
    const watchdogPath = join(root, 'scripts/deploy/watchdog.ps1');
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    const filesToScan: Array<readonly [string, string]> = [['ci.yml', ci]];

    if (existsSync(backupPath)) {
      const backup = readFileSync(backupPath, 'utf8');
      filesToScan.push(['backup.ps1', backup]);
      expect(backup).toContain('--list');
      expect(backup).toContain('BACKUP_OFFSITE_DIR');
      expect(backup).toContain('ALERT_WEBHOOK_URL');
    }

    if (existsSync(watchdogPath)) {
      const watchdog = readFileSync(watchdogPath, 'utf8');
      filesToScan.push(['watchdog.ps1', watchdog]);
      expect(watchdog).toContain('HEALTH_URL');
      expect(watchdog).toContain('ALERT_WEBHOOK_URL');
      expect(watchdog).toContain('consecutiveFailures');
      expect(watchdog).toContain('RECOVERED');
    }

    for (const [name, content] of filesToScan) {
      for (const re of forbidden) {
        expect(content, `${name} should not match ${re}`).not.toMatch(re);
      }
    }

    expect(ci).toContain('npx tsc --noEmit');
    expect(ci).toContain('npx vitest run');
    expect(ci).toContain('npm run test:db');
    expect(ci).toContain('node scripts/check-schema-parity.mjs');
    expect(ci).toContain('node scripts/public-export.mjs /tmp/public-export-ci');
    expect(ci).toContain('npm run build');
  });
});
