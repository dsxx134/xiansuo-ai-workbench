import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/api/media-preview')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleMediaPreviewRequest } = await import('@/lib/media-preview.server');
        return handleMediaPreviewRequest(request);
      },
    },
  },
});
