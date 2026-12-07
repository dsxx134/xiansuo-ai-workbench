import { setResponseHeader } from '@tanstack/react-start/server';
import { LOCAL_USER_ID, endSession, sessionUserId } from './caller.server';
import { serverAuthMode, type Account } from './hosting';

export async function currentAccount(): Promise<Account | null> {
  try { setResponseHeader('cache-control', 'no-store'); } catch { /* 非请求上下文忽略 */ }
  const mode = serverAuthMode();
  if (mode === 'local') return { id: LOCAL_USER_ID };
  if (mode !== 'wechat') return null;
  const id = await sessionUserId();
  return id ? { id } : null;
}

export async function signOutAccount(): Promise<void> { if (serverAuthMode() === 'wechat') await endSession(); }
