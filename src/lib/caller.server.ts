// 判断“是谁在请求”，并给出只能读写这个人数据的数据库入口。三种运行方式共用这一个出口。
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { useSession } from '@tanstack/react-start/server';
import type { Database } from '@/integrations/supabase/types';
import { serverAuthMode } from './hosting';

export type Db = SupabaseClient<Database>;
export interface Caller { db: Db; userId: string }
export const LOCAL_USER_ID = '00000000-0000-4000-8000-000000000001';

function sessionConfig() {
  const password = process.env['SESSION_SECRET'];
  if (!password || password.length < 32) throw new Error('SESSION_SECRET 未配置（至少 32 位）');
  return { password, name: 'xiansuo-work', maxAge: 60 * 60 * 24 * 30, cookie: { httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/' } };
}
export async function sessionUserId(): Promise<string | null> {
  const s = await useSession<{ userId?: string }>(sessionConfig());
  return typeof s.data.userId === 'string' ? s.data.userId : null;
}
export async function setSessionUser(userId: string | null): Promise<void> {
  const s = await useSession<{ userId?: string }>(sessionConfig());
  if (userId) await s.update({ userId }); else await s.clear();
}

export async function resolveCaller(request: Request): Promise<Caller | null> {
  const mode = serverAuthMode();
  if (mode === 'cloud') {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
    const url = process.env['SUPABASE_URL']; const key = process.env['SUPABASE_PUBLISHABLE_KEY'];
    if (!token || token.split('.').length !== 3 || !url || !key) return null;
    const db = createClient<Database>(url, key, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } });
    const claims = await db.auth.getClaims(token);
    const sub = claims.data?.claims.sub;
    return claims.error || !sub ? null : { db, userId: sub };
  }
  // 自己的服务器靠同站 Cookie 认人：挡掉别的网站发起的请求。
  if (request.headers.get('sec-fetch-site') === 'cross-site') return null;
  const userId = mode === 'local' ? LOCAL_USER_ID : await sessionUserId();
  if (!userId) return null;
  const { selfDb } = await import('./selfhost-db.server');
  return { db: selfDb(userId), userId };
}
