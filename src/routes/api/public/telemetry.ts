import { createFileRoute } from '@tanstack/react-router';

const MAX_TELEMETRY_BODY_BYTES = 512 * 1024;

// 自动体验心跳接收端：只接收脱敏交互事件、耗时、错误码与数量汇总；严禁接收任何正文或密钥。
export const Route = createFileRoute('/api/public/telemetry')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const {
          PayloadTooLargeError,
          checkRateLimit,
          clientIpFromRequest,
          rateLimitResponse,
          readBoundedJson,
        } = await import('@/lib/rate-limit.server');
        const ip = clientIpFromRequest(request);
        const rl = checkRateLimit('telemetry', ip);
        if (!rl.allowed) {
          return rateLimitResponse(rl.retryAfterSec, 'Too many heartbeats');
        }
        let raw: unknown;
        try {
          raw = await readBoundedJson(request, MAX_TELEMETRY_BODY_BYTES);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            return Response.json(
              { ok: false, error: err.message },
              { status: 413, headers: { 'Cache-Control': 'no-store' } },
            );
          }
          return Response.json(
            { ok: false, error: 'Invalid telemetry payload' },
            { status: 400, headers: { 'Cache-Control': 'no-store' } },
          );
        }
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
