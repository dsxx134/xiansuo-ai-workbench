import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/bridge/heartbeat')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleBridgeHeartbeat } = await import('@/lib/bridge.server');
        return handleBridgeHeartbeat(request);
      },
    },
  },
});
