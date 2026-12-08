import { createFileRoute } from '@tanstack/react-router';
export const Route = createFileRoute('/api/tune')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { tuneResponse } = await import('@/lib/workbench-ai.server');
        return tuneResponse(request);
      },
    },
  },
});
