import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/bridge/progress')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleBridgeProgress } = await import('@/lib/bridge.server');
        return handleBridgeProgress(request);
      },
    },
  },
});
