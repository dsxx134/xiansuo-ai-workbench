export function normalizeServerUrl(rawUrl: string): string;
export function defaultDataDir(): string;
export function defaultTokenStorePath(dataDir?: string): string;
export function defaultLoginLockPath(dataDir?: string): string;
export function readTokenStore(storePath?: string): Record<string, Record<string, unknown>>;
export function getStoredToken(serverUrl: string, storePath?: string): Record<string, unknown> | null;
export function saveStoredToken(serverUrl: string, entry: Record<string, unknown>, storePath?: string): void;
export function clearStoredToken(serverUrl: string, storePath?: string): void;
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
export function refreshAccessToken(
  serverUrl: string,
  entry: Record<string, unknown>,
  opts?: { fetchImpl?: typeof fetch; storePath?: string },
): Promise<Record<string, unknown> | null>;
export function runInteractiveOAuthLogin(
  serverUrl: string,
  opts?: {
    fetchImpl?: typeof fetch;
    openBrowser?: (url: string) => void | Promise<void>;
    storePath?: string;
    lockPath?: string;
    timeoutMs?: number;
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
      timeoutMs?: number;
      logErr?: (msg: string) => void;
      clientName?: string;
    },
  );
  ensureAuthenticated(wwwAuthenticate?: string): Promise<Record<string, unknown>>;
  sendJsonRpc(msg: Record<string, unknown>): Promise<unknown[]>;
}
