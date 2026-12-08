import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/bridge/poll')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleBridgePoll } = await import('@/lib/bridge.server');
        return handleBridgePoll(request);
      },
    },
  },
});
