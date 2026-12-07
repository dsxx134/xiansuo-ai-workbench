import { createFileRoute } from '@tanstack/react-router';

// 外部 Agent 授权流程的一环（公众号登录方式下才启用），逻辑在 src/cloud/oauth-server.server.ts。
export const Route = createFileRoute('/oauth/register')({
  server: {
    handlers: {
      POST: async ({ request }) => (await import('@/cloud/oauth-server.server')).registerResponse(request),
      OPTIONS: async () => (await import('@/cloud/oauth-server.server')).corsPreflight(),
    },
  },
});
