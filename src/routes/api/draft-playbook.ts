import { createFileRoute } from '@tanstack/react-router';
export const Route = createFileRoute('/api/draft-playbook')({ server: { handlers: { POST: async ({ request }) => { const { draftPlaybookResponse } = await import('@/lib/workbench-ai.server'); return draftPlaybookResponse(request); } } } });
