import { createFileRoute } from '@tanstack/react-router';

// 轻量工作台水位接口：仅返回摘要字符串（约 120 字节），供多端自动同步每 60 秒低开销检查远端是否有变化。
export const Route = createFileRoute('/api/sync/watermark')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { computeWorkspaceWatermark, resolveSyncCaller } = await import('@/lib/workspace-bundle.server');
        const caller = await resolveSyncCaller(request);
        if (!caller) {
          return Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
        }
        try {
          const watermark = await computeWorkspaceWatermark(caller);
          return Response.json(
            { watermark, serverTime: new Date().toISOString() },
            { headers: { 'Cache-Control': 'no-store' } },
          );
        } catch (e) {
          return Response.json(
            { error: e instanceof Error ? e.message : '读取工作台水位失败' },
            { status: 500, headers: { 'Cache-Control': 'no-store' } },
          );
        }
      },
    },
  },
});
