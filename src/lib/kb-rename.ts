// 知识库文件与文件夹非破坏改名 & AI 智能命名纯规则（不触碰硬盘原文件）。
import { cleanCategory } from './knowledge';

export const PROTECTED_ROOT_FOLDERS = new Set(['我的业务', '客户资料', '未分类']);
export const DEFAULT_AI_NAMING_FORMAT = 'YYYY-MM-DD｜【主题/类型】核心内容（场次或对象）';

export const AI_NAMING_PRESETS = [
  {
    id: 'daily_output',
    label: '日更与任务成果（推荐）',
    rule: 'YYYY-MM-DD｜场景或场次｜核心内容（如 2026-12-09｜朋友圈·14:00｜Day3实操预告；必须替换「本场/今日/文案一」等模糊词）',
  },
  {
    id: 'standard_doc',
    label: '标准业务资料',
    rule: DEFAULT_AI_NAMING_FORMAT,
  },
  {
    id: 'fix_missing_date',
    label: '只补齐缺日期与场次',
    rule: '保留原标题核心词，仅从所属任务与真实内容补齐日期（YYYY-MM-DD）和具体场次/场景，替换「本场/今日/文案一」等模糊词',
  },
] as const;

export interface AiRenameProposal {
  id: string;
  oldTitle: string;
  newTitle: string;
  reason: string;
  category: string;
  taskTitle?: string | undefined;
  filedDate?: string | undefined;
}

export function validateFileTitle(raw: string): { ok: true; title: string } | { ok: false; error: string } {
  const title = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!title) return { ok: false, error: '文件标题不能为空' };
  if (title.length > 120) return { ok: false, error: '文件标题最多 120 个字' };
  return { ok: true, title };
}

export function rewriteCategoryPrefix(category: string, oldPath: string, newPath: string): string {
  const cleanCat = cleanCategory(category);
  if (cleanCat === oldPath) return newPath;
  if (cleanCat.startsWith(`${oldPath}/`)) {
    return cleanCategory(`${newPath}${cleanCat.slice(oldPath.length)}`);
  }
  return category;
}

export type FolderRenamePlan =
  | { ok: false; error: string }
  | {
      ok: true;
      oldPath: string;
      newPath: string;
      conflict: boolean;
      existingCount: number;
      affectedFileCount: number;
      nextFolders: string[];
    };

export function planFolderRename(input: {
  oldPath: string;
  newPath: string;
  categories: string[];
  folders: string[];
}): FolderRenamePlan {
  const oldClean = cleanCategory(input.oldPath);
  const newClean = cleanCategory(input.newPath);

  if (!oldClean) return { ok: false, error: '原文件夹路径不能为空' };
  if (!newClean) return { ok: false, error: '新文件夹名字不能为空' };

  if (
    PROTECTED_ROOT_FOLDERS.has(oldClean) ||
    oldClean.startsWith('我的业务/') ||
    PROTECTED_ROOT_FOLDERS.has(newClean) ||
    newClean.startsWith('我的业务/')
  ) {
    return { ok: false, error: '系统保留分类（我的业务 / 客户资料 / 未分类）不能改名或并入' };
  }
  if (oldClean === newClean) return { ok: false, error: '新名字和原来的名字一样' };
  if (newClean.startsWith(`${oldClean}/`)) {
    return { ok: false, error: '不能把文件夹移到自己里面' };
  }

  const underOld = (p: string) => {
    const c = cleanCategory(p);
    return c === oldClean || c.startsWith(`${oldClean}/`);
  };
  const underNew = (p: string) => {
    const c = cleanCategory(p);
    return c === newClean || c.startsWith(`${newClean}/`);
  };

  let existingCount = 0;
  for (const c of input.categories) {
    if (!underOld(c) && underNew(c)) existingCount += 1;
  }
  for (const f of input.folders) {
    if (!underOld(f) && underNew(f)) existingCount += 1;
  }
  const conflict = existingCount > 0;

  const affectedFileCount = input.categories.filter(underOld).length;
  const rewrittenFolders = [
    ...input.folders.map((f) => (underOld(f) ? rewriteCategoryPrefix(f, oldClean, newClean) : cleanCategory(f))),
    newClean,
  ].filter(Boolean);

  const nextFolders = [...new Set(rewrittenFolders)].slice(0, 200);

  return {
    ok: true,
    oldPath: oldClean,
    newPath: newClean,
    conflict,
    existingCount,
    affectedFileCount,
    nextFolders,
  };
}

export function normalizeSuggestedTitle(raw: string, fallback: string): string {
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  return clean || fallback.trim().slice(0, 120) || '未命名资料';
}
