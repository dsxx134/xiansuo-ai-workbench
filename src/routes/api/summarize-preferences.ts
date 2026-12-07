import { createFileRoute } from '@tanstack/react-router';
export const Route = createFileRoute('/api/summarize-preferences')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { summarizePreferencesResponse } = await import('@/lib/workbench-ai.server');
        return summarizePreferencesResponse(request);
      },
    },
  },
});
