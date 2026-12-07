import { createMiddleware } from '@tanstack/react-start';
import { getRequest, setResponseHeader } from '@tanstack/react-start/server';

// 所有需要登录的服务端函数都用它：云端验登录令牌，自己的服务器验会话，本机模式固定为机主。
export const requireUser = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  try { setResponseHeader('cache-control', 'no-store'); } catch { /* 非请求上下文忽略 */ }
  const { resolveCaller } = await import('./caller.server');
  const caller = await resolveCaller(getRequest());
  if (!caller) throw new Error('Unauthorized');
  return next({ context: { supabase: caller.db, userId: caller.userId } });
});
