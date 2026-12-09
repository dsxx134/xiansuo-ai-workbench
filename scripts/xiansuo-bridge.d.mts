export function buildAgyAppArgs(params: {
  resumeConversationId: string;
  model: string;
  title: string;
  prompt: string;
}): string[];

export function extractAgyConversationId(stdout: string, excludeIds?: string[]): string;
