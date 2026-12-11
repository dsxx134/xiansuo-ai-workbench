export const DEFAULT_BROWSER_COOLDOWN_MS: number;
export function normalizeServerUrl(rawUrl: string): string;
export function resolveEnvProxyUrl(targetUrl: string | URL, env?: Record<string, string | undefined>): string;
export function proxyAwareFetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
export function defaultDataDir(): string;
export function defaultTokenStorePath(dataDir?: string): string;
export function defaultLoginLockPath(dataDir?: string): string;
export function defaultLoginStatePath(dataDir?: string): string;
export function defaultRefreshLockPath(dataDir?: string): string;
export function isAutoBrowserDisabled(env?: Record<string, string | undefined>): boolean;
export function readTokenStore(storePath?: string): Record<string, Record<string, unknown>>;
export function getStoredToken(serverUrl: string, storePath?: string): Record<string, unknown> | null;
export function saveStoredToken(serverUrl: string, entry: Record<string, unknown>, storePath?: string): void;
export function clearStoredToken(serverUrl: string, storePath?: string): void;
export function readLoginPromptStore(statePath?: string): Record<string, Record<string, unknown>>;
export function writeLoginPromptStore(store: Record<string, Record<string, unknown>>, statePath?: string): void;
export function getLoginPromptState(serverUrl: string, statePath?: string): Record<string, unknown> | null;
export function recordLoginPromptOpened(
  serverUrl: string,
  info?: Record<string, unknown>,
  statePath?: string,
): void;
export function clearLoginPromptState(serverUrl: string, statePath?: string): void;
export function parseResourceMetadataUrl(wwwAuthenticate?: string): string;
export function generatePkcePair(): { verifier: string; challenge: string };
export function parseSseEvents(rawText: string): unknown[];
export function discoverOAuthMetadata(
  mcpUrl: string,
  wwwAuthenticate?: string,
  fetchImpl?: typeof fetch,
): Promise<{
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
}>;
export function refreshAccessTokenWithStatus(
  serverUrl: string,
  entry: Record<string, unknown>,
  opts?: { fetchImpl?: typeof fetch; storePath?: string; refreshLockPath?: string; refreshLockWaitMs?: number },
): Promise<
  | { status: 'ok'; entry: Record<string, unknown> }
  | { status: 'revoked'; statusCode: number }
  | { status: 'transient'; statusCode: number; error?: unknown }
>;
export function refreshAccessToken(
  serverUrl: string,
  entry: Record<string, unknown>,
  opts?: { fetchImpl?: typeof fetch; storePath?: string; refreshLockPath?: string; refreshLockWaitMs?: number },
): Promise<Record<string, unknown> | null>;
export function runInteractiveOAuthLogin(
  serverUrl: string,
  opts?: {
    fetchImpl?: typeof fetch;
    openBrowser?: (url: string) => void | Promise<void>;
    storePath?: string;
    lockPath?: string;
    loginStatePath?: string;
    timeoutMs?: number;
    browserCooldownMs?: number;
    force?: boolean;
    failedAccessToken?: string;
    env?: Record<string, string | undefined>;
    logErr?: (msg: string) => void;
    clientName?: string;
    wwwAuthenticate?: string;
  },
): Promise<Record<string, unknown>>;

export class McpOAuthProxyClient {
  constructor(
    serverUrl: string,
    opts?: {
      fetchImpl?: typeof fetch;
      openBrowser?: (url: string) => void | Promise<void>;
      storePath?: string;
      lockPath?: string;
      loginStatePath?: string;
      refreshLockPath?: string;
      timeoutMs?: number;
      browserCooldownMs?: number;
      env?: Record<string, string | undefined>;
      logErr?: (msg: string) => void;
      clientName?: string;
    },
  );
  ensureAuthenticated(
    wwwAuthenticate?: string,
    opts?: { force?: boolean; failedAccessToken?: string },
  ): Promise<Record<string, unknown>>;
  sendJsonRpc(msg: Record<string, unknown>, opts?: { forceLogin?: boolean }): Promise<unknown[]>;
}
