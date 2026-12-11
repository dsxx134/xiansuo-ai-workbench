export const DEFAULT_NEON_MODEL: string;
export const SYSTEM_SAFETY_INSTRUCTIONS: string;

export function buildAgyAppArgs(params: {
  resumeConversationId: string;
  model: string;
  title: string;
  prompt: string;
}): string[];

export function extractAgyConversationId(stdout: string, excludeIds?: string[]): string;

export function isForbiddenModel(model: string): boolean;

export function assertNeonModelAllowed(model: string, defaultModel?: string): string;

export function filterSafeAgyModels(
  models: Array<{ id?: string; label?: string }>,
): Array<{ id: string; label: string }>;

export function buildStepPrompt(
  job: Record<string, unknown>,
  context: Record<string, unknown> | null,
  taskFile: string,
  opts?: { mcpAsync?: boolean; imagePaths?: string[] },
): string;

export function parseStructuredResult(rawText: string): {
  ok: boolean;
  value?: unknown;
  error?: string;
  raw: string;
};

export function parseStdoutOrJsonl(stdout: string): string;

export function classifyAdapterError(
  errOrRes: unknown,
  adapterLabel?: string,
): { kind: string; message: string };

export function detectAdapters(localCfg?: Record<string, unknown>): Promise<{
  map: Map<string, Record<string, unknown>>;
  publicAgents: Array<Record<string, unknown>>;
}>;

export function probeAgyModels(): Promise<Array<{ id: string; label: string }>>;

export function collectTelemetry(
  localCfg: Record<string, unknown>,
  defaultCwd: string,
): Promise<{
  sidecarMode: boolean;
  defaultCwd: string;
  recentDirs: string[];
  loadAvg: number;
  freeMemMb: number;
}>;

export function parseCliArgs(argv: string[]): { cmd: string; flags: Record<string, string> };

export function sanitizePeerName(raw: string): string;

export function loadConnections(params: {
  baseUrl?: string;
  token?: string;
  homeDir: string;
}): Promise<Array<{ label: string; sig: string; baseUrl: string; token: string }>>;
