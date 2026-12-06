import { createFileRoute } from '@tanstack/react-router';
export const Route = createFileRoute('/api/revise')({ server: { handlers: { POST: async ({ request }) => { const { reviseResponse } = await import('@/lib/workbench-ai.server'); return reviseResponse(request); } } } });
