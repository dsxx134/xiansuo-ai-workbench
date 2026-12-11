// 知识库大文件对话式拆分的服务端函数入口。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { MAX_CHARS } from './knowledge';
import { LARGE_FILE_MAX_CHARS, MAX_SPLIT_PARTS, type LargeFileInspection } from './large-file-split';
import { requireUser } from './require-user';

const inspectionSchema = z.object({
  fileName: z.string().max(200),
  totalChars: z.number().int().nonnegative().max(LARGE_FILE_MAX_CHARS),
  totalLines: z.number().int().nonnegative(),
  archetype: z.enum(['wechat_chat', 'markdown_doc', 'plain_long_text']),
  dateSpan: z.object({ start: z.string(), end: z.string() }).nullable(),
  speakers: z.array(z.object({ name: z.string(), count: z.number(), chars: z.number() })).max(40),
  months: z.array(z.object({ month: z.string(), count: z.number(), chars: z.number(), lineStart: z.number(), lineEnd: z.number() })).max(60),
  sections: z.array(z.object({ heading: z.string(), level: z.number(), lineStart: z.number(), lineEnd: z.number(), charCount: z.number() })).max(80),
  segments: z.array(z.object({ index: z.number(), lineStart: z.number(), lineEnd: z.number(), chars: z.number(), label: z.string(), sample: z.string().max(400) })).max(30),
  suggestedPrompts: z.array(z.string()).max(10),
});

export const planLargeFileSplitFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    inspection: inspectionSchema,
    instruction: z.string().trim().min(1).max(1000),
    history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(1000) })).max(12).default([]),
    knownCategories: z.array(z.string().max(130)).max(60).default([]),
  }).parse(d))
  .handler(async ({ data, context }) => {
    const { planLargeFileSplit } = await import('./large-file-split.server');
    return planLargeFileSplit(
      { db: context.supabase, userId: context.userId },
      {
        inspection: data.inspection as LargeFileInspection,
        instruction: data.instruction,
        history: data.history,
        knownCategories: data.knownCategories,
      },
    );
  });

export const distillSplitSliceFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    originName: z.string().max(200),
    title: z.string().max(120),
    lineRange: z.string().max(40).default(''),
    rawSlice: z.string().min(1).max(MAX_CHARS),
    instruction: z.string().max(600).default(''),
  }).parse(d))
  .handler(async ({ data, context }) => {
    const { distillSplitSlice } = await import('./large-file-split.server');
    return { distilled: await distillSplitSlice({ db: context.supabase, userId: context.userId }, data) };
  });

export const commitLargeFileSplitFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    originName: z.string().min(1).max(200),
    originMaterialId: z.string().uuid().optional(),
    originAction: z.enum(['keep_marked', 'trash', 'ignore']).default('keep_marked'),
    mode: z.enum(['verbatim', 'distill']).default('verbatim'),
    parts: z.array(z.object({
      title: z.string().trim().min(1).max(120),
      category: z.string().max(130).default(''),
      content: z.string().trim().min(1).max(MAX_CHARS),
      lineRange: z.string().max(40).default(''),
    })).min(1).max(MAX_SPLIT_PARTS),
  }).parse(d))
  .handler(async ({ data, context }) => {
    const { commitLargeFileSplit } = await import('./large-file-split.server');
    return commitLargeFileSplit(context.supabase, context.userId, {
      originName: data.originName,
      originAction: data.originAction,
      mode: data.mode,
      parts: data.parts,
      ...(data.originMaterialId ? { originMaterialId: data.originMaterialId } : {}),
    });
  });
