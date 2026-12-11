// 四板块治理自检服务端函数（仅 requireUser 登录后可调；所有清理动作均须机主本人点击触发）。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireUser } from './require-user';

export const getWorkbenchAuditFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const { runWorkbenchAudit } = await import('./workbench-audit.server');
    return runWorkbenchAudit({ db: context.supabase, userId: context.userId });
  });

export const retargetMisroutedTuningsFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(50) }).parse(d))
  .handler(async ({ data, context }) => {
    const { retargetMisroutedTunings } = await import('./workbench-audit.server');
    return retargetMisroutedTunings({ db: context.supabase, userId: context.userId }, data.ids);
  });

export const cleanOrphanTaskMetaFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const { cleanOrphanTaskMeta } = await import('./workbench-audit.server');
    return cleanOrphanTaskMeta({ db: context.supabase, userId: context.userId });
  });

export const supersedeOldKnowledgeDocFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ ids: z.array(z.string().uuid()).min(1).max(50) }).parse(d))
  .handler(async ({ data, context }) => {
    const { supersedeOldKnowledgeDoc } = await import('./workbench-audit.server');
    return supersedeOldKnowledgeDoc({ db: context.supabase, userId: context.userId }, data.ids);
  });

export const cleanEmptyFoldersFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        paths: z.array(z.string().min(1).max(130)).max(50).optional(),
      })
      .optional()
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { cleanEmptyFolders } = await import('./workbench-audit.server');
    return cleanEmptyFolders({ db: context.supabase, userId: context.userId }, data?.paths);
  });

export const createAuditRepairTaskFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        board: z.enum(['sop', 'skill', 'knowledge', 'tasks']).nullable().optional(),
        forceNew: z.boolean().optional(),
      })
      .optional()
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { createAuditRepairTask } = await import('./workbench-audit.server');
    return createAuditRepairTask(
      { db: context.supabase, userId: context.userId },
      { board: data?.board ?? null, forceNew: Boolean(data?.forceNew) },
    );
  });

export const applyTaskTitleFixesFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        items: z
          .array(z.object({ id: z.string().uuid(), title: z.string().min(1).max(40) }))
          .min(1)
          .max(100),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { applyTaskTitleFixes } = await import('./workbench-audit.server');
    return applyTaskTitleFixes({ db: context.supabase, userId: context.userId }, data.items);
  });

export const cleanDuplicateTasksFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        ids: z.array(z.string().uuid()).min(1).max(50),
        mode: z.enum(['archive', 'delete']).default('archive'),
        reparentMap: z.record(z.string().uuid(), z.string().uuid()).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { cleanDuplicateTasks } = await import('./workbench-audit.server');
    return cleanDuplicateTasks({ db: context.supabase, userId: context.userId }, data);
  });
