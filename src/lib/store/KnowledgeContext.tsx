import { createContext, useContext } from 'react';
import type { ImportedMaterial } from '@/lib/csv';
import type { Conflict } from '@/lib/knowledge-conflict';
import type { getWorkspace } from '@/lib/workbench.functions';

type WorkspaceSnapshot = Awaited<ReturnType<typeof getWorkspace>>;

export type Material = WorkspaceSnapshot['materials'][number];
export type MaterialDraft = {
  id?: string;
  kind: 'business' | 'client';
  category: string;
  title: string;
  content: string;
  alias: string;
  real_name: string;
  expectedUpdatedAt?: string;
};

export interface KnowledgeContextValue {
  materials: Material[];
  trashedMaterials: Material[];
  kbPaths: string[];
  kbFolders: string[];
  conflicts: Conflict[];
  addFolder: (path: string) => Promise<boolean>;
  addFile: (file: File, opts?: { allowTruncate?: boolean; category?: string }) => Promise<string | null>;
  saveMaterial: (m: MaterialDraft) => Promise<boolean>;
  removeMaterial: (id: string) => Promise<boolean>;
  importClients: (rows: ImportedMaterial[], source: string) => Promise<number>;
  removeMaterials: (ids: string[]) => Promise<boolean>;
  removeCategory: (path: string) => Promise<boolean>;
  restoreMaterials: (ids: string[]) => Promise<boolean>;
  purgeMaterials: (ids: string[]) => Promise<boolean>;
  emptyTrash: () => Promise<boolean>;
  createKnowledgeFile: (input: { title: string; content: string; category: string; source?: string; path?: string }) => Promise<boolean>;
  suggestKnowledgePlacement: (input: { title: string; content: string }) => Promise<{ category: string; isNewFolder: boolean; reason: string; alternatives: string[] } | null>;
}

export const KnowledgeContext = createContext<KnowledgeContextValue | null>(null);
export const KnowledgeProvider = KnowledgeContext.Provider;

export function useKnowledgeStore(): KnowledgeContextValue {
  const ctx = useContext(KnowledgeContext);
  if (!ctx) throw new Error('缺少工作台');
  return ctx;
}
