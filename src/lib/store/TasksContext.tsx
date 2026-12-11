import { createContext, useContext } from 'react';
import type { Tables } from '@/integrations/supabase/types';
import type { ResultItem } from '@/lib/mock/types';
import type { RemarkInput } from '@/lib/remark-graph';
import type { KbSettings } from '@/lib/settings-shape';
import type { LayoutChange } from '@/lib/task-tree';
import type { ImageRef, TaskState, UserAction } from '@/lib/workbench-engine';
import type { getWorkspace } from '@/lib/workbench.functions';

export type WorkspaceSnapshot = Awaited<ReturnType<typeof getWorkspace>>;
export type TaskRecord = Tables<'workbench_tasks'>;
export type TaskMetaEntry = KbSettings['taskMeta'][string];

export interface AiRunState {
  active: boolean;
  status: string;
  text: string;
  trace: { text: string; at: string }[];
}

export interface TasksContextValue {
  currentId: string;
  activeTaskId: string;
  task: TaskState;
  hasTask: boolean;
  tasks: TaskRecord[];
  results: ResultItem[];
  taskMeta: Record<string, TaskMetaEntry>;
  busy: boolean;
  pendingCount: number;
  hasMore: boolean;
  ai: AiRunState;
  submit: (input: string, opts?: { playbookId?: string | null; sample?: boolean; materialIds?: string[]; images?: ImageRef[] }) => Promise<string | null>;
  act: (action: UserAction, remarks?: RemarkInput[]) => Promise<boolean>;
  runUnderstandNow: (opts?: { allowBuiltinFallback?: boolean }) => Promise<void>;
  runStepNow: (opts?: { allowBuiltinFallback?: boolean }) => Promise<void>;
  updateResult: (id: string, content: string) => Promise<boolean>;
  removeTasks: (ids: string[], withFiles: boolean) => Promise<boolean>;
  removeResult: (id: string) => Promise<boolean>;
  changeLayout: (changes: LayoutChange[], reason?: string) => Promise<boolean>;
  loadMore: () => Promise<void>;
}

export const TasksContext = createContext<TasksContextValue | null>(null);
export const TasksProvider = TasksContext.Provider;

export function useTasksStore(): TasksContextValue {
  const ctx = useContext(TasksContext);
  if (!ctx) throw new Error('缺少工作台');
  return ctx;
}
