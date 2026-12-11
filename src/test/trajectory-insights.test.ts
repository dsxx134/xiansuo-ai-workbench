import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  analyzeTrajectoryInsights,
  formatTrajectoryInsightsMarkdown,
  parseTelemetryJsonl,
  parseWorkLogJsonl,
  type HistoricalTaskEvent,
} from '@/lib/trajectory-insights';
import {
  MAX_HISTORICAL_TASK_EVENTS,
  collectTrajectoryInsights,
  type InsightsDbHandle,
} from '@/lib/trajectory-insights.server';
import { resetMetricsForTest } from '@/lib/observability.server';
import { Route as MetricsRoute } from '@/routes/api/internal/metrics';

const execFileAsync = promisify(execFile);

type GetHandler = (ctx: { request: Request }) => Promise<Response>;

function extractGetHandler(route: { options: { server?: { handlers?: unknown } } }): GetHandler {
  const handlers = route.options.server?.handlers as { GET?: GetHandler } | undefined;
  if (!handlers?.GET) throw new Error('GET handler not registered on route');
  return handlers.GET;
}

const NOW_ISO = '2026-12-10T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'xiansuo-insights-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const savedEnv = {
  TELEMETRY_LOG_DIR: process.env['TELEMETRY_LOG_DIR'],
  LOG_DIR: process.env['LOG_DIR'],
  XIANSHUO_DATA_DIR: process.env['XIANSHUO_DATA_DIR'],
  INTERNAL_DRAIN_SECRET: process.env['INTERNAL_DRAIN_SECRET'],
};

function restoreEnv(): void {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  resetMetricsForTest(NOW_MS);
  delete process.env['INTERNAL_DRAIN_SECRET'];
});

afterEach(async () => {
  restoreEnv();
  resetMetricsForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('trajectory-insights.ts 纯解析器（零 PII、容错）', () => {
  it('同时解析云端心跳包 JSONL、本地单事件 JSONL 与队列 JSON 数组，自动跳过坏行并脱敏路径与字段', () => {
    const cloudHeartbeat = JSON.stringify({
      ts: '2026-12-10T08:00:00.000Z',
      installId: '11111111-1111-4111-8111-111111111111',
      edition: 'local',
      events: [
        {
          ts: '2026-12-10T07:58:00.000Z',
          event: 'route.view',
          route: '/tasks/123e4567-e89b-12d3-a456-426614174000?secret=abc',
          ok: true,
        },
        {
          ts: '2026-12-10T07:58:15.000Z',
          event: 'route.leave',
          route: '/tasks/123e4567-e89b-12d3-a456-426614174000',
          ms: 15_000,
          meta: {
            dwellMs: 15_000,
            customerName: 'SensitiveClientName',
            body: 'Should never be retained',
          },
        },
      ],
    });
    const localArchiveEvent = JSON.stringify({
      ts: '2026-12-10T09:10:00.000Z',
      event: 'ui.error',
      route: '/sop/abcdefghijklmnopqrstuvwx',
      ok: false,
      code: 'TypeError',
      meta: { view: 'detail', rawText: 'forbidden free text' },
    });

    const raw = [
      '',
      'not-valid-json{{{',
      '{"event":"invalid event name!!","ts":"2026-12-10T09:00:00.000Z"}',
      cloudHeartbeat,
      '42',
      localArchiveEvent,
    ].join('\n');

    const events = parseTelemetryJsonl(raw);
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({
      ts: '2026-12-10T07:58:00.000Z',
      event: 'route.view',
      route: '/tasks/:id',
      ok: true,
    });
    expect(events[1]).toEqual({
      ts: '2026-12-10T07:58:15.000Z',
      event: 'route.leave',
      route: '/tasks/:id',
      ms: 15_000,
      meta: { dwellMs: 15_000 },
    });
    expect(events[2]).toEqual({
      ts: '2026-12-10T09:10:00.000Z',
      event: 'ui.error',
      route: '/sop/:id',
      ok: false,
      code: 'TypeError',
      meta: { view: 'detail' },
    });

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('SensitiveClientName');
    expect(serialized).not.toContain('Should never be retained');
    expect(serialized).not.toContain('forbidden free text');
    expect(serialized).not.toContain('secret=abc');

    // JSON 数组格式（telemetry-queue.json）
    const queueEvents = parseTelemetryJsonl(
      JSON.stringify([
        { ts: '2026-12-10T10:00:00.000Z', event: 'ux.fallback.builtin', ok: true, meta: { reason: 'timeout' } },
      ]),
    );
    expect(queueEvents).toHaveLength(1);
    expect(queueEvents[0]?.event).toBe('ux.fallback.builtin');
  });

  it('解析 work-*.log 结构化日志，跳过坏行、折叠路径 ID 并剔除自由文本错误与敏感内容', () => {
    const raw = [
      'corrupt-line',
      JSON.stringify({
        ts: '2026-12-10T09:00:00.000Z',
        level: 'error',
        event: 'request',
        method: 'post',
        path: '/api/tasks/123e4567-e89b-12d3-a456-426614174000/run?token=xyz',
        status: 502,
        ms: 4200,
        errorCode: 'UPSTREAM_502',
        error: 'contains sensitive customer text',
        userId: 'user-secret-id',
      }),
      JSON.stringify({
        ts: '2026-12-10T09:05:00.000Z',
        level: 'info',
        event: 'ai.quality.step',
        stepId: 's2',
        placeholderCount: 5,
        excessiveCount: 1,
        bannedMarkdownCount: 1,
        content: 'must drop body',
      }),
      JSON.stringify({
        ts: '2026-12-10T09:06:00.000Z',
        level: 'info',
        event: 'ai.quality.revise',
        diffRatio: 0.08,
        lazyRewrite: true,
      }),
    ].join('\n');

    const logs = parseWorkLogJsonl(raw);
    expect(logs).toHaveLength(3);
    expect(logs[0]).toMatchObject({
      event: 'request',
      method: 'POST',
      path: '/api/tasks/:id/run',
      status: 502,
      ms: 4200,
      errorCode: 'UPSTREAM_502',
    });
    expect(logs[1]).toMatchObject({
      event: 'ai.quality.step',
      stepId: 's2',
      placeholderCount: 5,
      excessiveCount: 1,
      excessivePlaceholders: true,
      bannedMarkdownCount: 1,
      bannedMarkdown: true,
    });
    expect(logs[2]).toMatchObject({
      event: 'ai.quality.revise',
      diffPct: 8,
      lazyRewrite: true,
    });

    const text = JSON.stringify(logs);
    expect(text).not.toContain('sensitive customer text');
    expect(text).not.toContain('must drop body');
    expect(text).not.toContain('user-secret-id');
    expect(text).not.toContain('token=xyz');
  });
});

describe('analyzeTrajectoryInsights 指标聚合与优先级建议引擎', () => {
  it('精准计算 UX 漏斗、路由停留/报错、运行时 AI 质量计分板，并输出排序后的中文建议与 Markdown 表格', () => {
    const taskEvents: HistoricalTaskEvent[] = [
      // 超过 14 天窗口的旧事件应被过滤
      { task_id: 'task-old', kind: 'start', created_at: '2026-11-01T00:00:00.000Z' },
      { task_id: 'task-old', kind: 'redo', created_at: '2026-11-01T00:05:00.000Z' },

      // 任务 1：一次通过完成
      { task_id: 't1', kind: 'start', created_at: '2026-12-09T10:00:00.000Z' },
      { task_id: 't1', kind: 'output', payload: { stepId: 's1' }, created_at: '2026-12-09T10:01:00.000Z' },
      { task_id: 't1', kind: 'resolve', payload: { stepId: 's1' }, created_at: '2026-12-09T10:02:00.000Z' },
      { task_id: 't1', kind: 'done', created_at: '2026-12-09T10:03:00.000Z' },

      // 任务 2：步骤 s2 经历重做 + 手动改稿 + 退回后才确认完成
      { task_id: 't2', kind: 'start', created_at: '2026-12-09T11:00:00.000Z' },
      { task_id: 't2', kind: 'output', payload: { stepId: 's2' }, created_at: '2026-12-09T11:01:00.000Z' },
      {
        task_id: 't2',
        kind: 'redo',
        payload: { stepId: 's2', note: 'PrivateCustomerNoteXYZ' },
        created_at: '2026-12-09T11:02:00.000Z',
      },
      { task_id: 't2', kind: 'output', payload: { stepId: 's2' }, created_at: '2026-12-09T11:03:00.000Z' },
      { task_id: 't2', kind: 'editItem', payload: { stepId: 's2' }, created_at: '2026-12-09T11:04:00.000Z' },
      { task_id: 't2', kind: 'back', payload: { stepId: 's2' }, created_at: '2026-12-09T11:05:00.000Z' },
      { task_id: 't2', kind: 'resolve', payload: { stepId: 's2' }, created_at: '2026-12-09T11:06:00.000Z' },
      { task_id: 't2', kind: 'done', created_at: '2026-12-09T11:07:00.000Z' },

      // 任务 3：步骤 s2 再次重做 + 手改 + 暂停 + 失败
      { task_id: 't3', kind: 'start', created_at: '2026-12-10T08:00:00.000Z' },
      { task_id: 't3', kind: 'output', payload: { stepId: 's2' }, created_at: '2026-12-10T08:01:00.000Z' },
      { task_id: 't3', kind: 'redo', payload: { stepId: 's2' }, created_at: '2026-12-10T08:02:00.000Z' },
      { task_id: 't3', kind: 'edit', payload: { stepId: 's2' }, created_at: '2026-12-10T08:03:00.000Z' },
      { task_id: 't3', kind: 'pause', created_at: '2026-12-10T08:04:00.000Z' },
      { task_id: 't3', kind: 'fail', payload: { stepId: 's3' }, created_at: '2026-12-10T08:05:00.000Z' },

      // 任务 4：一次通过确认（未结束）
      { task_id: 't4', kind: 'start', created_at: '2026-12-10T09:00:00.000Z' },
      { task_id: 't4', kind: 'output', payload: { stepId: 's1' }, created_at: '2026-12-10T09:01:00.000Z' },
      { task_id: 't4', kind: 'resolve', payload: { stepId: 's1' }, created_at: '2026-12-10T09:02:00.000Z' },
    ];

    const telemetryEvents = parseTelemetryJsonl(
      [
        JSON.stringify({ ts: '2026-12-10T09:00:00.000Z', event: 'route.view', route: '/tasks', ok: true }),
        JSON.stringify({ ts: '2026-12-10T09:00:02.000Z', event: 'route.leave', route: '/tasks', ms: 2000 }),
        JSON.stringify({ ts: '2026-12-10T09:01:00.000Z', event: 'route.view', route: '/tasks/:id', ok: true }),
        JSON.stringify({ ts: '2026-12-10T09:01:01.000Z', event: 'route.leave', route: '/tasks/:id', ms: 1000 }),
        JSON.stringify({ ts: '2026-12-10T09:02:00.000Z', event: 'route.view', route: '/tasks/:id', ok: true }),
        JSON.stringify({ ts: '2026-12-10T09:02:20.000Z', event: 'route.leave', route: '/tasks/:id', ms: 20_000 }),
        JSON.stringify({ ts: '2026-12-10T09:03:00.000Z', event: 'route.leave', route: '/tasks/:id', ms: 1500 }),
        JSON.stringify({ ts: '2026-12-10T09:03:10.000Z', event: 'ui.error', route: '/tasks/:id', ok: false, code: 'RenderError' }),
        JSON.stringify({ ts: '2026-12-10T09:04:00.000Z', event: 'ux.task.back', meta: { stepId: 's2' } }),
        JSON.stringify({ ts: '2026-12-10T09:05:00.000Z', event: 'ux.fallback.builtin', ok: true }),
        JSON.stringify({ ts: '2026-12-10T09:06:00.000Z', event: 'ux.fallback.builtin', ok: true }),
        JSON.stringify({ ts: '2026-12-10T09:07:00.000Z', event: 'ux.fallback.builtin', ok: true }),
      ].join('\n'),
    );

    const workLogs = parseWorkLogJsonl(
      [
        JSON.stringify({ ts: '2026-12-10T10:00:00.000Z', level: 'info', event: 'request', path: '/api/tasks/123e4567-e89b-12d3-a456-426614174000', status: 200, ms: 400 }),
        JSON.stringify({ ts: '2026-12-10T10:01:00.000Z', level: 'error', event: 'request', path: '/api/tasks/123e4567-e89b-12d3-a456-426614174000', status: 502, ms: 4200, errorCode: 'BAD_GATEWAY' }),
        JSON.stringify({ ts: '2026-12-10T10:02:00.000Z', level: 'error', event: 'request', path: '/api/tasks/123e4567-e89b-12d3-a456-426614174000', status: 400, ms: 3500 }),
        JSON.stringify({ ts: '2026-12-10T10:03:00.000Z', level: 'info', event: 'ai.quality.step', stepId: 's2', placeholderCount: 5, excessiveCount: 1, bannedMarkdownCount: 1 }),
        JSON.stringify({ ts: '2026-12-10T10:04:00.000Z', level: 'info', event: 'ai.quality.step', stepId: 's1', placeholderCount: 1, excessiveCount: 0, bannedMarkdownCount: 0 }),
        JSON.stringify({ ts: '2026-12-10T10:05:00.000Z', level: 'info', event: 'ai.quality.revise', diffPct: 6, lazyRewrite: true }),
        JSON.stringify({ ts: '2026-12-10T10:06:00.000Z', level: 'info', event: 'ai.quality.revise', diffPct: 34, lazyRewrite: false }),
        JSON.stringify({ ts: '2026-12-10T10:07:00.000Z', level: 'info', event: 'model.ok', ms: 1200 }),
        JSON.stringify({ ts: '2026-12-10T10:08:00.000Z', level: 'info', event: 'model.ok', ms: 1800 }),
        JSON.stringify({ ts: '2026-12-10T10:09:00.000Z', level: 'error', event: 'model.timeout', timeoutMs: 30_000 }),
        JSON.stringify({ ts: '2026-12-10T10:09:01.000Z', level: 'error', event: 'model.failed', ms: 30_005 }),
        JSON.stringify({ ts: '2026-12-10T10:10:00.000Z', level: 'error', event: 'model.timeout', timeoutMs: 30_000 }),
        JSON.stringify({ ts: '2026-12-10T10:10:01.000Z', level: 'error', event: 'model.failed', ms: 30_010 }),
        JSON.stringify({ ts: '2026-12-10T10:11:00.000Z', level: 'info', event: 'memory.preference_superseded', count: 1 }),
        JSON.stringify({ ts: '2026-12-10T10:12:00.000Z', level: 'error', event: 'ai.step_failed', stepId: 's3' }),
      ].join('\n'),
    );

    const report = analyzeTrajectoryInsights({
      taskEvents,
      telemetryEvents,
      workLogs,
      windowDays: 14,
      nowMs: NOW_MS,
    });

    // 窗口过滤掉 task-old 的 2 条事件
    expect(report.sampleCounts).toEqual({
      taskEvents: 21,
      telemetryEvents: 12,
      workLogs: 15,
    });

    // UX Funnel 指标核对
    // t1: 1 first-pass confirm; t2: 0 first-pass confirm (had redo+edit+back); t4: 1 first-pass confirm => 2/3
    // outputCount = 5, confirmCount = 3, totalTasksObserved = 4 => stepBase = 5
    expect(report.uxFunnel.totalTasksObserved).toBe(4);
    expect(report.uxFunnel.completedTasks).toBe(2);
    expect(report.uxFunnel.firstPassConfirmCount).toBe(2);
    expect(report.uxFunnel.redoCount).toBe(2);
    expect(report.uxFunnel.manualEditCount).toBe(2);
    expect(report.uxFunnel.backCount).toBe(2);
    expect(report.uxFunnel.pauseCount).toBe(1);
    expect(report.uxFunnel.failCount).toBe(2);
    expect(report.uxFunnel.fallbackCount).toBe(3);
    expect(report.uxFunnel.firstPassRate).toBe(0.6667);
    expect(report.uxFunnel.redoRate).toBe(0.4);
    expect(report.uxFunnel.manualEditRate).toBe(0.4);

    // 热点 Top 5：s2 (2 redo + 2 edit + 2 back = 6) 排第一，s3 (2 fail = 2) 排第二，绝不含 PrivateCustomerNoteXYZ
    expect(report.uxFunnel.stepHotspots[0]).toEqual({
      key: 'step:s2',
      label: '步骤 s2',
      redoCount: 2,
      manualEditCount: 2,
      failCount: 0,
      backCount: 2,
      frictionTotal: 6,
    });
    expect(report.uxFunnel.stepHotspots[1]).toEqual({
      key: 'step:s3',
      label: '步骤 s3',
      redoCount: 0,
      manualEditCount: 0,
      failCount: 2,
      backCount: 0,
      frictionTotal: 2,
    });
    expect(JSON.stringify(report)).not.toContain('PrivateCustomerNoteXYZ');

    // Navigation 指标核对
    expect(report.navigation.totalViews).toBe(3);
    expect(report.navigation.totalUiErrors).toBe(1);
    expect(report.navigation.totalHttp4xx).toBe(1);
    expect(report.navigation.totalHttp5xx).toBe(1);
    // dwell samples: [2000, 1000, 20000, 1500] => avg 6125, p95 20000, short(<3000) 3/4 = 0.75
    expect(report.navigation.avgDwellMs).toBe(6125);
    expect(report.navigation.p95DwellMs).toBe(20_000);
    expect(report.navigation.shortBounceRate).toBe(0.75);
    expect(report.navigation.topRoutes[0]?.route).toBe('/tasks/:id');
    expect(report.navigation.errorHotspots[0]).toMatchObject({
      route: '/api/tasks/:id',
      http4xx: 1,
      http5xx: 1,
      errorCount: 2,
    });
    expect(report.navigation.slowApiRoutes[0]).toMatchObject({
      route: '/api/tasks/:id',
      apiRequests: 3,
      p95Ms: 4200,
    });

    // AI Quality Scorecard 核对
    expect(report.aiQuality).toEqual({
      stepsEvaluated: 2,
      avgPlaceholders: 3,
      excessivePlaceholderCount: 1,
      excessivePlaceholderRate: 0.5,
      bannedMarkdownCount: 1,
      bannedMarkdownRate: 0.5,
      revisesEvaluated: 2,
      avgRewriteDiffPct: 20,
      lazyRewriteCount: 1,
      lazyRewriteRate: 0.5,
      modelCallsTotal: 4,
      modelOkCount: 2,
      modelFailedCount: 2,
      modelErrorRate: 0.5,
      modelTimeoutCount: 2,
      modelP95Ms: 30_010,
      preferenceSupersededCount: 1,
    });

    // 建议排序与上限验证：最多 8 条，严格 high -> medium -> low
    expect(report.recommendations.length).toBeGreaterThanOrEqual(5);
    expect(report.recommendations.length).toBeLessThanOrEqual(8);
    const weight = { high: 0, medium: 1, low: 2 } as const;
    for (let i = 1; i < report.recommendations.length; i += 1) {
      expect(weight[report.recommendations[i - 1]!.severity]).toBeLessThanOrEqual(
        weight[report.recommendations[i]!.severity],
      );
    }
    const recIds = report.recommendations.map((r) => r.id);
    expect(recIds).toContain('ai.excessive_placeholders');
    expect(recIds).toContain('ai.lazy_rewrite');
    expect(recIds).toContain('reliability.high_fallback');
    expect(recIds).toContain('navigation.route_error_hotspot');

    // Markdown 输出校验
    const md = formatTrajectoryInsightsMarkdown(report);
    expect(md).toContain('线索 AI 工作台 · 历史轨迹与 UX/AI 质量洞察报告');
    expect(md).toContain('## 一、任务体验漏斗与摩擦');
    expect(md).toContain('## 二、路由访问、停留与报错热点');
    expect(md).toContain('## 三、运行时 AI 质量计分板');
    expect(md).toContain('## 四、优先级改进建议');
    expect(md).toContain('步骤 s2');
    expect(md).toContain('/api/tasks/:id');
  });

  it('完全兼容 T-1 埋点真实字段名（bannedMd / maxPlaceholders / excessive / lazy / superseded）并自动去重本地归档与待发送队列', async () => {
    const base = await makeTempDir();
    const telDir = join(base, 'telemetry');
    await mkdir(telDir, { recursive: true });

    const duplicateEv = {
      ts: '2026-12-10T10:15:00.123Z',
      event: 'ux.step.confirm',
      route: '/tasks/:id',
      ok: true,
      meta: { firstPass: false, edited: 1, redos: 1 },
    };
    const localArchiveLines = [
      JSON.stringify(duplicateEv),
      JSON.stringify({
        ts: '2026-12-10T10:16:00.000Z',
        event: 'ai.quality.step',
        route: '/api/run-step',
        ok: true,
        ms: 1400,
        meta: { engine: 'builtin', placeholders: 4, excessive: 1, bannedMd: 1, truncated: false },
      }),
      JSON.stringify({
        ts: '2026-12-10T10:17:00.000Z',
        event: 'ai.quality.revise',
        route: '/api/revise',
        ok: true,
        ms: 900,
        meta: { mode: 'rewrite', diffPct: 12, lazy: true, engine: 'builtin' },
      }),
      JSON.stringify({
        ts: '2026-12-10T10:18:00.000Z',
        event: 'memory.preference_superseded',
        ok: true,
        meta: { count: 3, superseded: 3 },
      }),
    ].join('\n');

    await writeFile(join(telDir, 'telemetry-local-2026-12-10.jsonl'), `${localArchiveLines}\n`, 'utf8');
    const queueFile = join(base, 'telemetry-queue.json');
    await writeFile(
      queueFile,
      JSON.stringify([
        duplicateEv,
        { ts: '2026-12-10T10:19:00.000Z', event: 'ux.step.confirm', route: '/tasks/:id', ok: true, meta: { firstPass: true, edited: 0, redos: 0 } },
      ]),
      'utf8',
    );

    const collected = await collectTrajectoryInsights({
      windowDays: 7,
      nowMs: NOW_MS,
      telemetryDir: telDir,
      queueFile,
      includeQueue: true,
    });

    // duplicateEv 被去重，因此总共 5 条独立遥测事件，confirmCount=2（1 firstPass + 1 non-firstPass => 0.5）
    expect(collected.report.sampleCounts.telemetryEvents).toBe(5);
    expect(collected.report.uxFunnel.firstPassConfirmCount).toBe(1);
    expect(collected.report.uxFunnel.firstPassRate).toBe(0.5);
    expect(collected.report.aiQuality.stepsEvaluated).toBe(1);
    expect(collected.report.aiQuality.avgPlaceholders).toBe(4);
    expect(collected.report.aiQuality.excessivePlaceholderRate).toBe(1);
    expect(collected.report.aiQuality.bannedMarkdownRate).toBe(1);
    expect(collected.report.aiQuality.revisesEvaluated).toBe(1);
    expect(collected.report.aiQuality.avgRewriteDiffPct).toBe(12);
    expect(collected.report.aiQuality.lazyRewriteRate).toBe(1);
    expect(collected.report.aiQuality.preferenceSupersededCount).toBe(3);
  });
});

describe('collectTrajectoryInsights 服务端采集与 /api/internal/metrics?insights=1', () => {
  it('扫描真实临时目录中的遥测 JSONL、队列、work-*.log 与可选 DB（仅查 task_id,action,created_at），并过滤过期文件', async () => {
    const base = await makeTempDir();
    const telDir = join(base, 'telemetry');
    const logDir = join(base, 'logs');
    await mkdir(telDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    // 窗口内遥测（云端心跳 + 单事件混合）
    await writeFile(
      join(telDir, 'telemetry-2026-12-10.jsonl'),
      [
        JSON.stringify({
          ts: '2026-12-10T06:00:00.000Z',
          installId: '22222222-2222-4222-8222-222222222222',
          events: [{ ts: '2026-12-10T05:59:00.000Z', event: 'route.view', route: '/tasks', ok: true }],
        }),
        JSON.stringify({ ts: '2026-12-10T06:05:00.000Z', event: 'ux.task.redo', meta: { stepId: 's1' } }),
      ].join('\n') + '\n',
      'utf8',
    );
    // 过期遥测文件（超过 7 天窗口应被跳过）
    await writeFile(
      join(telDir, 'telemetry-2026-10-01.jsonl'),
      JSON.stringify({ ts: '2026-10-01T06:00:00.000Z', event: 'route.view', route: '/old', ok: true }) + '\n',
      'utf8',
    );
    // 待发送队列
    const queueFile = join(base, 'telemetry-queue.json');
    await writeFile(
      queueFile,
      JSON.stringify([{ ts: '2026-12-10T07:00:00.000Z', event: 'ux.fallback.builtin', ok: true }]),
      'utf8',
    );

    // 窗口内结构化日志
    await writeFile(
      join(logDir, 'work-2026-12-10.log'),
      [
        JSON.stringify({ ts: '2026-12-10T08:00:00.000Z', level: 'info', event: 'model.ok', ms: 900 }),
        JSON.stringify({ ts: '2026-12-10T08:01:00.000Z', level: 'info', event: 'ai.quality.step', placeholderCount: 2, excessiveCount: 0, bannedMarkdownCount: 0 }),
      ].join('\n') + '\n',
      'utf8',
    );
    // 过期日志应被跳过
    await writeFile(
      join(logDir, 'work-2026-10-01.log'),
      JSON.stringify({ ts: '2026-10-01T08:00:00.000Z', level: 'info', event: 'model.ok', ms: 9999 }) + '\n',
      'utf8',
    );

    // Mock DB 断言绝不查 detail，且强制 limit(5000)
    let capturedSelect = '';
    let capturedLimit = 0;
    const mockDb: InsightsDbHandle = {
      from: (table) => {
        expect(table).toBe('workbench_events');
        return {
          select: (cols) => {
            capturedSelect = cols;
            return {
              order: () => ({
                limit: async (n) => {
                  capturedLimit = n;
                  return {
                    data: [
                      {
                        task_id: 'db-task-1',
                        action: 'resolve',
                        detail: 'SECRET_DETAIL_MUST_NOT_PASS',
                        created_at: '2026-12-10T09:00:00.000Z',
                      },
                      {
                        task_id: 'db-task-1',
                        action: 'done',
                        created_at: '2026-12-10T09:01:00.000Z',
                      },
                    ],
                    error: null,
                  };
                },
              }),
            };
          },
        };
      },
    };

    const collected = await collectTrajectoryInsights({
      windowDays: 7,
      nowMs: NOW_MS,
      telemetryDir: telDir,
      queueFile,
      includeQueue: true,
      logDir,
      db: mockDb,
    });

    expect(collected.ok).toBe(true);
    expect(capturedSelect).toBe('task_id,action,created_at');
    expect(capturedSelect).not.toContain('detail');
    expect(capturedLimit).toBe(MAX_HISTORICAL_TASK_EVENTS);
    expect(collected.sources).toEqual({
      telemetryFiles: 2, // telemetry-2026-12-10.jsonl + telemetry-queue.json
      logFiles: 1, // work-2026-12-10.log
      taskEvents: 2,
    });
    expect(collected.report.uxFunnel.completedTasks).toBe(1);
    expect(collected.report.uxFunnel.firstPassConfirmCount).toBe(1);
    expect(collected.report.uxFunnel.redoCount).toBe(1);
    expect(collected.report.uxFunnel.fallbackCount).toBe(1);
    expect(collected.report.aiQuality.modelOkCount).toBe(1);
    expect(collected.report.aiQuality.stepsEvaluated).toBe(1);
    expect(JSON.stringify(collected)).not.toContain('SECRET_DETAIL_MUST_NOT_PASS');
  });

  it('/api/internal/metrics 默认保持向后兼容，传 ?insights=1&days=7 时附带 insights 并维持相同鉴权', async () => {
    const base = await makeTempDir();
    const telDir = join(base, 'telemetry');
    const logDir = join(base, 'logs');
    await mkdir(telDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const today = new Date().toISOString().slice(0, 10);
    const recentTs = new Date(Date.now() - 60_000).toISOString();
    await writeFile(
      join(telDir, `telemetry-${today}.jsonl`),
      JSON.stringify({ ts: recentTs, event: 'route.view', route: '/tasks', ok: true }) + '\n',
      'utf8',
    );
    await writeFile(
      join(logDir, `work-${today}.log`),
      JSON.stringify({ ts: recentTs, level: 'info', event: 'model.ok', ms: 650 }) + '\n',
      'utf8',
    );

    process.env['TELEMETRY_LOG_DIR'] = telDir;
    process.env['LOG_DIR'] = logDir;
    process.env['XIANSHUO_DATA_DIR'] = base;

    const getMetrics = extractGetHandler(MetricsRoute);

    // 1. 默认不带 insights：无 insights 字段
    const resDefault = await getMetrics({
      request: new Request('http://127.0.0.1:3000/api/internal/metrics', {
        headers: { host: '127.0.0.1:3000' },
      }),
    });
    expect(resDefault.status).toBe(200);
    const defaultBody = (await resDefault.json()) as Record<string, unknown>;
    expect(defaultBody['ok']).toBe(true);
    expect(defaultBody['insights']).toBeUndefined();

    // 2. 带 ?insights=1&days=7：附带完整 insights
    const resInsights = await getMetrics({
      request: new Request('http://127.0.0.1:3000/api/internal/metrics?insights=1&days=7', {
        headers: { host: '127.0.0.1:3000' },
      }),
    });
    expect(resInsights.status).toBe(200);
    const insightsBody = (await resInsights.json()) as {
      ok: boolean;
      insights?: {
        ok: boolean;
        sources: { telemetryFiles: number; logFiles: number };
        report: { windowDays: number; navigation: { totalViews: number }; aiQuality: { modelOkCount: number } };
      };
    };
    expect(insightsBody.ok).toBe(true);
    expect(insightsBody.insights?.ok).toBe(true);
    expect(insightsBody.insights?.report.windowDays).toBe(7);
    expect(insightsBody.insights?.sources.telemetryFiles).toBe(1);
    expect(insightsBody.insights?.sources.logFiles).toBe(1);
    expect(insightsBody.insights?.report.navigation.totalViews).toBe(1);
    expect(insightsBody.insights?.report.aiQuality.modelOkCount).toBe(1);

    // 3. 外部请求无密钥即便带 ?insights=1 也必须 403；带正确 INTERNAL_DRAIN_SECRET 放行
    process.env['INTERNAL_DRAIN_SECRET'] = 'insights-secret-2026';
    const denied = await getMetrics({
      request: new Request('https://public.example.test/api/internal/metrics?insights=1', {
        headers: { host: 'public.example.test' },
      }),
    });
    expect(denied.status).toBe(403);

    const allowed = await getMetrics({
      request: new Request('https://public.example.test/api/internal/metrics?insights=1&days=30', {
        headers: {
          host: 'public.example.test',
          'x-internal-secret': 'insights-secret-2026',
        },
      }),
    });
    expect(allowed.status).toBe(200);
    const allowedBody = (await allowed.json()) as { insights?: { report: { windowDays: number } } };
    expect(allowedBody.insights?.report.windowDays).toBe(30);
  });

  it('CLI 脚本 analyze-trajectory.mjs 支持 --telemetry-dir / --log-dir / --json 与空目录优雅退化', async () => {
    const base = await makeTempDir();
    const telDir = join(base, 'telemetry');
    const logDir = join(base, 'logs');
    await mkdir(telDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const today = new Date().toISOString().slice(0, 10);
    const recentTs = new Date(Date.now() - 30_000).toISOString();
    await writeFile(
      join(telDir, `telemetry-${today}.jsonl`),
      JSON.stringify({ ts: recentTs, event: 'route.view', route: '/kb', ok: true }) + '\n',
      'utf8',
    );
    await writeFile(
      join(logDir, `work-${today}.log`),
      JSON.stringify({ ts: recentTs, level: 'info', event: 'model.ok', ms: 500 }) + '\n',
      'utf8',
    );

    const { stdout: jsonOut } = await execFileAsync(
      'npx',
      ['tsx', 'scripts/analyze-trajectory.mjs', '--days', '7', '--telemetry-dir', telDir, '--log-dir', logDir, '--json'],
      { cwd: process.cwd() },
    );
    const parsed = JSON.parse(jsonOut) as {
      ok: boolean;
      sources: { telemetryFiles: number; logFiles: number };
      report: { windowDays: number; navigation: { totalViews: number }; aiQuality: { modelOkCount: number } };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.report.windowDays).toBe(7);
    expect(parsed.sources.telemetryFiles).toBe(1);
    expect(parsed.sources.logFiles).toBe(1);
    expect(parsed.report.navigation.totalViews).toBe(1);
    expect(parsed.report.aiQuality.modelOkCount).toBe(1);

    // 空目录优雅输出空态报告且 exit 0
    const emptyDir = join(base, 'does-not-exist');
    const { stdout: mdOut } = await execFileAsync(
      'npx',
      ['tsx', 'scripts/analyze-trajectory.mjs', '--telemetry-dir', emptyDir, '--log-dir', emptyDir],
      { cwd: process.cwd() },
    );
    expect(mdOut).toContain('历史轨迹与 UX/AI 质量洞察报告');
    expect(mdOut).toContain('未发现可用的历史轨迹');
  });
});
