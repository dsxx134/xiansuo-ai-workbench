import { createContext, useContext } from 'react';
import type { PrimaryEngineConfig } from '@/lib/device-bridge';
import type { AuthMode } from '@/lib/hosting';
import type { KbSettings } from '@/lib/settings-shape';

export type KbState = KbSettings;

export interface SessionContextValue {
  userId: string | null;
  userEmail: string | null;
  workspaceName: string;
  authMode: AuthMode;
  askLogin: (reason?: string) => void;
  primaryEngine: PrimaryEngineConfig;
  kb: KbState;
  demoMode: boolean;
  setDemoMode: (on: boolean) => Promise<void>;
  mask: (text: string) => string;
  saveStatus: string;
  refresh: () => Promise<void>;
  wipeAll: () => Promise<boolean>;
}

export const SessionContext = createContext<SessionContextValue | null>(null);
export const SessionProvider = SessionContext.Provider;

export function useSessionStore(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('缺少工作台');
  return ctx;
}
