import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/bridge/stream')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleBridgeStream } = await import('@/lib/bridge.server');
        return handleBridgeStream(request);
      },
    },
  },
});
