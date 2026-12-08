import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/bridge/fail')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleBridgeFail } = await import('@/lib/bridge.server');
        return handleBridgeFail(request);
      },
    },
  },
});
