import { createContext, useContext } from 'react';
import type { KbSettings } from '@/lib/settings-shape';
import type { getWorkspace } from '@/lib/workbench.functions';

type WorkspaceSnapshot = Awaited<ReturnType<typeof getWorkspace>>;

export interface AdoptSopOptions {
  mode: 'new' | 'version' | 'original' | 'skill' | 'save_skills';
  title?: string;
  targetId?: string;
  force?: boolean;
  saveSkills?: { proposalId?: string; name: string; content: string; stepIds: string[] }[];
}

export interface MethodologyContextValue {
  playbooks: WorkspaceSnapshot['playbooks'];
  versions: WorkspaceSnapshot['versions'];
  systemDefaultSops: KbSettings['systemDefaultSops'];
  adoptSop: (o: AdoptSopOptions) => Promise<{ ok: boolean; similar: { id: string; title: string }[] }>;
  removePlaybook: (id: string) => Promise<boolean>;
}

export const MethodologyContext = createContext<MethodologyContextValue | null>(null);
export const MethodologyProvider = MethodologyContext.Provider;

export function useMethodologyStore(): MethodologyContextValue {
  const ctx = useContext(MethodologyContext);
  if (!ctx) throw new Error('缺少工作台');
  return ctx;
}
