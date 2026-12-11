// 仅限本机回环或持有 CRON_SECRET 访问的内部触发口：强制扫描到点自动激活任务并派发给在线设备。
import { createFileRoute } from '@tanstack/react-router';
import type { Route as rootRouteImport } from '../../__root';

declare module '@tanstack/react-router' {
  interface FileRoutesByPath {
    '/api/internal/run-due-activations': {
      id: '/api/internal/run-due-activations';
      path: '/api/internal/run-due-activations';
      fullPath: '/api/internal/run-due-activations';
      preLoaderRoute: typeof Route;
      parentRoute: typeof rootRouteImport;
    };
  }
}

function extractCronSecret(request: Request): string {
  const cronHeader = request.headers.get('x-cron-secret')?.trim();
  if (cronHeader) return cronHeader;
  const internalHeader = request.headers.get('x-internal-secret')?.trim();
  if (internalHeader) return internalHeader;
  const auth = request.headers.get('authorization')?.trim();
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (m?.[1]) return m[1].trim();
  }
  return '';
}

async function activationTriggerAllowed(request: Request): Promise<boolean> {
  const { localRequestAllowed } = await import('@/lib/caller.server');
  if (localRequestAllowed(request)) return true;
  const secret = process.env['CRON_SECRET']?.trim();
  const provided = extractCronSecret(request);
  if (!secret || !provided) return false;
  const { timingSafeEqual } = await import('node:crypto');
  const a = Buffer.from(secret, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export const Route = createFileRoute('/api/internal/run-due-activations')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!(await activationTriggerAllowed(request))) {
          return Response.json(
            { error: 'forbidden' },
            { status: 403, headers: { 'Cache-Control': 'no-store' } },
          );
        }

        const { bridgeSupported, scanAndDispatchDueTasks } = await import('@/lib/bridge.server');
        if (!bridgeSupported()) {
          return Response.json(
            { ok: true, supported: false, scannedOwners: 0, dispatchedCount: 0, skippedCount: 0, time: new Date().toISOString() },
            { headers: { 'Cache-Control': 'no-store' } },
          );
        }

        const { serverAuthMode } = await import('@/lib/hosting');
        const { LOCAL_USER_ID } = await import('@/lib/caller.server');
        const { pool, selfDb } = await import('@/lib/selfhost-db.server');
        const { validUuid } = await import('@/lib/agent-errors');

        let requestedOwnerId = '';
        try {
          const body = (await request.json()) as { ownerId?: unknown } | null;
          if (body && typeof body.ownerId === 'string' && body.ownerId.trim()) {
            requestedOwnerId = validUuid(body.ownerId.trim());
          }
        } catch {
          // 空 body 或非 JSON 时默认扫描当前模式全部目标账号
        }

        const nowMs = Date.now();
        let ownerIds: string[];
        if (serverAuthMode() === 'local') {
          ownerIds = [LOCAL_USER_ID];
        } else if (requestedOwnerId) {
          ownerIds = [requestedOwnerId];
        } else {
          const pageSize = 200;
          const maxOwners = 2000;
          const seen = new Set<string>();
          ownerIds = [];
          for (let offset = 0; offset < maxOwners; offset += pageSize) {
            const limit = Math.min(pageSize, maxOwners - offset);
            const rows = await pool().query<{ owner_id: string }>(
              "SELECT owner_id FROM public.workbench_settings WHERE kb ? 'taskMeta' OR kb ? 'autoActivation' ORDER BY owner_id ASC LIMIT $1 OFFSET $2",
              [limit, offset],
            );
            for (const r of rows.rows) {
              if (r.owner_id && !seen.has(r.owner_id)) {
                seen.add(r.owner_id);
                ownerIds.push(r.owner_id);
              }
            }
            if (rows.rows.length < limit) break;
          }
        }

        let scannedOwners = 0;
        let dispatchedCount = 0;
        let skippedCount = 0;
        for (const ownerId of ownerIds) {
          try {
            const res = await scanAndDispatchDueTasks(selfDb(ownerId), ownerId, '', nowMs, { force: true });
            if (res.scanned) scannedOwners += 1;
            dispatchedCount += res.dispatched.length;
            skippedCount += res.skipped.length;
          } catch {
            // 单个账号失败不阻断其余账号扫描
          }
        }

        return Response.json(
          {
            ok: true,
            scannedOwners,
            dispatchedCount,
            skippedCount,
            time: new Date(nowMs).toISOString(),
          },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      },
    },
  },
});
