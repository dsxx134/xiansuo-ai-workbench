export const WORKBENCH_WRITE_TOOLS: Set<string>;

export function classifyPromptForWorkbench(rawPrompt: unknown): {
  shouldTrack: boolean;
  signals: string[];
  reason: string;
};

export function extractWriteToolFromCall(toolCall: unknown): string | null;

export function hasSyncReceipt(text: unknown): boolean;

export function defaultSnapshotPath(): string;

export function loadSnapshotSummary(snapshotPath?: string, nowMs?: number): string;

export function handleSessionStart(
  payload: unknown,
  opts?: { snapshotSummary?: string; snapshotPath?: string },
): {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
};

export function handlePreInvocation(
  payload: unknown,
  opts?: Record<string, unknown>,
): {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
};

export function handlePostToolUse(payload: unknown): Record<string, never>;

export function handleStop(payload: unknown): { decision: '' } | { decision: 'continue'; reason: string };
