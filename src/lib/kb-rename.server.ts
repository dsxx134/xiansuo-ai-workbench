// 知识库非破坏行内改名与 AI 智能命名服务端逻辑：绝不触碰硬盘原文件或 path 字段。
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import type { Db } from './caller.server';
import {
  DEFAULT_AI_NAMING_FORMAT,
  normalizeSuggestedTitle,
  planFolderRename,
  rewriteCategoryPrefix,
  validateFileTitle,
  type AiRenameProposal,
} from './kb-rename';
import { mirrorIfLocal } from './kb-mirror.server';
import { cleanCategory } from './knowledge';
import { askJson } from './model.server';
import { kbShape } from './settings-shape';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

export async function renameKnowledgeFile(
  db: Db,
  userId: string,
  id: string,
  rawTitle: string,
): Promise<{ id: string; title: string }> {
  const checked = validateFileTitle(rawTitle);
  if (!checked.ok) throw new Error(checked.error);
  const res = await db
    .from('workbench_materials')
    .update({ title: checked.title, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('kind', 'knowledge')
    .is('deleted_at' as never, null)
    .select('id,title')
    .single();
  if (res.error) throw new Error('没找到这份资料或改名失败，请重试');
  await mirrorIfLocal(db, userId);
  return { id, title: checked.title };
}

export async function renameKnowledgeFolder(
  db: Db,
  userId: string,
  oldPath: string,
  newPath: string,
  allowMerge: boolean,
): Promise<
  | { ok: false; conflict: true; targetPath: string; existingCount: number }
  | { ok: true; newPath: string; updatedFiles: number }
> {
  const [matRes, stRes] = await Promise.all([
    db
      .from('workbench_materials')
      .select('id,category,proposed_category')
      .eq('kind', 'knowledge')
      .is('deleted_at' as never, null)
      .limit(5500),
    db.from('workbench_settings').select('kb').maybeSingle(),
  ]);
  if (matRes.error) throw new Error('读取知识库分类失败，请重试');

  const rows = (matRes.data ?? []) as { id: string; category: string; proposed_category: string | null }[];
  const kb = kbShape.parse(stRes.data?.kb ?? {});

  const plan = planFolderRename({
    oldPath,
    newPath,
    categories: rows.map((r) => r.category),
    folders: kb.folders,
  });
  if (!plan.ok) throw new Error(plan.error);

  if (plan.conflict && !allowMerge) {
    return {
      ok: false,
      conflict: true,
      targetPath: plan.newPath,
      existingCount: plan.existingCount,
    };
  }

  const underOld = (p: string) => {
    const c = cleanCategory(p);
    return c === plan.oldPath || c.startsWith(`${plan.oldPath}/`);
  };

  let updatedFiles = 0;
  for (const r of rows) {
    const catChanged = underOld(r.category);
    const propChanged = r.proposed_category !== null && underOld(r.proposed_category);
    if (!catChanged && !propChanged) continue;
    const nextCat = catChanged ? rewriteCategoryPrefix(r.category, plan.oldPath, plan.newPath) : r.category;
    const nextProp = propChanged && r.proposed_category ? rewriteCategoryPrefix(r.proposed_category, plan.oldPath, plan.newPath) : r.proposed_category;
    const up = await db
      .from('workbench_materials')
      .update({
        category: nextCat,
        ...(propChanged ? { proposed_category: nextProp } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq('id', r.id);
    if (up.error) throw new Error('更新文件夹下的资料路径失败，请重试');
    updatedFiles += 1;
  }

  await db.from('workbench_settings').upsert({
    owner_id: userId,
    kb: json({ ...kb, folders: plan.nextFolders }),
  });

  await mirrorIfLocal(db, userId);
  return { ok: true, newPath: plan.newPath, updatedFiles };
}

const aiRenameOutputSchema = z.object({
  proposals: z.array(
    z.object({
      id: z.string(),
      newTitle: z.string().min(1).max(120),
      reason: z.string().max(160).default(''),
    }),
  ).max(30),
});

const aiRenameJsonSchema = {
  type: 'object',
  properties: {
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          newTitle: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['id', 'newTitle', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['proposals'],
  additionalProperties: false,
};

export async function proposeAiRename(
  db: Db,
  input: { ids?: string[]; folder?: string; customRule?: string },
): Promise<{ proposals: AiRenameProposal[] }> {
  let query = db
    .from('workbench_materials')
    .select('id,title,category,source,content')
    .eq('kind', 'knowledge')
    .is('deleted_at' as never, null)
    .order('updated_at', { ascending: false });

  if (input.ids?.length) {
    query = query.in('id', input.ids.slice(0, 30));
  } else {
    query = query.limit(200);
  }

  const res = await query;
  if (res.error) throw new Error('读取资料列表失败，请重试');

  const folderClean = input.folder ? cleanCategory(input.folder) : '';
  const candidates = ((res.data ?? []) as { id: string; title: string; category: string; source: string; content: string }[])
    .filter((m) => !folderClean || m.category === folderClean || m.category.startsWith(`${folderClean}/`))
    .slice(0, 30);

  if (!candidates.length) return { proposals: [] };

  const ruleText = (input.customRule ?? '').trim() || DEFAULT_AI_NAMING_FORMAT;
  const out = await askJson({
    name: 'kb_ai_rename',
    schema: aiRenameJsonSchema,
    parse: (v) => aiRenameOutputSchema.parse(v),
    system: `你是线索 AI 知识库文件整理助手。请根据每份资料的分类目录、来源标记和开头内容，为它们起清晰统一的标题。默认格式参考：「${ruleText}」。只从真实内容中提取日期、对象、主题，绝不编造信息；如果原标题已经非常清晰规范，可以跳过或仅微调。每条给一句简短命名理由。`,
    user: {
      命名规则要求: ruleText,
      待命名资料列表: candidates.map((m) => ({
        id: m.id,
        当前标题: m.title,
        分类目录: m.category || '未分类',
        来源: m.source || '手动新建',
        内容开头: m.content.slice(0, 600),
      })),
    },
  });

  const byId = new Map(candidates.map((m) => [m.id, m]));
  const proposals: AiRenameProposal[] = [];
  for (const p of out.proposals) {
    const src = byId.get(p.id);
    if (!src) continue;
    const cleanNew = normalizeSuggestedTitle(p.newTitle, src.title);
    if (cleanNew === src.title) continue;
    proposals.push({
      id: src.id,
      oldTitle: src.title,
      newTitle: cleanNew,
      reason: p.reason.trim().slice(0, 120) || '按内容要素与统一格式规范命名',
      category: src.category,
    });
  }
  return { proposals };
}

export async function applyBatchRename(
  db: Db,
  userId: string,
  items: { id: string; title: string }[],
): Promise<{ updated: number }> {
  const now = new Date().toISOString();
  let updated = 0;
  for (const item of items) {
    const checked = validateFileTitle(item.title);
    if (!checked.ok) throw new Error(checked.error);
    const r = await db
      .from('workbench_materials')
      .update({ title: checked.title, updated_at: now })
      .eq('id', item.id)
      .eq('kind', 'knowledge')
      .is('deleted_at' as never, null);
    if (r.error) throw new Error('批量改名保存失败，请重试');
    updated += 1;
  }
  if (updated > 0) await mirrorIfLocal(db, userId);
  return { updated };
}
