import { createFileRoute } from '@tanstack/react-router';
export const Route = createFileRoute('/api/run-step')({ server: { handlers: { POST: async ({ request }) => { const { runStepResponse } = await import('@/lib/workbench-ai.server'); return runStepResponse(request); } } } });
