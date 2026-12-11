// 知识库非破坏行内改名与 AI 智能命名服务端逻辑：
// - 绝不触碰硬盘原文件或 path 字段；
// - AI 智能命名自动串联原任务标题、所属 SOP、任务排期与归档日期，优先揪出缺日期/含「本场」「文案一」等模糊标题；
// - 当 L3 辅助模型不可用或漏掉明显缺日期成果时，自动补齐基于真实任务的确定性命名建议，杜绝编造日期与场次。
import { z } from 'zod';
import type { Db } from './caller.server';
import { readKb } from './kb-settings.server';
import {
  detectAmbiguousTitleReason,
  extractNormalizedDate,
  formatFiledTaskOutputTitle,
} from './kb-naming';
import {
  AI_NAMING_PRESETS,
  normalizeSuggestedTitle,
  type AiRenameProposal,
} from './kb-rename';
import { KnowledgeRepository } from './knowledge-store.server';
import { cleanCategory } from './knowledge';
import { runL3Json } from './cognitive-l3.server';
import { upgradeState } from './workbench-engine';

export async function renameKnowledgeFile(
  db: Db,
  userId: string,
  id: string,
  rawTitle: string,
): Promise<{ id: string; title: string }> {
  return KnowledgeRepository.moveOrRenamePath(db, userId, {
    kind: 'rename_file',
    id,
    title: rawTitle,
  });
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
  return KnowledgeRepository.moveOrRenamePath(db, userId, {
    kind: 'rename_folder',
    oldPath,
    newPath,
    allowMerge,
  });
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

interface RenameCandidateRow {
  id: string;
  title: string;
  category: string;
  source: string;
  content: string;
  task_id?: string | null;
  updated_at?: string | null;
}

export async function proposeAiRename(
  db: Db,
  userId: string,
  input: { ids?: string[]; folder?: string; customRule?: string },
): Promise<{ proposals: AiRenameProposal[] }> {
  let query = db
    .from('workbench_materials')
    .select('id,title,category,source,content,task_id,updated_at')
    .eq('kind', 'knowledge')
    .is('deleted_at' as never, null)
    .order('updated_at', { ascending: false });

  if (input.ids?.length) {
    query = query.in('id', input.ids.slice(0, 30));
  } else {
    query = query.limit(250);
  }

  const res = await query;
  if (res.error) throw new Error('读取资料列表失败，请重试');

  const folderClean = input.folder ? cleanCategory(input.folder) : '';
  const filtered = ((res.data ?? []) as RenameCandidateRow[]).filter(
    (m) => !folderClean || m.category === folderClean || m.category.startsWith(`${folderClean}/`),
  );

  if (!filtered.length) return { proposals: [] };

  // 优先把缺日期/模糊指代（本场/文案一/未标日期的成果）排到前 30 条，避免被已规范的长尾文件挤掉
  const prioritized = [...filtered]
    .sort((a, b) => {
      const amA = detectAmbiguousTitleReason({ title: a.title, source: a.source, taskId: a.task_id, category: a.category }) ? 1 : 0;
      const amB = detectAmbiguousTitleReason({ title: b.title, source: b.source, taskId: b.task_id, category: b.category }) ? 1 : 0;
      if (amA !== amB) return amB - amA;
      return (b.updated_at ?? '').localeCompare(a.updated_at ?? '');
    })
    .slice(0, 30);

  // 批量回查关联原任务（获取真实任务名、所属业务 SOP 与排期日期），消除「本场/哪一天/哪个场景」信息断层
  const taskIds = [...new Set(prioritized.map((m) => m.task_id).filter((id): id is string => Boolean(id)))];
  const taskInfoMap = new Map<string, { title: string; playbookTitle: string; scheduleDate: string | null }>();
  if (taskIds.length) {
    const [tasksRes, kb] = await Promise.all([
      db.from('workbench_tasks').select('id,title,state').in('id', taskIds.slice(0, 50)),
      readKb(db).catch(() => null),
    ]);
    if (!tasksRes.error) {
      for (const t of tasksRes.data ?? []) {
        const st = upgradeState(t.state);
        const meta = kb?.taskMeta?.[t.id];
        taskInfoMap.set(t.id, {
          title: t.title,
          playbookTitle: st.playbookTitle || '',
          scheduleDate: meta?.startAt ?? meta?.dueDate ?? null,
        });
      }
    }
  }

  const enriched = prioritized.map((m) => {
    const tInfo = m.task_id ? taskInfoMap.get(m.task_id) : undefined;
    const ambiguousReason = detectAmbiguousTitleReason({
      title: m.title,
      source: m.source,
      taskId: m.task_id,
      category: m.category,
    });
    const filedDate = extractNormalizedDate({
      title: m.title,
      taskTitle: tInfo?.title,
      scheduleDate: tInfo?.scheduleDate,
      content: m.content,
      filedAtIso: m.updated_at,
    });
    const deterministicTitle = formatFiledTaskOutputTitle({
      rawTitle: m.title,
      taskTitle: tInfo?.title,
      playbookTitle: tInfo?.playbookTitle,
      category: m.category,
      content: m.content,
      scheduleDate: tInfo?.scheduleDate,
      filedAtIso: m.updated_at,
    });
    return { row: m, tInfo, ambiguousReason, filedDate, deterministicTitle };
  });

  const ruleText = (input.customRule ?? '').trim() || AI_NAMING_PRESETS[0].rule;
  const l3 = await runL3Json(
    { db, userId },
    {
      name: 'kb_ai_rename',
      schema: aiRenameJsonSchema,
      parse: (v) => aiRenameOutputSchema.parse(v),
      system: `你是线索 AI 知识库文件智能命名助手。请结合每份资料的分类目录、所属原任务、归档日期和正文开头，为标题不清晰或缺日期的资料起可直接辨认的规范标题。
规则要求：「${ruleText}」。
硬性要求：
1. 凡任务成果、朋友圈日更、直播备课、海报/PPT 大纲等具有时效或场次的文件，标题必须带上真实日期（YYYY-MM-DD）和具体场景/场次（例如 2026-12-09｜朋友圈·14:00｜…、2026-12-08｜行动营Day2｜…）；
2. 严禁保留脱离上下文后看不懂的孤立词（「本场」「本次」「今日」「文案一」「文案二」「定稿说明」等），必须用所属任务名/正文里的真实场次和主题替换；
3. 日期、场次、对象只能从「所属任务标题」「归档日期」「正文开头」里提取，绝不编造；
4. 若原标题已经自带清晰日期与场景，可以跳过。每条给一句简短理由。`,
      user: {
        命名规则要求: ruleText,
        待命名资料列表: enriched.map(({ row: m, tInfo, ambiguousReason, filedDate, deterministicTitle }) => ({
          id: m.id,
          当前标题: m.title,
          分类目录: m.category || '未分类',
          归档日期: filedDate,
          ...(tInfo ? { 所属任务标题: tInfo.title, 所属业务SOP: tInfo.playbookTitle || null, 任务排期: tInfo.scheduleDate } : {}),
          ...(ambiguousReason ? { 标题问题诊断: ambiguousReason } : {}),
          ...(deterministicTitle !== m.title ? { 规则预拟参考名: deterministicTitle } : {}),
          内容开头: m.content.slice(0, 800),
        })),
      },
    },
  );

  const byId = new Map(enriched.map((item) => [item.row.id, item]));
  const proposals: AiRenameProposal[] = [];
  const seen = new Set<string>();

  if (l3.ok) {
    for (const p of l3.data.proposals) {
      const item = byId.get(p.id);
      if (!item || seen.has(p.id)) continue;
      const cleanNew = normalizeSuggestedTitle(p.newTitle, item.row.title);
      if (cleanNew === item.row.title) continue;
      seen.add(p.id);
      proposals.push({
        id: item.row.id,
        oldTitle: item.row.title,
        newTitle: cleanNew,
        reason: p.reason.trim().slice(0, 120) || '按日期、场次与内容要素规范命名',
        category: item.row.category,
        ...(item.tInfo?.title ? { taskTitle: item.tInfo.title } : {}),
        filedDate: item.filedDate,
      });
    }
  }

  // 对明显缺日期/模糊指代的资料，若 L3 未覆盖或当前离线不可用，使用基于真实原任务的确定性命名兜底，确保永远有准确建议可用
  for (const item of enriched) {
    if (seen.has(item.row.id)) continue;
    if (!item.ambiguousReason || item.deterministicTitle === item.row.title) continue;
    seen.add(item.row.id);
    proposals.push({
      id: item.row.id,
      oldTitle: item.row.title,
      newTitle: item.deterministicTitle,
      reason: item.tInfo?.title
        ? `按原任务「${item.tInfo.title}」自动补齐日期（${item.filedDate}）与场景标识`
        : `${item.ambiguousReason}，已按归档日期（${item.filedDate}）与目录补齐`,
      category: item.row.category,
      ...(item.tInfo?.title ? { taskTitle: item.tInfo.title } : {}),
      filedDate: item.filedDate,
    });
  }

  if (!l3.ok && proposals.length === 0) {
    throw new Error(l3.reason);
  }

  return { proposals };
}

export async function applyBatchRename(
  db: Db,
  userId: string,
  items: { id: string; title: string }[],
): Promise<{ updated: number }> {
  return KnowledgeRepository.moveOrRenamePath(db, userId, {
    kind: 'batch_rename_files',
    items,
  });
}
