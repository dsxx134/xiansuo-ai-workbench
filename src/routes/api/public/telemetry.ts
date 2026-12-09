import { createFileRoute } from '@tanstack/react-router';

// 自动体验心跳接收端：只接收脱敏交互事件、耗时、错误码与数量汇总；严禁接收任何正文或密钥。
export const Route = createFileRoute('/api/public/telemetry')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const raw: unknown = await request.json().catch(() => null);
        const ip =
          request.headers.get('cf-connecting-ip')
          || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
          || 'local';
        const { ingestTelemetryHeartbeat } = await import('@/lib/telemetry.server');
        const res = await ingestTelemetryHeartbeat(raw, ip);
        if (!res.ok) {
          return Response.json({ ok: false, error: res.error }, { status: res.status, headers: { 'Cache-Control': 'no-store' } });
        }
        return Response.json({ ok: true, accepted: res.accepted }, { headers: { 'Cache-Control': 'no-store' } });
      },
    },
  },
});
