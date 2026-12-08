import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/bridge/complete')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleBridgeComplete } = await import('@/lib/bridge.server');
        return handleBridgeComplete(request);
      },
    },
  },
});
