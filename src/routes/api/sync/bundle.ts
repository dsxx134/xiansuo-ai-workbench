import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

// 全工作台同步接口（GET 导出、POST 预检或导入）：
// 仅接受本人浏览器会话或专属 aud=/api/sync 的云同步 OAuth 令牌（外部 Agent /mcp 令牌一律 401 拒绝）。
const postBodySchema = z.object({
  bundle: z.unknown(),
  dryRun: z.boolean().default(false),
  mode: z.enum(['converge', 'append_only']).default('converge'),
  syncSince: z.string().max(64).nullable().optional().default(null),
});

export const Route = createFileRoute('/api/sync/bundle')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { exportWorkspaceBundle, resolveSyncCaller } = await import('@/lib/workspace-bundle.server');
        const caller = await resolveSyncCaller(request);
        if (!caller) return Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
        const bundle = await exportWorkspaceBundle(caller);
        return Response.json({ bundle }, { headers: { 'Cache-Control': 'no-store' } });
      },
      POST: async ({ request }) => {
        const { decodeSyncRequestJson, resolveSyncCaller } = await import('@/lib/workspace-bundle.server');
        const caller = await resolveSyncCaller(request);
        if (!caller) return Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
        const raw: unknown = await decodeSyncRequestJson(request).catch(() => null);
        const parsed = postBodySchema.safeParse(raw);
        if (!parsed.success) {
          return Response.json({ error: '请求格式不正确' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
        }
        const planOpts = { mode: parsed.data.mode, syncSince: parsed.data.syncSince ?? null };
        try {
          if (parsed.data.dryRun) {
            const { previewWorkspaceBundleImport } = await import('@/lib/workspace-bundle.server');
            const preview = await previewWorkspaceBundleImport(caller, parsed.data.bundle, planOpts);
            return Response.json({ preview }, { headers: { 'Cache-Control': 'no-store' } });
          }
          const { applyWorkspaceBundleImport } = await import('@/lib/workspace-bundle.server');
          const res = await applyWorkspaceBundleImport(caller, parsed.data.bundle, planOpts);
          return Response.json({ applied: res.applied }, { headers: { 'Cache-Control': 'no-store' } });
        } catch (e) {
          return Response.json(
            { error: e instanceof Error ? e.message : '同步导入失败' },
            { status: 400, headers: { 'Cache-Control': 'no-store' } },
          );
        }
      },
    },
  },
});
