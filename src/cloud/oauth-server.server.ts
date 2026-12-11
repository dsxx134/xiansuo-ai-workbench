// 开源版（本机单人使用）不需要外部 Agent 授权：/mcp 直接可用。这里只是占位，保持其它代码不用改。
const notFound = () => new Response('Not found', { status: 404 });
export interface AuthorizeParams { client_id: string; redirect_uri: string; response_type: string; code_challenge: string; code_challenge_method: string; state: string; resource: string }
export interface AgentGrant { id: string; name: string; createdAt: string; lastUsedAt: string }
export const oauthEnabled = (): boolean => false;
export const corsPreflight = () => new Response(null, { status: 204 });
export const validRedirect = (_uri: string): boolean => false;
export const redirectMatches = (_registered: string[], _uri: string): boolean => false;
export const pkceMatches = (_verifier: string, _challenge: string): boolean => false;
export const metadataResponse = (): Response => notFound();
export const jwksResponse = async (): Promise<Response> => notFound();
export const registerResponse = async (_request: Request): Promise<Response> => notFound();
export const tokenResponse = async (_request: Request): Promise<Response> => notFound();
export { isSyncRedirectUri } from '@/lib/workspace-bundle';
export const SYNC_PATH = '/api/sync';
export const SYNC_RESOURCE = '/api/sync';
export const verifySyncBearer = async (_request: Request): Promise<null> => null;
export const describeAuthorization = async (_p: AuthorizeParams): Promise<{ ok: true; clientName: string; target: string; mode: 'mcp' | 'sync' } | { ok: false; message: string }> => ({ ok: false, message: '本机单人版不需要授权，直接连接即可。' });
export const decideAuthorization = async (_userId: string, _p: AuthorizeParams, _approve: boolean): Promise<{ redirect: string }> => { throw new Error('本机单人版不需要授权'); };
export const grantIsLive = async (_userId: string, _grantId: string): Promise<boolean> => false;
export const listGrants = async (_userId: string): Promise<AgentGrant[]> => [];
export const revokeGrant = async (_userId: string, _id: string): Promise<void> => undefined;
