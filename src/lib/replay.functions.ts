// 事件溯源与四板块历史回放服务端函数（全部经 requireUser 校验身份并按 owner 隔离）。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import type { ReplayBoard, ReplayTimelineNode } from './replay-trace';
import { requireUser } from './require-user';

type JsonRecord = Record<string, Json | undefined>;

export interface SerializedReplaySnapshotBundle {
  code: string;
  board: ReplayBoard;
  title: string;
  summary: string;
  capturedAt: string;
  exact: boolean;
  targetId: string;
  timeline: ReplayTimelineNode[];
  workspace: {
    activeTaskId: string;
    tasks: JsonRecord[];
    results: JsonRecord[];
    playbooks: JsonRecord[];
    versions: JsonRecord[];
    materials: JsonRecord[];
    memories: JsonRecord[];
    taskMeta: JsonRecord;
    kbFolders: string[];
    highlightPlaybookId?: string;
    highlightMaterialId?: string;
  };
}

const listReplayTracesInputSchema = z
  .object({
    board: z.enum(['all', 'task', 'tasks', 'playbooks', 'materials']).default('all'),
    taskId: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(200).default(60),
  })
  .default({ board: 'all', limit: 60 });

export const listReplayTracesFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => listReplayTracesInputSchema.parse(d ?? {}))
  .handler(async ({ data, context }) => {
    const { listReplayEntries } = await import('./replay-trace.server');
    return listReplayEntries(context.supabase, context.userId, {
      board: data.board,
      ...(data.taskId ? { taskId: data.taskId } : {}),
      limit: data.limit,
    });
  });

export const getReplaySnapshotFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ code: z.string().trim().min(4).max(80) }).parse(d))
  .handler(async ({ data, context }): Promise<SerializedReplaySnapshotBundle | null> => {
    const { resolveReplaySnapshot } = await import('./replay-trace.server');
    const snap = await resolveReplaySnapshot(context.supabase, context.userId, data.code);
    return snap as unknown as SerializedReplaySnapshotBundle | null;
  });

export const listTaskReplayTimelineFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ taskId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { listTaskReplayTimeline } = await import('./replay-trace.server');
    return listTaskReplayTimeline(context.supabase, context.userId, data.taskId);
  });
