// 判断“是谁在请求”，并给出只能读写这个人数据的数据库入口。三种运行方式共用这一个出口。
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getRequest, useSession } from '@tanstack/react-start/server';
import type { Database } from '@/integrations/supabase/types';
import { serverCapabilities } from './edition';
import { PUBLIC_ORIGIN } from './hosting';
import { log, setLogContextUser } from './log.server';
import { PREVIEW_SESSION_HEADER } from './preview-session';

// 基于 Supabase 自动生成的 Database 声明工作台唯一窄数据库契约；严禁虚构表上不存在的列（如 workbench_memories/remarks 的 deleted_at）。
export type WorkbenchDatabase = Database;
export type WorkbenchDb = SupabaseClient<WorkbenchDatabase>;
export type Db = WorkbenchDb;
export interface Caller { db: WorkbenchDb; userId: string }
export const LOCAL_USER_ID = '00000000-0000-4000-8000-000000000001';
const SESSION_COOKIE = 'xiansuo-work';
const PREVIEW_ZONES = ['lovableproject.com', 'lovableproject-dev.com', 'lovable.app'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const PREVIEW_TOKEN_TTL_SEC = 60 * 60 * 12;

function extractHost(raw: string | null | undefined): string {
  if (!raw) return '';
  const first = raw.split(',')[0]?.trim() ?? '';
  if (!first) return '';
  try {
    if (first.includes('://')) return new URL(first).hostname.toLowerCase();
  } catch { /* ignore */ }
  return first.toLowerCase().replace(/^\[|\]$/g, '').replace(/:\d+$/, '');
}

function isPreviewHost(raw: string | null | undefined): boolean {
  const host = extractHost(raw);
  return !!host && PREVIEW_ZONES.some((z) => host === z || host.endsWith(`.${z}`));
}

function matchesConfiguredPreviewHost(raw: string | null | undefined): boolean {
  const extra = (process.env['PREVIEW_SESSION_HOSTS'] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!extra.length || !raw) return false;
  const first = raw.split(',')[0]?.trim().toLowerCase() ?? '';
  const hostOnly = extractHost(first);
  return extra.some((allowed) => allowed === first || allowed === hostOnly);
}

function inLovableSandbox(): boolean {
  const v = (process.env['LOVABLE_SANDBOX'] ?? '').toLowerCase();
  return v === '1' || v === 'true';
}

function configuredPublicOrigin(): string {
  const raw = process.env['VITE_PUBLIC_URL']?.trim() || PUBLIC_ORIGIN;
  return raw ? raw.replace(/\/+$/, '') : '';
}

function isNonPreviewProdHost(host: string): boolean {
  return Boolean(host) && !isPreviewHost(host) && !LOOPBACK_HOSTS.has(host);
}

// 仅 Lovable 预览域名（内嵌在编辑器 iframe 中）需要 SameSite=None + Partitioned 才能保持登录态；正式域名保持严格 SameSite=Lax。
// 生产域名配置存在时（且未显式设 ALLOW_PREVIEW_FORWARDED_HOST=1），严禁轻信伪造的 X-Forwarded-Host 启用预览模式或 x-xiansuo-session。
export function isPreviewRequest(request: Request | null): boolean {
  if (!request) return false;
  const xfh = request.headers.get('x-forwarded-host');
  const host = request.headers.get('host');
  let urlHost = '';
  let urlHostPort = '';
  try { const u = new URL(request.url); urlHost = u.hostname.toLowerCase(); urlHostPort = u.host.toLowerCase(); } catch { /* ignore */ }

  const allowForwarded = process.env['ALLOW_PREVIEW_FORWARDED_HOST'] === '1';
  const prodHost = extractHost(configuredPublicOrigin());
  const prodLocked = isNonPreviewProdHost(prodHost) && !allowForwarded;
  const directHost = extractHost(host || urlHost);
  const trustXfh = allowForwarded || (!prodLocked && !isNonPreviewProdHost(directHost));

  if (trustXfh && isPreviewHost(xfh)) return true;
  if (!prodLocked && (isPreviewHost(host) || isPreviewHost(urlHost))) return true;

  const effectiveHost = extractHost((trustXfh ? xfh : null) || host || urlHost);
  if (LOOPBACK_HOSTS.has(effectiveHost)) {
    if (prodLocked) return false;
    if (isPreviewHost(request.headers.get('origin')) || isPreviewHost(request.headers.get('referer'))) return true;
    if ((trustXfh && matchesConfiguredPreviewHost(xfh)) || matchesConfiguredPreviewHost(host) || matchesConfiguredPreviewHost(urlHostPort)) return true;
    return inLovableSandbox();
  }
  return false;
}

// wechat 同站 Cookie 模式的 Origin CSRF 校验：当请求带 Origin 头时，必须与当前请求源或 VITE_PUBLIC_URL 一致（预览域名内嵌请求仅在非生产预览态放行）。
export function wechatOriginAllowed(request: Request): boolean {
  const rawOrigin = request.headers.get('origin')?.trim();
  if (!rawOrigin) return true;
  let origin: string;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    origin = parsed.origin.toLowerCase();
  } catch {
    return false;
  }

  const allowed = new Set<string>();
  let reqProto = '';
  try {
    const u = new URL(request.url);
    allowed.add(u.origin.toLowerCase());
    reqProto = u.protocol.toLowerCase();
  } catch { /* ignore */ }

  const pub = configuredPublicOrigin();
  if (pub) {
    try {
      allowed.add(new URL(pub).origin.toLowerCase());
    } catch { /* ignore */ }
  }

  const host = request.headers.get('host')?.split(',')[0]?.trim().toLowerCase();
  if (host) {
    const xfp = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    // 禁止通过伪造 x-forwarded-proto: http 对 https 请求做协议降级；仅允许反向代理把本地 http 升级为 https。
    const proto = reqProto === 'https:' ? 'https:' : xfp === 'https' ? 'https:' : reqProto;
    if (proto === 'http:' || proto === 'https:') {
      try {
        allowed.add(new URL(`${proto}//${host}`).origin.toLowerCase());
      } catch { /* ignore */ }
    }
  }

  if (allowed.has(origin)) return true;
  if (isPreviewRequest(request) && isPreviewHost(origin)) return true;
  return false;
}

function tryGetRequest(): Request | null {
  try { return getRequest(); } catch { return null; }
}

function hasSessionCookie(request: Request): boolean {
  const raw = request.headers.get('cookie');
  if (!raw) return false;
  return raw.split(';').some((part) => {
    const name = part.split('=')[0]?.trim();
    return name === SESSION_COOKIE || name === `${SESSION_COOKIE}.0`;
  });
}

function requireSessionSecret(): string {
  const password = process.env['SESSION_SECRET'];
  if (!password || password.length < 32) throw new Error('SESSION_SECRET 未配置（至少 32 位）');
  return password;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  try {
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

async function previewHmacKey(): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey('raw', enc.encode(`xiansuo-preview-session:${requireSessionSecret()}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signPreviewToken(userId: string, version: number, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  const enc = new TextEncoder();
  const payload = toBase64Url(enc.encode(JSON.stringify({ u: userId, v: version, exp: nowSec + PREVIEW_TOKEN_TTL_SEC })));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await previewHmacKey(), enc.encode(payload)));
  return `${payload}.${toBase64Url(sig)}`;
}

async function verifyPreviewToken(token: string, nowSec = Math.floor(Date.now() / 1000)): Promise<{ ok: true; userId: string; version: number } | { ok: false; reason: 'bad_format' | 'bad_sig' | 'expired' }> {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return { ok: false, reason: 'bad_format' };
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const sigBytes = fromBase64Url(sigB64);
  const payloadBytes = fromBase64Url(payloadB64);
  if (!sigBytes || !payloadBytes) return { ok: false, reason: 'bad_format' };
  const valid = await crypto.subtle.verify('HMAC', await previewHmacKey(), sigBytes, new TextEncoder().encode(payloadB64));
  if (!valid) return { ok: false, reason: 'bad_sig' };
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder().decode(payloadBytes)); } catch { return { ok: false, reason: 'bad_format' }; }
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'bad_format' };
  const { u, v, exp } = parsed as { u?: unknown; v?: unknown; exp?: unknown };
  if (typeof u !== 'string' || !u || typeof v !== 'number' || !Number.isInteger(v) || typeof exp !== 'number') return { ok: false, reason: 'bad_format' };
  if (exp <= nowSec) return { ok: false, reason: 'expired' };
  return { ok: true, userId: u, version: v };
}

async function checkAccountVersion(userId: string, version: number): Promise<boolean> {
  const { pool } = await import('./selfhost-db.server');
  const row = await pool().query<{ session_version: number }>('SELECT session_version FROM public.workbench_accounts WHERE id = $1', [userId]);
  return row.rows[0]?.session_version === version;
}

function sessionConfig(request: Request | null = tryGetRequest()) {
  const password = requireSessionSecret();
  const cookie = isPreviewRequest(request)
    ? { httpOnly: true, secure: true, sameSite: 'none' as const, partitioned: true, path: '/' }
    : { httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/' };
  return { password, name: SESSION_COOKIE, maxAge: 60 * 60 * 24 * 30, cookie };
}
// 会话 Cookie 里除了用户编号还带一个“登录批次”；退出登录会让账号换到下一批，之前发出去的 Cookie（包括被拷走的）随即作废。
type SessionData = { userId?: string; v?: number };
export async function sessionUserId(request?: Request): Promise<string | null> {
  const req = request ?? tryGetRequest();
  // 没有带会话 Cookie 时直接返回未登录，避免匿名读取触发框架回写空 Cookie 覆盖刚完成的登录。
  if (!req || hasSessionCookie(req)) {
    const s = await useSession<SessionData>(sessionConfig(req));
    const userId = s.data.userId;
    if (typeof userId === 'string') {
      const ok = await checkAccountVersion(userId, typeof s.data.v === 'number' ? s.data.v : 1);
      if (ok) {
        setLogContextUser(userId);
        return userId;
      }
    }
  }
  // 仅预览环境且浏览器未回传有效 Cookie 时，回退校验短期 HMAC 通行证；正式域名完全忽略此请求头。
  if (req && isPreviewRequest(req)) {
    const headerToken = req.headers.get(PREVIEW_SESSION_HEADER)?.trim();
    if (headerToken) {
      const verified = await verifyPreviewToken(headerToken);
      if (!verified.ok) { log('warn', 'session.preview_rejected', { reason: verified.reason }); return null; }
      if (await checkAccountVersion(verified.userId, verified.version)) {
        setLogContextUser(verified.userId);
        return verified.userId;
      }
      log('warn', 'session.preview_rejected', { reason: 'revoked' });
    }
  }
  return null;
}
export async function setSessionUser(userId: string, version: number): Promise<string | undefined> {
  const req = tryGetRequest();
  const s = await useSession<SessionData>(sessionConfig(req));
  await s.update({ userId, v: version });
  return isPreviewRequest(req) ? signPreviewToken(userId, version) : undefined;
}
export async function endSession(): Promise<void> {
  const req = tryGetRequest();
  const userId = await sessionUserId(req ?? undefined);
  if (userId) { const { pool } = await import('./selfhost-db.server'); await pool().query('UPDATE public.workbench_accounts SET session_version = session_version + 1 WHERE id = $1', [userId]); }
  if (!req || hasSessionCookie(req)) {
    const s = await useSession<SessionData>(sessionConfig(req));
    await s.clear();
  }
}

// 本机单人模式没有登录，“能访问到的人就是机主”。所以只认从本机地址直接打开的请求：
// 浏览器里别的网站发来的、或经别的域名 / 公网地址进来的，一律不认。命令行和 Agent 客户端不带来源，照常可用。
const hostOf = (v: string) => v.trim().toLowerCase().replace(/:\d+$/, '');
export function localRequestAllowed(request: Request): boolean {
  const extra = (process.env['LOCAL_ALLOWED_HOSTS'] ?? '').split(',').map(hostOf).filter(Boolean);
  const ok = (h: string) => ['localhost', '127.0.0.1', '[::1]', ...extra].includes(hostOf(h));
  let urlHost = ''; try { urlHost = new URL(request.url).host; } catch { return false; }
  const host = request.headers.get('host') ?? urlHost;
  if (!ok(host) || !ok(urlHost)) return false;
  const forwarded = request.headers.get('x-forwarded-host');
  if (forwarded && !forwarded.split(',').every(ok)) return false;
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = request.headers.get('origin');
  if (origin) { try { if (new URL(origin).host.toLowerCase() !== host.trim().toLowerCase()) return false; } catch { return false; } }
  return true;
}

export async function resolveCaller(request: Request): Promise<Caller | null> {
  const caps = serverCapabilities();
  if (caps.isLocal && !localRequestAllowed(request)) return null;
  if (caps.isCloud) {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
    const url = process.env['SUPABASE_URL']; const key = process.env['SUPABASE_PUBLISHABLE_KEY'];
    if (!token || token.split('.').length !== 3 || !url || !key) return null;
    const db = createClient<WorkbenchDatabase>(url, key, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } });
    const claims = await db.auth.getClaims(token);
    const sub = claims.data?.claims.sub;
    if (claims.error || !sub) return null;
    setLogContextUser(sub);
    return { db, userId: sub };
  }
  // 自己的服务器靠同站 Cookie 认人：挡掉别的网站发起的请求（同时校验 sec-fetch-site 与 Origin）。
  if (request.headers.get('sec-fetch-site') === 'cross-site') return null;
  if (!caps.isLocal && !wechatOriginAllowed(request)) return null;
  const userId = caps.isLocal ? LOCAL_USER_ID : await sessionUserId(request);
  if (!userId) return null;
  setLogContextUser(userId);
  const { selfDb } = await import('./selfhost-db.server');
  return { db: selfDb(userId), userId };
}

// 外部 Agent（经 /mcp 进来）的身份：令牌已由接入层验过签名，这里再确认授权没被撤销，并给出只能读写这个人数据的入口。
interface AgentAuth { getUserId(): string | undefined; getToken(): string | undefined; getClaims(): Record<string, unknown> | undefined }
export async function agentCaller(auth: AgentAuth): Promise<Caller | null> {
  const caps = serverCapabilities();
  if (!caps.mcpAllowed) return null;
  if (caps.isLocal) {
    let request: Request; try { request = getRequest(); } catch { return null; }
    if (!localRequestAllowed(request)) return null;
    setLogContextUser(LOCAL_USER_ID);
    const { selfDb } = await import('./selfhost-db.server'); return { db: selfDb(LOCAL_USER_ID), userId: LOCAL_USER_ID };
  }
  const userId = auth.getUserId(); const token = auth.getToken();
  if (!userId || !token) return null;
  if (caps.isCloud) {
    const url = process.env['SUPABASE_URL']; const key = process.env['SUPABASE_PUBLISHABLE_KEY'];
    if (!url || !key) return null;
    setLogContextUser(userId);
    return { db: createClient<WorkbenchDatabase>(url, key, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } }), userId };
  }
  const gid = auth.getClaims()?.['gid'];
  const { grantIsLive } = await import('@/cloud/oauth-server.server');
  if (typeof gid !== 'string' || !(await grantIsLive(userId, gid))) return null;
  setLogContextUser(userId);
  const { selfDb } = await import('./selfhost-db.server');
  return { db: selfDb(userId), userId };
}
