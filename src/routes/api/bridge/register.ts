import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/bridge/register')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleBridgeRegister } = await import('@/lib/bridge.server');
        return handleBridgeRegister(request);
      },
    },
  },
});
