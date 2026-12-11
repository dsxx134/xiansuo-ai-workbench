// 仅限本机回环或持有内部密钥访问的运行指标接口：返回内存聚合指标快照与进程内存占用，不含任何业务正文或密钥。
import { createFileRoute } from '@tanstack/react-router';

function extractProvidedSecret(request: Request): string {
  const internalHeader = request.headers.get('x-internal-secret')?.trim();
  if (internalHeader) return internalHeader;
  const drainHeader = request.headers.get('x-drain-secret')?.trim();
  if (drainHeader) return drainHeader;
  const auth = request.headers.get('authorization')?.trim();
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

async function metricsAllowed(request: Request): Promise<boolean> {
  const { localRequestAllowed } = await import('@/lib/caller.server');
  if (localRequestAllowed(request)) return true;
  const secret = process.env['INTERNAL_DRAIN_SECRET']?.trim() || process.env['DRAIN_SECRET']?.trim();
  const provided = extractProvidedSecret(request);
  if (!secret || !provided) return false;
  const { timingSafeEqual } = await import('node:crypto');
  const a = Buffer.from(secret, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function toMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export const Route = createFileRoute('/api/internal/metrics')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!(await metricsAllowed(request))) {
          return Response.json(
            { error: 'forbidden' },
            { status: 403, headers: { 'Cache-Control': 'no-store' } },
          );
        }
        const { getMetricsSnapshot } = await import('@/lib/observability.server');
        const snapshot = getMetricsSnapshot();
        const mem = process.memoryUsage();
        const url = new URL(request.url);
        const wantInsights =
          url.searchParams.get('insights') === '1' || url.searchParams.get('insights') === 'true';
        const rawDays = Number(url.searchParams.get('days'));
        const windowDays =
          Number.isFinite(rawDays) && rawDays >= 1 ? Math.min(90, Math.floor(rawDays)) : 14;
        const insights = wantInsights
          ? await (await import('@/lib/trajectory-insights.server')).collectTrajectoryInsights({ windowDays })
          : undefined;
        return Response.json(
          {
            ok: true,
            ...snapshot,
            memory: {
              rssMb: toMb(mem.rss),
              heapUsedMb: toMb(mem.heapUsed),
              heapTotalMb: toMb(mem.heapTotal),
              externalMb: toMb(mem.external),
            },
            ...(insights ? { insights } : {}),
            time: new Date().toISOString(),
          },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      },
    },
  },
});
