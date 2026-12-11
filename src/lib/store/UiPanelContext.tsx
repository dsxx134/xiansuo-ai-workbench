import { createContext, useContext } from 'react';
import type { SkillViewPref, SopViewPref } from '@/lib/board-filters';
import type { ChatSessionRecord } from '@/lib/chat-sessions';
import type { ViewPrefs } from '@/lib/settings-shape';
import type { LayoutChange, TaskViewPref } from '@/lib/task-tree';
import type { ImageRef, WorkflowStep } from '@/lib/workbench-engine';
import type { getWorkspace } from '@/lib/workbench.functions';

type WorkspaceSnapshot = Awaited<ReturnType<typeof getWorkspace>>;

export type Surface = 'home' | 'tasks' | 'sop' | 'knowledge';
export type ChatMessage = WorkspaceSnapshot['chat'][number];
export interface ChatHandoff {
  target: 'sop' | 'knowledge' | 'tasks';
  title: string;
  prompt: string;
  taskId?: string;
  playbookId?: string | null;
}
export interface ReturnToLink {
  taskId: string;
  label: string;
  confirm: boolean;
}
export interface SopProposal {
  mode: 'create' | 'update';
  playbookId: string | null;
  title: string;
  purpose: string;
  note: string;
  steps: WorkflowStep[];
}
export interface SopDraftSeed {
  title: string;
  purpose: string;
  note: string;
  steps: WorkflowStep[];
}
export interface AssistantState {
  busy: boolean;
  status: string;
  partial: string;
  pending: string;
}

export interface UiPanelContextValue {
  composer: string;
  setComposer: (v: string) => void;
  returnTo: ReturnToLink | null;
  setReturnTo: (r: ReturnToLink | null) => void;
  chatHandoff: ChatHandoff | null;
  setChatHandoff: (h: ChatHandoff | null) => void;
  chat: ChatMessage[];
  chatSessions: ChatSessionRecord[];
  syncChatSessions: (sessions: ChatSessionRecord[]) => void;
  assistant: AssistantState;
  ask: (
    surface: Surface,
    text: string,
    focus?: {
      taskId?: string | null;
      playbookId?: string | null;
      sessionId?: string | null;
      sessionTitle?: string;
      materialIds?: string[];
      images?: ImageRef[];
      forceBuiltin?: boolean;
    },
  ) => Promise<string | null>;
  stopAsk: () => void;
  resetChat: () => Promise<void>;
  layoutProposal: LayoutChange[] | null;
  setLayoutProposal: (p: LayoutChange[] | null) => void;
  taskPlan: { create: string[]; remove: string[] } | null;
  setTaskPlan: (p: { create: string[]; remove: string[] } | null) => void;
  sopProposal: SopProposal | null;
  setSopProposal: (p: SopProposal | null) => void;
  sopDraft: SopDraftSeed | null;
  setSopDraft: (d: SopDraftSeed | null) => void;
  viewPrefs: ViewPrefs;
  saveViewPref: <B extends 'tasks' | 'playbooks' | 'skills'>(
    board: B,
    pref: (B extends 'tasks' ? TaskViewPref : B extends 'playbooks' ? SopViewPref : SkillViewPref) | null,
  ) => Promise<boolean>;
}

export const UiPanelContext = createContext<UiPanelContextValue | null>(null);
export const UiPanelProvider = UiPanelContext.Provider;

export function useUiPanelStore(): UiPanelContextValue {
  const ctx = useContext(UiPanelContext);
  if (!ctx) throw new Error('缺少工作台');
  return ctx;
}
