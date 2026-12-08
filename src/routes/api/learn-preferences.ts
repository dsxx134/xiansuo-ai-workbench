import { createFileRoute } from '@tanstack/react-router';
export const Route = createFileRoute('/api/learn-preferences')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { learnPreferencesResponse } = await import('@/lib/workbench-ai.server');
        return learnPreferencesResponse(request);
      },
    },
  },
});
