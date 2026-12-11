// 知识库非破坏行内改名与 AI 智能命名的服务端函数。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireUser } from './require-user';

export const renameKnowledgeFileFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid(), title: z.string().trim().min(1).max(120) }).parse(d))
  .handler(async ({ data, context }) => {
    const { renameKnowledgeFile } = await import('./kb-rename.server');
    return renameKnowledgeFile(context.supabase, context.userId, data.id, data.title);
  });

export const renameKnowledgeFolderFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    oldPath: z.string().trim().min(1).max(130),
    newPath: z.string().trim().min(1).max(130),
    allowMerge: z.boolean().default(false),
  }).parse(d))
  .handler(async ({ data, context }) => {
    const { renameKnowledgeFolder } = await import('./kb-rename.server');
    return renameKnowledgeFolder(context.supabase, context.userId, data.oldPath, data.newPath, data.allowMerge);
  });

export const proposeAiRenameFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    ids: z.array(z.string().uuid()).max(30).optional(),
    folder: z.string().max(130).optional(),
    customRule: z.string().max(200).optional(),
  }).parse(d ?? {}))
  .handler(async ({ data, context }) => {
    const { proposeAiRename } = await import('./kb-rename.server');
    return proposeAiRename(context.supabase, context.userId, {
      ...(data.ids ? { ids: data.ids } : {}),
      ...(data.folder ? { folder: data.folder } : {}),
      ...(data.customRule ? { customRule: data.customRule } : {}),
    });
  });

export const applyBatchRenameFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    items: z.array(z.object({ id: z.string().uuid(), title: z.string().trim().min(1).max(120) })).min(1).max(50),
  }).parse(d))
  .handler(async ({ data, context }) => {
    const { applyBatchRename } = await import('./kb-rename.server');
    return applyBatchRename(context.supabase, context.userId, data.items);
  });
