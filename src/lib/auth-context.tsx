import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { supabase } from '@/integrations/supabase/client';
import { getAccount, signOut } from './account.functions';
import { CLIENT_AUTH_MODE, type Account, type AuthMode } from './hosting';
import { onAuthError, writePreviewSessionToken } from './preview-session';

// askLogin：没登录的人一动手（交给 AI、上传、保存、对话）就弹登录窗；reason 是窗里那句“为什么要登录”。
interface AuthState { user: Account | null; ready: boolean; mode: AuthMode; logout: () => Promise<void>; refresh: () => Promise<Account | null>; loginReason: string | null; askLogin: (reason?: string) => void; closeLogin: () => void }
const AuthContext = createContext<AuthState>({ user: null, ready: false, mode: CLIENT_AUTH_MODE, logout: async () => {}, refresh: async () => null, loginReason: null, askLogin: () => {}, closeLogin: () => {} });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<Account | null>(null); const [ready, setReady] = useState(false);
  const [loginReason, setLoginReason] = useState<string | null>(null);
  const askLogin = useCallback((reason = '登录后继续') => setLoginReason(reason), []);
  const closeLogin = useCallback(() => setLoginReason(null), []);
  const router = useRouter(); const qc = useQueryClient();
  const fetchAccount = useServerFn(getAccount); const endSession = useServerFn(signOut);
  const hasCloud = Boolean(import.meta.env['VITE_SUPABASE_URL'] && import.meta.env['VITE_SUPABASE_PUBLISHABLE_KEY']);
  const cloud = CLIENT_AUTH_MODE === 'cloud';
  const userRef = useRef<Account | null>(null);
  userRef.current = user;
  const verifyingRef = useRef<Promise<void> | null>(null);

  // 自己的服务器 / 本机模式：问服务端“我是谁”。
  const refresh = useCallback(async () => {
    if (cloud) return null;
    const account = await fetchAccount().catch(() => null);
    if (!account) writePreviewSessionToken(null);
    setUser(account); setReady(true);
    void router.invalidate();
    return account;
  }, [cloud, fetchAccount, router]);

  useEffect(() => {
    if (!cloud) { void refresh(); return; }
    if (!hasCloud) { setReady(true); return; }
    let live = true;
    void supabase.auth.getUser().then(({ data }) => { if (live) { setUser(data.user ? { id: data.user.id, email: data.user.email } : null); setReady(true); } });
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (!['SIGNED_IN', 'SIGNED_OUT', 'USER_UPDATED'].includes(event)) return;
      setUser(session?.user ? { id: session.user.id, email: session.user.email } : null); setReady(true);
      if (event === 'SIGNED_OUT') qc.clear(); else void qc.invalidateQueries();
      void router.invalidate();
    });
    return () => { live = false; data.subscription.unsubscribe(); };
  }, [cloud, refresh, router, qc]);

  // 某次接口返回未登录时，先向服务端核验一次，避免偶发失败误弹窗或连环弹窗。
  useEffect(() => {
    if (cloud || CLIENT_AUTH_MODE === 'local') return;
    return onAuthError((reason) => {
      if (!userRef.current || verifyingRef.current) return;
      verifyingRef.current = (async () => {
        const account = await fetchAccount().catch(() => null);
        if (account) { setUser(account); return; }
        writePreviewSessionToken(null);
        await qc.cancelQueries(); qc.clear();
        setUser(null);
        setLoginReason(reason ?? '登录状态已失效，请重新登录后继续');
      })().finally(() => { verifyingRef.current = null; });
    });
  }, [cloud, fetchAccount, qc]);

  const logout = async () => {
    await qc.cancelQueries(); qc.clear();
    try {
      if (cloud && hasCloud) await supabase.auth.signOut(); else if (!cloud) await endSession();
    } finally {
      writePreviewSessionToken(null);
    }
    if (CLIENT_AUTH_MODE !== 'local') setUser(null);
    await router.navigate({ to: '/auth', replace: true });
  };
  return <AuthContext.Provider value={{ user, ready, mode: CLIENT_AUTH_MODE, logout, refresh, loginReason: user ? null : loginReason, askLogin, closeLogin }}>{children}</AuthContext.Provider>;
}
export const useAuth = () => useContext(AuthContext);
