import { createFileRoute } from '@tanstack/react-router';
export const Route = createFileRoute('/api/understand')({ server: { handlers: { POST: async ({ request }) => { const { understandResponse } = await import('@/lib/workbench-ai.server'); return understandResponse(request); } } } });
