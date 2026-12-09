// 超大文件对话式拆分服务端逻辑：两段式低额度 AI 拆法规划 + 可选分片提炼 + 安全批量入库与原文件标记。
import { z } from 'zod';
import type { Db } from './caller.server';
import { mirrorIfLocal } from './kb-mirror.server';
import { MAX_CHARS, cleanCategory } from './knowledge';
import {
  MAX_SPLIT_PARTS,
  formatProvenanceNote,
  type LargeFileInspection,
  type SplitSpec,
} from './large-file-split';
import { askJson } from './model.server';
import { kbShape } from './settings-shape';
import type { Json } from '@/integrations/supabase/types';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

const planOutputSchema = z.object({
  reply: z.string().max(600),
  specs: z
    .array(
      z.object({
        title: z.string().min(1).max(120),
        category: z.string().max(130).default('其他'),
        reason: z.string().max(160).default(''),
        ruleType: z.enum(['line_range', 'date_range', 'speakers', 'keywords', 'combined']),
        lineStart: z.number().int().min(1).optional(),
        lineEnd: z.number().int().min(1).optional(),
        startDate: z.string().max(20).optional(),
        endDate: z.string().max(20).optional(),
        speakers: z.array(z.string().max(60)).max(20).optional(),
        keywords: z.array(z.string().max(60)).max(20).optional(),
      }),
    )
    .min(1)
    .max(MAX_SPLIT_PARTS),
});

const planJsonSchema = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    specs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          category: { type: 'string' },
          reason: { type: 'string' },
          ruleType: { type: 'string', enum: ['line_range', 'date_range', 'speakers', 'keywords', 'combined'] },
          lineStart: { type: 'integer' },
          lineEnd: { type: 'integer' },
          startDate: { type: 'string' },
          endDate: { type: 'string' },
          speakers: { type: 'array', items: { type: 'string' } },
          keywords: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'category', 'reason', 'ruleType'],
        additionalProperties: false,
      },
    },
  },
  required: ['reply', 'specs'],
  additionalProperties: false,
};

export async function planLargeFileSplit(input: {
  inspection: LargeFileInspection;
  instruction: string;
  history: { role: 'user' | 'assistant'; text: string }[];
  knownCategories: string[];
}): Promise<{ reply: string; specs: SplitSpec[] }> {
  const { inspection } = input;
  const maxLine = Math.max(1, inspection.totalLines);
  const clampLine = (n: number | undefined, fallback: number) =>
    n === undefined ? fallback : Math.max(1, Math.min(maxLine, Math.round(n)));

  const res = await askJson({
    name: 'large_file_split_plan',
    schema: planJsonSchema,
    parse: (v) => planOutputSchema.parse(v),
    system:
      '你是线索 AI 知识库的大文件拆分规划助手。你只拿到一份超长文件的结构体检摘要和分段样本（不要要求全文），请按机主的大白话要求提出清晰的拆分方案。每份子文件只需给出定位边界规则（行号区间、日期范围、说话人或关键词）和建议文件名/分类，程序会按边界 100% 忠实原文切片。每个切片尽量控制在 3.5 万字以内。reply 用一两句大白话说明为什么这样拆。',
    user: {
      文件名: inspection.fileName,
      总字数: inspection.totalChars,
      总行数: inspection.totalLines,
      识别类型: inspection.archetype,
      时间跨度: inspection.dateSpan,
      月份分布: inspection.months.slice(0, 24),
      高频说话人: inspection.speakers.slice(0, 20),
      章节目录: inspection.sections.slice(0, 30),
      均匀分段摘要: inspection.segments.slice(0, 16),
      已有知识库分类: input.knownCategories.slice(0, 40),
      之前沟通: input.history.slice(-6),
      机主这次要求: input.instruction,
    },
  });

  const specs: SplitSpec[] = res.specs.map((s, idx) => {
    const cat = cleanCategory(s.category) || '其他';
    const base = {
      id: `ai-${Date.now()}-${idx + 1}`,
      title: s.title.trim().slice(0, 120),
      category: cat,
      reason: s.reason.trim().slice(0, 160) || '按对话确认的维度切分',
    };
    if (s.ruleType === 'line_range') {
      const start = clampLine(s.lineStart, 1);
      const end = Math.max(start, clampLine(s.lineEnd, maxLine));
      return { ...base, rule: { type: 'line_range', lineStart: start, lineEnd: end } };
    }
    if (s.ruleType === 'date_range') {
      return {
        ...base,
        rule: {
          type: 'date_range',
          startDate: s.startDate || inspection.dateSpan?.start || '1900-01-01',
          endDate: s.endDate || inspection.dateSpan?.end || '2099-12-31',
        },
      };
    }
    if (s.ruleType === 'speakers') {
      return {
        ...base,
        rule: {
          type: 'speakers',
          speakers: s.speakers?.length ? s.speakers : inspection.speakers.slice(0, 1).map((x) => x.name),
        },
      };
    }
    if (s.ruleType === 'keywords') {
      return {
        ...base,
        rule: {
          type: 'keywords',
          keywords: s.keywords?.length ? s.keywords : [s.title.slice(0, 12)],
          contextLines: 2,
        },
      };
    }
    return {
      ...base,
      rule: {
        type: 'combined',
        ...(s.lineStart !== undefined ? { lineStart: clampLine(s.lineStart, 1) } : {}),
        ...(s.lineEnd !== undefined ? { lineEnd: clampLine(s.lineEnd, maxLine) } : {}),
        ...(s.startDate ? { startDate: s.startDate } : {}),
        ...(s.endDate ? { endDate: s.endDate } : {}),
        ...(s.speakers?.length ? { speakers: s.speakers } : {}),
        ...(s.keywords?.length ? { keywords: s.keywords } : {}),
      },
    };
  });

  return { reply: res.reply.trim(), specs };
}

const distillOutputSchema = z.object({
  distilled: z.string().min(1).max(38000),
});

const distillJsonSchema = {
  type: 'object',
  properties: { distilled: { type: 'string' } },
  required: ['distilled'],
  additionalProperties: false,
};

export async function distillSplitSlice(input: {
  originName: string;
  title: string;
  lineRange: string;
  rawSlice: string;
  instruction: string;
}): Promise<string> {
  const clipped = input.rawSlice.slice(0, MAX_CHARS);
  const res = await askJson({
    name: 'large_file_split_distill',
    schema: distillJsonSchema,
    parse: (v) => distillOutputSchema.parse(v),
    system:
      '把下面这一段业务资料或聊天记录原文，按机主要求整理成结构清晰的笔记/问答 FAQ。只提炼原文里真实说过的话和事实，关键金句和报价用原话引用，不许瞎编。',
    user: {
      子文件标题: input.title,
      来自原文件: input.originName,
      原文范围: input.lineRange,
      提炼要求: input.instruction || '提炼核心观点、常见问题和关键事实',
      片段原文: clipped,
    },
  });
  const note = formatProvenanceNote(input.originName, input.lineRange, 'distill');
  return `${note}\n\n${res.distilled.trim()}`.slice(0, MAX_CHARS);
}

export async function commitLargeFileSplit(
  db: Db,
  userId: string,
  input: {
    originName: string;
    originMaterialId?: string | undefined;
    originAction: 'keep_marked' | 'trash' | 'ignore';
    mode: 'verbatim' | 'distill';
    parts: { title: string; category: string; content: string; lineRange: string }[];
  },
): Promise<{ savedIds: string[]; foldersAdded: number }> {
  const newFolders = new Set<string>();
  const rows = input.parts.map((p) => {
    const cleanCat = cleanCategory(p.category);
    if (cleanCat) newFolders.add(cleanCat);
    const header = formatProvenanceNote(input.originName, p.lineRange, input.mode);
    const body = p.content.replace(/\u0000/g, '').trim();
    const withProvenance = body.startsWith('> 出处：')
      ? body
      : `${header}\n\n${body}`.slice(0, MAX_CHARS);
    return {
      owner_id: userId,
      kind: 'knowledge',
      category: cleanCat,
      title: p.title.replace(/\u0000/g, '').trim().slice(0, 120) || '拆分片段',
      content: withProvenance,
      source: `拆分自：${input.originName}${p.lineRange ? ` (${p.lineRange})` : ''}`.slice(0, 200),
      path: '',
    };
  });

  const savedIds: string[] = [];
  for (let i = 0; i < rows.length; i += 20) {
    const chunk = rows.slice(i, i + 20);
    const ins = await db.from('workbench_materials').insert(chunk).select('id');
    if (ins.error) throw new Error('保存拆分子文件失败，请重试');
    for (const r of (ins.data ?? []) as { id: string }[]) savedIds.push(r.id);
  }

  let foldersAdded = 0;
  if (newFolders.size > 0) {
    const st = await db.from('workbench_settings').select('kb').maybeSingle();
    const kb = kbShape.parse(st.data?.kb ?? {});
    const before = kb.folders.length;
    const merged = [...new Set([...kb.folders, ...newFolders])].slice(0, 200);
    foldersAdded = Math.max(0, merged.length - before);
    if (foldersAdded > 0) {
      await db.from('workbench_settings').upsert({ owner_id: userId, kb: json({ ...kb, folders: merged }) });
    }
  }

  if (input.originMaterialId && input.originAction !== 'ignore') {
    if (input.originAction === 'trash') {
      await db
        .from('workbench_materials')
        .update({ deleted_at: new Date().toISOString() } as never)
        .eq('id', input.originMaterialId);
    } else if (input.originAction === 'keep_marked') {
      const orig = await db
        .from('workbench_materials')
        .select('source')
        .eq('id', input.originMaterialId)
        .maybeSingle();
      const oldSrc = ((orig.data as { source?: string } | null)?.source ?? '').replace(/\s*·\s*已拆成 \d+ 份$/, '');
      const marked = `${oldSrc ? `${oldSrc} · ` : ''}已拆成 ${rows.length} 份`.slice(0, 200);
      await db.from('workbench_materials').update({ source: marked }).eq('id', input.originMaterialId);
    }
  }

  await mirrorIfLocal(db, userId);
  return { savedIds, foldersAdded };
}
