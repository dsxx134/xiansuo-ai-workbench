import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { supabase } from '@/integrations/supabase/client';
import { getAccount, signOut } from './account.functions';
import { CLIENT_AUTH_MODE, type Account, type AuthMode } from './hosting';

interface AuthState { user: Account | null; ready: boolean; mode: AuthMode; logout: () => Promise<void>; refresh: () => Promise<void> }
const AuthContext = createContext<AuthState>({ user: null, ready: false, mode: CLIENT_AUTH_MODE, logout: async () => {}, refresh: async () => {} });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<Account | null>(null); const [ready, setReady] = useState(false);
  const router = useRouter(); const qc = useQueryClient();
  const fetchAccount = useServerFn(getAccount); const endSession = useServerFn(signOut);
  const cloud = CLIENT_AUTH_MODE === 'cloud';

  // 自己的服务器 / 本机模式：问服务端“我是谁”。
  const refresh = useCallback(async () => {
    if (cloud) return;
    const account = await fetchAccount().catch(() => null);
    setUser(account); setReady(true);
    void router.invalidate();
  }, [cloud, fetchAccount, router]);

  useEffect(() => {
    if (!cloud) { void refresh(); return; }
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

  const logout = async () => {
    await qc.cancelQueries(); qc.clear();
    if (cloud) await supabase.auth.signOut(); else await endSession();
    if (CLIENT_AUTH_MODE !== 'local') setUser(null);
    await router.navigate({ to: '/auth', replace: true });
  };
  return <AuthContext.Provider value={{ user, ready, mode: CLIENT_AUTH_MODE, logout, refresh }}>{children}</AuthContext.Provider>;
}
export const useAuth = () => useContext(AuthContext);
