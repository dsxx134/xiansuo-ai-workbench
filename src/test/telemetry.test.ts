import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildTelemetryEvent,
  sanitizeTelemetryMeta,
  sanitizeTelemetryRoute,
} from '@/lib/telemetry';
import {
  flushTelemetryHeartbeat,
  ingestTelemetryHeartbeat,
  recordInteractionEvent,
  setTelemetryEnabled,
} from '@/lib/telemetry.server';

const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('自动体验心跳（客观交互轨迹、零正文隐私红线）', () => {
  it('路由与元数据严格脱敏：折叠 UUID/长 ID，剔除正文/人名/非法键', () => {
    expect(sanitizeTelemetryRoute('/tasks/e638ae65-a3d0-4b7b-87bb-1ad982619ce3?tab=chat')).toBe('/tasks/:id');
    expect(sanitizeTelemetryRoute('/settings#cloud')).toBe('/settings');

    const meta = sanitizeTelemetryMeta({
      format: 'pdf',
      count: 3,
      ok: true,
      secretText: '客户张三的机密报价',
      content: '不能上报的正文',
      provider: '中文或超长内容应当被丢弃',
    });
    expect(meta).toEqual({ format: 'pdf', count: 3 });

    const ev = buildTelemetryEvent({
      event: 'kb.import',
      route: '/materials?x=1',
      ok: true,
      ms: 215.4,
      meta: { format: 'pptx', count: 2, prompt: '绝不保留' },
    });
    expect(ev?.route).toBe('/materials');
    expect(ev?.ms).toBe(215);
    expect(ev?.meta).toEqual({ format: 'pptx', count: 2 });
  });

  it('本地自动入队 -> 心跳批量上报 -> 服务端按天落盘 JSONL；关闭开关后停止记录与上报', async () => {
    const baseDir = makeTempDir('xiansuo-tel-client-');
    const logDir = makeTempDir('xiansuo-tel-server-');
    process.env['AUTH_MODE'] = 'local';

    await recordInteractionEvent({ event: 'route.view', route: '/tasks', ok: true }, baseDir);
    await recordInteractionEvent({ event: 'sync.push_ok', ok: true, ms: 420, meta: { count: 5 } }, baseDir);

    let capturedBody: unknown = null;
    const fakeFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      const res = await ingestTelemetryHeartbeat(capturedBody, '127.0.0.1', { logDir });
      return new Response(JSON.stringify(res), { status: res.ok ? 200 : res.status });
    };

    const flushed = await flushTelemetryHeartbeat({
      baseDir,
      force: true,
      endpointOverride: 'https://example.test/api/public/telemetry',
      fetchImpl: fakeFetch,
    });
    expect(flushed).toEqual({ sent: true, count: 2 });

    const files = readdirSync(logDir).filter((f) => f.endsWith('.jsonl'));
    expect(files).toHaveLength(1);
    const line = JSON.parse(readFileSync(join(logDir, files[0]!), 'utf8').trim());
    expect(line.events).toHaveLength(2);
    expect(line.events[0].event).toBe('route.view');

    // 畸形/夹带非白名单负载被服务端拒绝
    const bad = await ingestTelemetryHeartbeat({ installId: 'not-a-uuid' }, '127.0.0.2', { logDir });
    expect(bad.ok).toBe(false);

    // 关闭开关后清空队列且不再记录或上报
    await setTelemetryEnabled(false, baseDir);
    const blocked = await recordInteractionEvent({ event: 'route.view', route: '/settings' }, baseDir);
    expect(blocked.queued).toBe(false);
    const notSent = await flushTelemetryHeartbeat({
      baseDir,
      force: true,
      endpointOverride: 'https://example.test/api/public/telemetry',
      fetchImpl: fakeFetch,
    });
    expect(notSent.sent).toBe(false);
  });
});
