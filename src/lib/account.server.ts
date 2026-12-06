import { LOCAL_USER_ID, sessionUserId, setSessionUser } from './caller.server';
import { serverAuthMode, type Account } from './hosting';

export async function currentAccount(): Promise<Account | null> {
  const mode = serverAuthMode();
  if (mode === 'local') return { id: LOCAL_USER_ID };
  if (mode !== 'wechat') return null;
  const id = await sessionUserId();
  return id ? { id } : null;
}

export async function signOutAccount(): Promise<void> { if (serverAuthMode() === 'wechat') await setSessionUser(null); }
