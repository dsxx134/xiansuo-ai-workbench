import { createFileRoute } from '@tanstack/react-router';

// 外部 Agent 工具来这里问“去哪授权”。只有公众号登录方式下由工作台自己回答，其它方式返回 404。
export const Route = createFileRoute('/.well-known/oauth-authorization-server')({
  server: {
    handlers: {
      GET: async () => (await import('@/cloud/oauth-server.server')).metadataResponse(),
      OPTIONS: async () => (await import('@/cloud/oauth-server.server')).corsPreflight(),
    },
  },
});
