// 仅限本机回环访问的优雅排空接口：发版切换前 POST 进入排空态，轮询 GET 直到 activeCount === 0 再停进程。
import { createFileRoute } from '@tanstack/react-router';

async function drainAllowed(request: Request): Promise<boolean> {
  const { localRequestAllowed } = await import('@/lib/caller.server');
  if (localRequestAllowed(request)) return true;
  const secret = process.env['DRAIN_SECRET']?.trim();
  const header = request.headers.get('x-drain-secret')?.trim();
  if (!secret || !header) return false;
  const { timingSafeEqual } = await import('node:crypto');
  const a = Buffer.from(secret);
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const Route = createFileRoute('/api/internal/drain')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!(await drainAllowed(request))) return Response.json({ error: 'forbidden' }, { status: 403 });
        const { getDrainStatus } = await import('@/lib/runtime-drain.server');
        const status = getDrainStatus();
        return Response.json(
          { ok: true, ...status, inFlight: status.activeCount },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      },
      POST: async ({ request }) => {
        if (!(await drainAllowed(request))) return Response.json({ error: 'forbidden' }, { status: 403 });
        const { beginDrain } = await import('@/lib/runtime-drain.server');
        const status = beginDrain();
        return Response.json(
          { ok: true, ...status, inFlight: status.activeCount },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      },
    },
  },
});
