import { createContext, useContext } from 'react';
import type { MemoryCategory } from '@/lib/memory-preferences';
import type { getWorkspace } from '@/lib/workbench.functions';

type WorkspaceSnapshot = Awaited<ReturnType<typeof getWorkspace>>;

export type MemoryItem = WorkspaceSnapshot['memories'][number];
export type SaveMemoryInput = {
  id?: string;
  playbookId?: string | null;
  playbookTitle?: string;
  stepId?: string;
  stepTitle?: string;
  category?: string;
  rule: string;
  rationale?: string;
  enabled?: boolean;
  signal?: 'positive' | 'negative';
  exemplarRef?: string;
  exemplarSnippet?: string;
  taskId?: string | null;
  target?: 'preference' | 'sop' | 'knowledge' | 'skill';
  status?: 'pending' | 'confirmed';
  said?: string;
};
export type SettleMemoryInput = {
  id: string;
  status?: 'pending' | 'confirmed' | 'dismissed';
  enabled?: boolean;
  rule?: string;
  category?: MemoryCategory;
};
export type AdoptMemoryInput = {
  id: string;
  playbookId?: string;
  newSopTitle?: string;
  rule?: string;
  category?: MemoryCategory;
};

export interface TuningContextValue {
  memories: MemoryItem[];
  saveMemory: (m: SaveMemoryInput) => Promise<boolean>;
  settleMemory: (m: SettleMemoryInput) => Promise<boolean>;
  adoptMemoryToSop: (m: AdoptMemoryInput) => Promise<{ playbookTitle: string; version: number; stepTitle: string; changed: boolean } | null>;
  removeMemory: (id: string) => Promise<boolean>;
}

export const TuningContext = createContext<TuningContextValue | null>(null);
export const TuningProvider = TuningContext.Provider;

export function useTuningStore(): TuningContextValue {
  const ctx = useContext(TuningContext);
  if (!ctx) throw new Error('缺少工作台');
  return ctx;
}
