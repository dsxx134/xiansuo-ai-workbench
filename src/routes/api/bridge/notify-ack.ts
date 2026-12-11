import { createFileRoute } from '@tanstack/react-router';
import type { Route as rootRouteImport } from '../../__root';

declare module '@tanstack/react-router' {
  interface FileRoutesByPath {
    '/api/bridge/notify-ack': {
      id: '/api/bridge/notify-ack';
      path: '/api/bridge/notify-ack';
      fullPath: '/api/bridge/notify-ack';
      preLoaderRoute: typeof Route;
      parentRoute: typeof rootRouteImport;
    };
  }
}

export const Route = createFileRoute('/api/bridge/notify-ack')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleBridgeNotifyAck } = await import('@/lib/bridge.server');
        return handleBridgeNotifyAck(request);
      },
    },
  },
});
