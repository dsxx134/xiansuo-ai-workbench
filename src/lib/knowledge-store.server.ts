// 唯一知识库写入与生命周期深模块（KnowledgeRepository）：
// - 任务成果归档（upsertTaskOutputMaterials）：按 (taskId, stepId, 索引/标题) 原地更新，彻底消除步骤重做产生重稿。
// - 通用写入（writeKnowledgeDoc / writeDoc）：默认覆写/替代同路径、同标题或同主题已有文件，仅在明确要求时才新建分叉。
// - 批量写入与生命周期（saveBatch / softDelete / restoreFromTrash / purgeDeleted / moveOrRenamePath / splitLargeFile）：
//   统一处理 NUL 清洗、updated_at、(owner_id, path) 唯一冲突、proposed_category 规则、kb.folders 原子登记与每批次单次本机镜像同步。
import type { Json } from '@/integrations/supabase/types';
import type { WorkbenchDatabase, WorkbenchDb } from './caller.server';
import {
  planFolderRename,
  rewriteCategoryPrefix,
  validateFileTitle,
} from './kb-rename';
import { mutateKb, patchKb, readKb } from './kb-settings.server';
import { MAX_CHARS, MAX_FILES, UNSORTED, cleanCategory } from './knowledge';
import { formatFiledTaskOutputTitle } from './kb-naming';
import { normalizeTopicKey } from './knowledge-governance';
import { log } from './log.server';
import { kbShape } from './settings-shape';
import { sameTimestamp } from './workspace-sync';

type Db = WorkbenchDb;
type MaterialInsert = WorkbenchDatabase['public']['Tables']['workbench_materials']['Insert'];
type MaterialUpdate = WorkbenchDatabase['public']['Tables']['workbench_materials']['Update'];

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));
const sanitize = (text: string, max: number) => text.replace(/\u0000/g, '').trim().slice(0, max);
const sanitizePath = (path: string) => path.replace(/\u0000/g, '').trim().slice(0, 500);
const EXPLICIT_DATE_IN_TITLE_RE = /(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}月\d{1,2}[日号]?|\b\d{1,2}[./]\d{1,2}\b)/;
const DOC_SUBTYPE_RE = /(讲课稿|口播稿|逐字稿|精简版|完整版|复盘纪要|会议纪要|渠道专版|对外版|内部版)/;
const MAX_MATERIAL_ROWS = MAX_FILES + 500;

function dateTokenOf(title: string): string {
  const m = title.match(EXPLICIT_DATE_IN_TITLE_RE);
  return m?.[1]?.replace(/[年月日号]/g, '-').replace(/[/.]/g, '-').replace(/-+$/, '') ?? '';
}

function subtypeOf(title: string): string {
  return title.match(DOC_SUBTYPE_RE)?.[1] ?? '';
}

async function recordFoldersBatch(db: Db, userId: string, categories: Iterable<string>): Promise<number> {
  const cleanList = [...new Set([...categories].map(cleanCategory).filter(Boolean))];
  if (!cleanList.length) return 0;
  return mutateKb(db, userId, (kb) => {
    const before = kb.folders.length;
    const merged = [...new Set([...kb.folders, ...cleanList])].slice(-200);
    const added = Math.max(0, merged.length - before);
    return added > 0 ? { patch: { folders: merged }, result: added } : { result: 0 };
  }).catch(() => 0);
}

async function mirrorBestEffort(db: Db, userId: string) {
  try {
    const { mirrorIfLocal } = await import('./kb-mirror.server');
    await mirrorIfLocal(db, userId);
  } catch { /* best-effort */ }
}

function buildPathCandidate(rawPath: string, suffix: string): string {
  const clean = sanitizePath(rawPath).slice(0, 300);
  if (!clean) return '';
  const dot = clean.lastIndexOf('.');
  const hasExt = dot > clean.lastIndexOf('/') && dot > 0;
  const stem = hasExt ? clean.slice(0, dot) : clean;
  const ext = hasExt ? clean.slice(dot) : '';
  return `${stem.slice(0, Math.max(1, 300 - ext.length - suffix.length))}${suffix}${ext}`;
}

async function nextAvailablePath(
  db: Db,
  rawPath: string,
  extraTaken?: Set<string>,
): Promise<string> {
  const clean = sanitizePath(rawPath).slice(0, 300);
  if (!clean) return '';
  const candidates = [clean, ...Array.from({ length: 19 }, (_, i) => buildPathCandidate(clean, ` (${i + 2})`))];
  const existing = await db
    .from('workbench_materials')
    .select('path')
    .is('deleted_at', null)
    .in('path', candidates);
  if (existing.error) throw new Error('检查知识库路径失败，请重试');
  const taken = new Set((existing.data ?? []).map((r) => r.path));
  if (extraTaken) for (const p of extraTaken) taken.add(p);
  for (const c of candidates) {
    if (!taken.has(c)) return c;
  }
  return buildPathCandidate(clean, `-${Date.now().toString(36)}`);
}

export interface TaskOutputFileItem {
  sample?: boolean;
  path: string;
  title: string;
  content: string;
  name?: string;
  business: string;
  step_id?: string;
}

export interface TaskOutputFilingContext {
  taskTitle?: string | undefined;
  playbookTitle?: string | undefined;
  scheduleDate?: string | null | undefined;
}

// 确认过的任务步骤成果归档进知识库：
// - 同任务同步骤重做再确认时原地覆盖，不再堆出重复副本；
// - 自动通过 formatFiledTaskOutputTitle 补齐真实日期（YYYY-MM-DD）与具体场景/场次，防止日更朋友圈、直播备课等成果跨天混淆。
export async function upsertTaskOutputMaterials(
  db: Db,
  userId: string,
  taskId: string,
  results: readonly TaskOutputFileItem[],
  ctx?: TaskOutputFilingContext,
): Promise<void> {
  const candidates = results.filter((r) => !r.sample && cleanCategory(r.path));
  if (!candidates.length) return;

  let taskTitle = ctx?.taskTitle?.trim() || '';
  let scheduleDate = ctx?.scheduleDate ?? null;

  const [existingRes, taskRowRes, kb] = await Promise.all([
    db
      .from('workbench_materials')
      .select('id,title,category,source')
      .eq('kind', 'knowledge')
      .eq('task_id', taskId)
      .is('deleted_at', null)
      .limit(100),
    !taskTitle
      ? db.from('workbench_tasks').select('title').eq('id', taskId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    scheduleDate === null
      ? readKb(db).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (!taskTitle && taskRowRes.data?.title) taskTitle = taskRowRes.data.title;
  if (scheduleDate === null && kb?.taskMeta?.[taskId]) {
    scheduleDate = kb.taskMeta[taskId]?.startAt ?? kb.taskMeta[taskId]?.dueDate ?? null;
  }

  const existing: { id: string; title: string; category: string; source: string }[] =
    existingRes.error ? [] : (existingRes.data ?? []);
  const now = new Date().toISOString();
  const categories = new Set<string>();

  for (let i = 0; i < candidates.length; i += 1) {
    const r = candidates[i]!;
    const category = cleanCategory(r.path);
    const content = sanitize(r.content, MAX_CHARS);
    if (!content) continue;
    const rawTitle = sanitize(r.title, 120) || '任务成果';
    const title = formatFiledTaskOutputTitle({
      rawTitle,
      taskTitle,
      playbookTitle: ctx?.playbookTitle || r.business,
      stepOutputName: r.name,
      category,
      content,
      scheduleDate,
      filedAtIso: now,
    });
    categories.add(category);
    const sourceKey = r.step_id
      ? `task-output:${taskId}:${r.step_id}:${i}`
      : `任务成果：${r.name || r.business}`.slice(0, 200);

    const hit =
      existing.find((e) => e.source === sourceKey) ??
      existing.find((e) => cleanCategory(e.category) === category && e.title.trim() === title);

    if (hit) {
      const up = await db
        .from('workbench_materials')
        .update({ title, category, content, source: sourceKey, updated_at: now })
        .eq('id', hit.id);
      if (up.error) log('error', 'kb.file_output_failed', { error: up.error.message.slice(0, 300) });
    } else {
      const ins = await db.from('workbench_materials').insert({
        owner_id: userId,
        kind: 'knowledge',
        category,
        title,
        content,
        source: sourceKey,
        task_id: taskId,
        updated_at: now,
      });
      if (ins.error) log('error', 'kb.file_output_failed', { error: ins.error.message.slice(0, 300) });
    }
  }

  await recordFoldersBatch(db, userId, categories);
  await mirrorBestEffort(db, userId);
}

export type WriteKnowledgeMode = 'supersede' | 'append' | 'create_new';
export type PathConflictPolicy = 'update' | 'suffix' | 'error' | 'clear';

export interface WriteKnowledgeInput {
  id?: string | undefined;
  kind?: 'knowledge' | 'business' | 'client' | undefined;
  title?: string | undefined;
  category?: string | undefined;
  content: string;
  path?: string | undefined;
  source?: string | undefined;
  mode?: WriteKnowledgeMode | undefined;
  alias?: string | undefined;
  real_name?: string | undefined;
  raw?: Record<string, string> | undefined;
  expectedUpdatedAt?: string | undefined;
}

export interface WriteKnowledgeOptions {
  onPathConflict?: 'update' | 'suffix' | 'error' | undefined;
  skipMirror?: boolean | undefined;
  allowEmptyContent?: boolean | undefined;
}

export interface WriteKnowledgeResult {
  id: string;
  title: string;
  category: string;
  kind: string;
  action: 'created' | 'updated' | 'appended';
  matchedExistingTitle?: string;
}

// 写入或更新知识库资料：默认优先原地覆写/替代同路径、同标题或同目录同主题旧稿，杜绝外部 Agent 或导入反复从零新建。
export async function writeKnowledgeDoc(
  db: Db,
  userId: string,
  input: WriteKnowledgeInput,
  opts?: WriteKnowledgeOptions,
): Promise<WriteKnowledgeResult> {
  const kind = input.kind ?? 'knowledge';
  const cleanTitle = sanitize(input.title ?? '', 120);
  const category = cleanCategory(input.category ?? '');
  const content = sanitize(input.content, MAX_CHARS);
  if (!content && !opts?.allowEmptyContent) throw new Error('资料正文不能为空');
  const mode: WriteKnowledgeMode = input.mode ?? 'supersede';
  const wantPath = sanitizePath(input.path ?? '');
  const pathPolicy = opts?.onPathConflict ?? (mode === 'create_new' ? 'suffix' : 'update');
  const now = new Date().toISOString();

  // 1. 指定了 id：原地更新或追加
  if (input.id) {
    const cur = await db
      .from('workbench_materials')
      .select('id,kind,title,category,content,path,updated_at')
      .eq('id', input.id)
      .is('deleted_at', null)
      .maybeSingle();
    if (cur.error || !cur.data) throw new Error('没找到要更新的知识库文件');
    if (input.expectedUpdatedAt && !sameTimestamp(cur.data.updated_at, input.expectedUpdatedAt)) {
      throw new Error('这份资料已在其他页面更新，请刷新后再修改');
    }
    const nextContent =
      mode === 'append'
        ? (content ? `${cur.data.content.trimEnd()}\n\n${content}`.slice(0, MAX_CHARS) : cur.data.content)
        : content;
    const nextTitle = cleanTitle || cur.data.title;
    const nextCategory = input.category !== undefined ? category : cur.data.category;
    let nextPath = cur.data.path;
    if (input.path !== undefined && wantPath !== cur.data.path) {
      if (!wantPath) {
        nextPath = '';
      } else {
        const collision = await db
          .from('workbench_materials')
          .select('id')
          .eq('path', wantPath)
          .is('deleted_at', null)
          .maybeSingle();
        if (collision.data && collision.data.id !== cur.data.id) {
          if (pathPolicy === 'error') throw new Error(`路径「${wantPath}」已存在`);
          nextPath = await nextAvailablePath(db, wantPath);
        } else {
          nextPath = wantPath;
        }
      }
    }
    const up = await db
      .from('workbench_materials')
      .update({
        content: nextContent,
        title: nextTitle,
        category: nextCategory,
        path: nextPath,
        ...(input.alias !== undefined ? { alias: sanitize(input.alias, 40) } : {}),
        ...(input.real_name !== undefined ? { real_name: sanitize(input.real_name, 40) } : {}),
        ...(input.raw !== undefined ? { raw: asJson(input.raw) } : {}),
        updated_at: now,
      })
      .eq('id', cur.data.id)
      .select('id,kind,title,category')
      .single();
    if (up.error || !up.data) throw new Error(up.error?.message || '更新知识库失败');
    if (kind === 'knowledge' && nextCategory) await recordFoldersBatch(db, userId, [nextCategory]);
    if (!opts?.skipMirror) await mirrorBestEffort(db, userId);
    return {
      id: up.data.id,
      title: up.data.title,
      category: up.data.category,
      kind: up.data.kind,
      action: mode === 'append' ? 'appended' : 'updated',
      matchedExistingTitle: cur.data.title,
    };
  }

  // 2. 未指定 id 且非强制新建：检索现有活跃资料，优先原地替代/追加
  if (mode !== 'create_new' && (cleanTitle || wantPath)) {
    const existingRes = await db
      .from('workbench_materials')
      .select('id,kind,title,category,path,content')
      .eq('kind', kind)
      .is('deleted_at', null)
      .limit(600);
    const existing = existingRes.error ? [] : (existingRes.data ?? []);
    const wantTitleLow = cleanTitle.toLowerCase();
    const wantTopic = normalizeTopicKey(cleanTitle, wantPath);
    const topFolder = category.split('/')[0] ?? '';

    const pathMatch = wantPath ? existing.find((m) => m.path && m.path.trim() === wantPath) : undefined;
    if (pathMatch && pathPolicy === 'error') {
      throw new Error(`路径「${wantPath}」已存在`);
    }

    let hit =
      (pathPolicy === 'update' ? pathMatch : undefined) ??
      (cleanTitle && category
        ? existing.find((m) => cleanCategory(m.category) === category && m.title.trim().toLowerCase() === wantTitleLow)
        : undefined) ??
      (cleanTitle ? existing.find((m) => m.title.trim().toLowerCase() === wantTitleLow) : undefined);

    if (!hit && wantTopic.length >= 5) {
      const wantDate = dateTokenOf(cleanTitle);
      const wantSub = subtypeOf(cleanTitle);
      const sameTopic = existing.filter((m) => {
        const mt = normalizeTopicKey(m.title, m.path);
        if (mt !== wantTopic) return false;
        // 若两份文档均携带不同明确日期（如 12-08 复盘 vs 12-09 复盘）或不同体裁子类型（如讲课稿 vs 口播稿），严禁模糊覆写
        const existingDate = dateTokenOf(m.title);
        if (wantDate && existingDate && wantDate !== existingDate) return false;
        const existingSub = subtypeOf(m.title);
        if (wantSub && existingSub && wantSub !== existingSub) return false;
        if (!topFolder) return true;
        const mTop = cleanCategory(m.category).split('/')[0] ?? '';
        return !mTop || mTop === topFolder;
      });
      if (sameTopic.length === 1) hit = sameTopic[0];
    }

    if (hit) {
      const nextContent =
        mode === 'append'
          ? (content ? `${hit.content.trimEnd()}\n\n${content}`.slice(0, MAX_CHARS) : hit.content)
          : content;
      const nextTitle = cleanTitle || hit.title;
      const nextCategory = category || hit.category;
      const up = await db
        .from('workbench_materials')
        .update({
          content: nextContent,
          title: nextTitle,
          category: nextCategory,
          ...(input.alias !== undefined ? { alias: sanitize(input.alias, 40) } : {}),
          ...(input.real_name !== undefined ? { real_name: sanitize(input.real_name, 40) } : {}),
          ...(input.raw !== undefined ? { raw: asJson(input.raw) } : {}),
          updated_at: now,
        })
        .eq('id', hit.id)
        .select('id,kind,title,category')
        .single();
      if (up.error || !up.data) throw new Error(up.error?.message || '更新已有资料失败');
      if (kind === 'knowledge' && nextCategory) await recordFoldersBatch(db, userId, [nextCategory]);
      if (!opts?.skipMirror) await mirrorBestEffort(db, userId);
      return {
        id: up.data.id,
        title: up.data.title,
        category: up.data.category,
        kind: up.data.kind,
        action: mode === 'append' ? 'appended' : 'updated',
        matchedExistingTitle: hit.title,
      };
    }
  }

  // 3. 确实无匹配旧稿（或显式 create_new）：处理路径唯一约束后新建
  if (!cleanTitle) throw new Error('新建资料必须提供标题');
  let finalPath = wantPath;
  if (wantPath) {
    const dup = await db
      .from('workbench_materials')
      .select('id')
      .eq('path', wantPath)
      .is('deleted_at', null)
      .maybeSingle();
    if (dup.error) throw new Error('检查知识库路径失败，请重试');
    if (dup.data) {
      if (pathPolicy === 'error') throw new Error(`路径「${wantPath}」已存在`);
      if (pathPolicy === 'update') {
        const up = await db
          .from('workbench_materials')
          .update({
            title: cleanTitle,
            category,
            content,
            ...(input.source ? { source: sanitize(input.source, 200) } : {}),
            ...(input.alias !== undefined ? { alias: sanitize(input.alias, 40) } : {}),
            ...(input.real_name !== undefined ? { real_name: sanitize(input.real_name, 40) } : {}),
            ...(input.raw !== undefined ? { raw: asJson(input.raw) } : {}),
            updated_at: now,
          })
          .eq('id', dup.data.id)
          .select('id,kind,title,category')
          .single();
        if (up.error || !up.data) throw new Error(up.error?.message || '更新资料失败');
        if (kind === 'knowledge' && category) await recordFoldersBatch(db, userId, [category]);
        if (!opts?.skipMirror) await mirrorBestEffort(db, userId);
        return {
          id: up.data.id,
          title: up.data.title,
          category: up.data.category,
          kind: up.data.kind,
          action: 'updated',
        };
      }
      finalPath = await nextAvailablePath(db, wantPath);
    }
  }

  const ins = await db
    .from('workbench_materials')
    .insert({
      owner_id: userId,
      kind,
      category,
      title: cleanTitle,
      content,
      source: sanitize(input.source ?? '手动新建', 200),
      path: finalPath,
      ...(input.alias !== undefined ? { alias: sanitize(input.alias, 40) } : {}),
      ...(input.real_name !== undefined ? { real_name: sanitize(input.real_name, 40) } : {}),
      ...(input.raw !== undefined ? { raw: asJson(input.raw) } : {}),
      updated_at: now,
    })
    .select('id,kind,title,category')
    .single();
  if (ins.error || !ins.data) throw new Error(ins.error?.message || '新建资料失败');
  if (kind === 'knowledge' && category) await recordFoldersBatch(db, userId, [category]);
  if (!opts?.skipMirror) await mirrorBestEffort(db, userId);
  return {
    id: ins.data.id,
    title: ins.data.title,
    category: ins.data.category,
    kind: ins.data.kind,
    action: 'created',
  };
}

export interface BatchWriteDocInput {
  kind?: 'knowledge' | 'business' | 'client' | undefined;
  title: string;
  category?: string | undefined;
  content: string;
  source?: string | undefined;
  path?: string | undefined;
  alias?: string | undefined;
  real_name?: string | undefined;
  raw?: Record<string, string> | undefined;
  proposed_category?: string | null | undefined;
}

export interface SaveBatchOptions {
  dedupeBySource?: boolean | undefined;
  onPathConflict?: PathConflictPolicy | undefined;
  updateCategoryOnSourceMatch?: boolean | undefined;
  preserveTitleOnPathMatch?: boolean | undefined;
  recordFolders?: boolean | undefined;
  extraFolders?: readonly string[] | undefined;
  skipMirror?: boolean | undefined;
}

export interface BatchSaveItemResult {
  id: string;
  title: string;
  category: string;
  source: string;
  path: string;
  updated: boolean;
}

export interface BatchSaveResult {
  items: BatchSaveItemResult[];
  added: number;
  updated: number;
  foldersAdded: number;
}

interface NormalizedBatchDoc {
  kind: 'knowledge' | 'business' | 'client';
  title: string;
  category: string;
  content: string;
  source: string;
  path: string;
  alias: string;
  real_name: string;
  raw: Record<string, string> | undefined;
  proposed_category: string | null | undefined;
}

// 统一批量写入入口：批量查重/解决 (owner_id, path) 碰撞、统一写入 updated_at，并在批次末尾单次更新 folders 与镜像。
export async function saveBatch(
  db: Db,
  userId: string,
  docs: readonly BatchWriteDocInput[],
  opts?: SaveBatchOptions,
): Promise<BatchSaveResult> {
  const prepared: NormalizedBatchDoc[] = [];
  for (const d of docs) {
    const content = sanitize(d.content, MAX_CHARS);
    if (!content) continue;
    const kind = d.kind ?? 'knowledge';
    const proposed =
      d.proposed_category === null
        ? null
        : d.proposed_category !== undefined
          ? (cleanCategory(d.proposed_category) || null)
          : undefined;
    prepared.push({
      kind,
      title: sanitize(d.title, 120) || '未命名资料',
      category: cleanCategory(d.category ?? ''),
      content,
      source: sanitize(d.source ?? '手动新建', 200),
      path: sanitizePath(d.path ?? ''),
      alias: sanitize(d.alias ?? '', 40),
      real_name: sanitize(d.real_name ?? '', 40),
      raw: d.raw,
      proposed_category: proposed,
    });
  }

  if (!prepared.length && !opts?.extraFolders?.length) {
    return { items: [], added: 0, updated: 0, foldersAdded: 0 };
  }

  const dedupeBySource = opts?.dedupeBySource === true;
  const pathPolicy: PathConflictPolicy = opts?.onPathConflict ?? 'suffix';
  const now = new Date().toISOString();

  const existingBySource = new Map<string, { id: string; category: string; path: string }>();
  if (dedupeBySource) {
    const sources = [...new Set(prepared.map((d) => d.source).filter(Boolean))];
    for (let i = 0; i < sources.length; i += 200) {
      const chunk = sources.slice(i, i + 200);
      const res = await db
        .from('workbench_materials')
        .select('id,source,category,path')
        .eq('kind', 'knowledge')
        .is('deleted_at', null)
        .in('source', chunk);
      if (res.error) throw new Error('检查已有资料失败，请重试');
      for (const row of res.data ?? []) {
        if (row.source && !existingBySource.has(row.source)) {
          existingBySource.set(row.source, { id: row.id, category: row.category, path: row.path });
        }
      }
    }
  }

  const existingByPath = new Map<string, { id: string; category: string }>();
  const paths = [...new Set(prepared.map((d) => d.path).filter(Boolean))];
  for (let i = 0; i < paths.length; i += 200) {
    const chunk = paths.slice(i, i + 200);
    const res = await db
      .from('workbench_materials')
      .select('id,path,category')
      .is('deleted_at', null)
      .in('path', chunk);
    if (res.error) throw new Error('检查知识库路径失败，请重试');
    for (const row of res.data ?? []) {
      if (row.path && !existingByPath.has(row.path)) {
        existingByPath.set(row.path, { id: row.id, category: row.category });
      }
    }
  }

  const takenPaths = new Set<string>(existingByPath.keys());
  const toInsert: { doc: NormalizedBatchDoc; resolvedPath: string }[] = [];
  const toUpdate: { id: string; doc: NormalizedBatchDoc; fromSource: boolean }[] = [];
  const folderCandidates = new Set<string>(opts?.extraFolders ?? []);

  for (const d of prepared) {
    if (d.kind === 'knowledge' && d.category) folderCandidates.add(d.category);

    const srcHit = dedupeBySource && d.kind === 'knowledge' ? existingBySource.get(d.source) : undefined;
    if (srcHit) {
      toUpdate.push({ id: srcHit.id, doc: d, fromSource: true });
      continue;
    }

    let resolvedPath = d.path;
    if (resolvedPath) {
      const pathHit = existingByPath.get(resolvedPath);
      if (pathHit) {
        if (pathPolicy === 'error') throw new Error(`路径「${resolvedPath}」已存在`);
        if (pathPolicy === 'update') {
          toUpdate.push({ id: pathHit.id, doc: d, fromSource: false });
          continue;
        }
        if (pathPolicy === 'clear') {
          resolvedPath = '';
        } else {
          resolvedPath = await nextAvailablePath(db, resolvedPath, takenPaths);
        }
      } else if (takenPaths.has(resolvedPath)) {
        if (pathPolicy === 'error') throw new Error(`批次内存在重复路径「${resolvedPath}」`);
        if (pathPolicy === 'clear') {
          resolvedPath = '';
        } else if (pathPolicy === 'update') {
          // 同批次内 update 模式：只保留最后一份同路径新增
          const prevIdx = toInsert.findIndex((x) => x.resolvedPath === resolvedPath);
          if (prevIdx >= 0) toInsert.splice(prevIdx, 1);
        } else {
          resolvedPath = await nextAvailablePath(db, resolvedPath, takenPaths);
        }
      }
      if (resolvedPath) takenPaths.add(resolvedPath);
    }

    toInsert.push({ doc: d, resolvedPath });
  }

  const items: BatchSaveItemResult[] = [];
  let added = 0;
  let updated = 0;

  for (const u of toUpdate) {
    const patch: MaterialUpdate = {
      ...(opts?.preserveTitleOnPathMatch && !u.fromSource ? {} : { title: u.doc.title }),
      content: u.doc.content,
      updated_at: now,
    };
    if (!u.fromSource || opts?.updateCategoryOnSourceMatch) {
      if (u.doc.category) patch.category = u.doc.category;
    }
    if (!u.fromSource && u.doc.source) patch.source = u.doc.source;
    if (u.doc.proposed_category !== undefined) patch.proposed_category = u.doc.proposed_category;
    const r = await db
      .from('workbench_materials')
      .update(patch)
      .eq('id', u.id)
      .select('id,title,category,source,path')
      .single();
    if (r.error || !r.data) throw new Error('资料更新失败，请重试');
    updated += 1;
    items.push({
      id: r.data.id,
      title: r.data.title,
      category: r.data.category,
      source: r.data.source,
      path: r.data.path,
      updated: true,
    });
  }

  for (let i = 0; i < toInsert.length; i += 50) {
    const chunk = toInsert.slice(i, i + 50);
    const payload: MaterialInsert[] = chunk.map(({ doc, resolvedPath }) => ({
      owner_id: userId,
      kind: doc.kind,
      category: doc.category,
      title: doc.title,
      content: doc.content,
      source: doc.source,
      path: resolvedPath,
      alias: doc.alias,
      real_name: doc.real_name,
      ...(doc.raw !== undefined ? { raw: asJson(doc.raw) } : {}),
      ...(doc.proposed_category !== undefined ? { proposed_category: doc.proposed_category } : {}),
      updated_at: now,
    }));
    const ins = await db
      .from('workbench_materials')
      .insert(payload)
      .select('id,title,category,source,path');
    if (ins.error) throw new Error('资料保存失败，请重试');
    for (const row of ins.data ?? []) {
      added += 1;
      items.push({
        id: row.id,
        title: row.title,
        category: row.category,
        source: row.source,
        path: row.path,
        updated: false,
      });
    }
  }

  const foldersAdded = opts?.recordFolders !== false ? await recordFoldersBatch(db, userId, folderCandidates) : 0;
  if (items.length > 0 && !opts?.skipMirror) {
    await mirrorBestEffort(db, userId);
  }
  return { items, added, updated, foldersAdded };
}

export async function softDelete(
  db: Db,
  userId: string,
  input: { ids?: readonly string[]; categoryPath?: string; skipMirror?: boolean },
): Promise<{ count: number; deletedIds: string[] }> {
  const now = new Date().toISOString();
  const deletedIds: string[] = [];

  if (input.ids?.length) {
    const uniqueIds = [...new Set(input.ids)];
    for (let i = 0; i < uniqueIds.length; i += 200) {
      const chunk = uniqueIds.slice(i, i + 200);
      const r = await db
        .from('workbench_materials')
        .update({ deleted_at: now, updated_at: now })
        .in('id', chunk)
        .is('deleted_at', null)
        .select('id');
      if (r.error) throw new Error('移入回收站失败，什么都没有删，请重试');
      for (const row of r.data ?? []) deletedIds.push(row.id);
    }
  }

  if (input.categoryPath) {
    const path = cleanCategory(input.categoryPath);
    if (!path) throw new Error('没找到这个分类');
    const inside = (c: string) => c === path || c.startsWith(`${path}/`);
    const all = await db
      .from('workbench_materials')
      .select('id,category')
      .eq('kind', 'knowledge')
      .is('deleted_at', null)
      .limit(MAX_MATERIAL_ROWS);
    if (all.error) throw new Error('删除失败，请重试');
    const catIds = (all.data ?? []).filter((m) => inside(m.category)).map((m) => m.id);
    for (let i = 0; i < catIds.length; i += 200) {
      const chunk = catIds.slice(i, i + 200);
      const r = await db
        .from('workbench_materials')
        .update({ deleted_at: now, updated_at: now })
        .in('id', chunk)
        .is('deleted_at', null)
        .select('id');
      if (r.error) throw new Error('移入回收站失败，什么都没有删，请重试');
      for (const row of r.data ?? []) deletedIds.push(row.id);
    }
    await mutateKb(
      db,
      userId,
      (kb) => (kb.folders.some(inside) ? { patch: { folders: kb.folders.filter((f) => !inside(f)) }, result: undefined } : { result: undefined }),
      { errorMessage: '文件已删除，但空分类没有去掉，请重试' },
    );
  }

  if (!input.skipMirror) await mirrorBestEffort(db, userId);
  return { count: deletedIds.length, deletedIds };
}

export async function restoreFromTrash(
  db: Db,
  userId: string,
  ids: readonly string[],
  opts?: { skipMirror?: boolean },
): Promise<{ count: number }> {
  if (!ids.length) return { count: 0 };
  const trashed = await db
    .from('workbench_materials')
    .select('id,path')
    .in('id', [...ids])
    .not('deleted_at', 'is', null);
  if (trashed.error) throw new Error('读取回收站失败，请重试');
  const trashedRows = trashed.data ?? [];
  if (!trashedRows.length) return { count: 0 };

  const paths = [...new Set(trashedRows.map((m) => m.path).filter(Boolean))];
  const active = paths.length
    ? await db.from('workbench_materials').select('path').is('deleted_at', null).in('path', paths)
    : { data: [], error: null };
  if (active.error) throw new Error('检查已有文件失败，请重试');
  const taken = new Set((active.data ?? []).map((m) => m.path));

  const now = new Date().toISOString();
  let count = 0;
  for (const m of trashedRows) {
    const patch: MaterialUpdate = { deleted_at: null, updated_at: now };
    if (m.path) {
      let target = m.path;
      if (taken.has(target)) {
        target = `恢复/${m.id.slice(0, 8)}/${m.path}`.slice(0, 500);
        patch.path = target;
      }
      taken.add(target);
    }
    const r = await db
      .from('workbench_materials')
      .update(patch)
      .eq('id', m.id)
      .not('deleted_at', 'is', null);
    if (r.error) throw new Error('恢复失败，请重试');
    count += 1;
  }

  if (count > 0 && !opts?.skipMirror) await mirrorBestEffort(db, userId);
  return { count };
}

export async function purgeDeleted(
  db: Db,
  userId: string,
  opts?: { ids?: readonly string[] },
): Promise<{ count: number }> {
  let query = db.from('workbench_materials').delete();
  if (opts?.ids?.length) {
    query = query.in('id', [...opts.ids]);
  }
  const r = await query.not('deleted_at', 'is', null).select('id,kind,title');
  if (r.error) throw new Error(opts?.ids?.length ? '彻底删除失败，请重试' : '清空回收站失败，请重试');
  const rows = r.data ?? [];
  if (rows.length) {
    const now = new Date().toISOString();
    const { recordSyncTombstones } = await import('./workspace-bundle.server');
    await recordSyncTombstones(
      db,
      userId,
      rows.map((m) => ({ kind: 'material', id: m.id, key: `${m.kind}:${m.title}`, deletedAt: now })),
    );
  }
  return { count: rows.length };
}

export type MoveOrRenameInput =
  | { kind: 'rename_file'; id: string; title: string; skipMirror?: boolean }
  | { kind: 'batch_rename_files'; items: { id: string; title: string }[]; skipMirror?: boolean }
  | { kind: 'rename_folder'; oldPath: string; newPath: string; allowMerge: boolean; skipMirror?: boolean }
  | { kind: 'move_file'; id: string; category: string; proposal?: boolean; skipMirror?: boolean }
  | { kind: 'settle_proposals'; accept: boolean; skipMirror?: boolean }
  | { kind: 'propose_categories'; items: { id: string; category: string }[] };

export async function moveOrRenamePath(
  db: Db,
  userId: string,
  input: { kind: 'rename_file'; id: string; title: string; skipMirror?: boolean },
): Promise<{ id: string; title: string }>;
export async function moveOrRenamePath(
  db: Db,
  userId: string,
  input: { kind: 'batch_rename_files'; items: { id: string; title: string }[]; skipMirror?: boolean },
): Promise<{ updated: number }>;
export async function moveOrRenamePath(
  db: Db,
  userId: string,
  input: { kind: 'rename_folder'; oldPath: string; newPath: string; allowMerge: boolean; skipMirror?: boolean },
): Promise<
  | { ok: false; conflict: true; targetPath: string; existingCount: number }
  | { ok: true; newPath: string; updatedFiles: number }
>;
export async function moveOrRenamePath(
  db: Db,
  userId: string,
  input: { kind: 'move_file'; id: string; category: string; proposal?: boolean; skipMirror?: boolean },
): Promise<{ ok: true; category: string }>;
export async function moveOrRenamePath(
  db: Db,
  userId: string,
  input: { kind: 'settle_proposals'; accept: boolean; skipMirror?: boolean },
): Promise<{ ok: true; updated: number }>;
export async function moveOrRenamePath(
  db: Db,
  userId: string,
  input: { kind: 'propose_categories'; items: { id: string; category: string }[] },
): Promise<{ updatedItems: { id: string; title: string; proposed_category: string }[] }>;
export async function moveOrRenamePath(db: Db, userId: string, input: MoveOrRenameInput): Promise<unknown> {
  const now = new Date().toISOString();

  if (input.kind === 'rename_file') {
    const checked = validateFileTitle(input.title);
    if (!checked.ok) throw new Error(checked.error);
    const res = await db
      .from('workbench_materials')
      .update({ title: checked.title, updated_at: now })
      .eq('id', input.id)
      .eq('kind', 'knowledge')
      .is('deleted_at', null)
      .select('id,title')
      .single();
    if (res.error) throw new Error('没找到这份资料或改名失败，请重试');
    if (!input.skipMirror) await mirrorBestEffort(db, userId);
    return { id: input.id, title: checked.title };
  }

  if (input.kind === 'batch_rename_files') {
    const validated: { id: string; title: string }[] = [];
    for (const item of input.items) {
      const checked = validateFileTitle(item.title);
      if (!checked.ok) throw new Error(checked.error);
      validated.push({ id: item.id, title: checked.title });
    }
    let updated = 0;
    for (const item of validated) {
      const r = await db
        .from('workbench_materials')
        .update({ title: item.title, updated_at: now })
        .eq('id', item.id)
        .eq('kind', 'knowledge')
        .is('deleted_at', null);
      if (r.error) throw new Error('批量改名保存失败，请重试');
      updated += 1;
    }
    if (updated > 0 && !input.skipMirror) await mirrorBestEffort(db, userId);
    return { updated };
  }

  if (input.kind === 'rename_folder') {
    const [matRes, stRes] = await Promise.all([
      db
        .from('workbench_materials')
        .select('id,category,proposed_category')
        .eq('kind', 'knowledge')
        .is('deleted_at', null)
        .limit(MAX_MATERIAL_ROWS),
      db.from('workbench_settings').select('kb').maybeSingle(),
    ]);
    if (matRes.error) throw new Error('读取知识库分类失败，请重试');
    const rows = (matRes.data ?? []) as { id: string; category: string; proposed_category: string | null }[];
    const kb = kbShape.parse(stRes.data?.kb ?? {});

    const plan = planFolderRename({
      oldPath: input.oldPath,
      newPath: input.newPath,
      categories: rows.map((r) => r.category),
      folders: kb.folders,
    });
    if (!plan.ok) throw new Error(plan.error);
    if (plan.conflict && !input.allowMerge) {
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
      const nextProp =
        propChanged && r.proposed_category
          ? rewriteCategoryPrefix(r.proposed_category, plan.oldPath, plan.newPath)
          : r.proposed_category;
      const up = await db
        .from('workbench_materials')
        .update({
          category: nextCat,
          ...(propChanged ? { proposed_category: nextProp } : {}),
          updated_at: now,
        })
        .eq('id', r.id);
      if (up.error) throw new Error('更新文件夹下的资料路径失败，请重试');
      updatedFiles += 1;
    }

    await patchKb(db, userId, { folders: plan.nextFolders });
    if (!input.skipMirror) await mirrorBestEffort(db, userId);
    return { ok: true, newPath: plan.newPath, updatedFiles };
  }

  if (input.kind === 'move_file') {
    const category = cleanCategory(input.category) || UNSORTED;
    const r = await db
      .from('workbench_materials')
      .update(input.proposal ? { proposed_category: category, updated_at: now } : { category, updated_at: now })
      .eq('id', input.id)
      .eq('kind', 'knowledge')
      .is('deleted_at', null);
    if (r.error) throw new Error('移动失败，请重试');
    if (!input.proposal && category) {
      await recordFoldersBatch(db, userId, [category]);
    }
    if (!input.skipMirror) await mirrorBestEffort(db, userId);
    return { ok: true, category };
  }

  if (input.kind === 'settle_proposals') {
    const ms = await db
      .from('workbench_materials')
      .select('id,proposed_category')
      .eq('kind', 'knowledge')
      .is('deleted_at', null)
      .not('proposed_category', 'is', null)
      .limit(MAX_MATERIAL_ROWS);
    if (ms.error) throw new Error('处理分类失败，请重试');
    const rows = (ms.data ?? []) as { id: string; proposed_category: string | null }[];

    if (input.accept) {
      if (!rows.length) throw new Error('现在没有待确认的方案');
      const groups = new Map<string, string[]>();
      for (const m of rows) {
        const c = cleanCategory(m.proposed_category ?? '') || UNSORTED;
        groups.set(c, [...(groups.get(c) ?? []), m.id]);
      }
      for (const [category, ids] of groups) {
        const r = await db
          .from('workbench_materials')
          .update({ category, proposed_category: null, updated_at: now })
          .in('id', ids);
        if (r.error) throw new Error('固化没有完成，请再点一次');
      }
    } else if (rows.length) {
      const r = await db
        .from('workbench_materials')
        .update({ proposed_category: null, updated_at: now })
        .in('id', rows.map((m) => m.id));
      if (r.error) throw new Error('没有放弃成功，请重试');
    }

    await mutateKb(db, userId, (kb) => ({
      patch: { chat: input.accept ? kb.chat : [], fixedAt: input.accept ? now : kb.fixedAt },
      result: undefined,
    }));
    if (input.accept && !input.skipMirror) await mirrorBestEffort(db, userId);
    return { ok: true, updated: rows.length };
  }

  // propose_categories: AI 提议分类，严格只写 proposed_category，不改 category。
  const updatedItems: { id: string; title: string; proposed_category: string }[] = [];
  for (const item of input.items) {
    const category = cleanCategory(item.category);
    if (!category) continue;
    const up = await db
      .from('workbench_materials')
      .update({ proposed_category: category, updated_at: now })
      .eq('id', item.id)
      .eq('kind', 'knowledge')
      .is('deleted_at', null)
      .select('id,title,proposed_category');
    if (up.error) throw new Error(`提议分类失败：${up.error.message}`);
    for (const row of up.data ?? []) {
      updatedItems.push({ id: row.id, title: row.title, proposed_category: row.proposed_category ?? category });
    }
  }
  return { updatedItems };
}

export async function splitLargeFile(
  db: Db,
  userId: string,
  input: {
    originName: string;
    originMaterialId?: string | undefined;
    originAction: 'keep_marked' | 'trash' | 'ignore';
    parts: { title: string; category: string; content: string; source: string }[];
  },
): Promise<{ savedIds: string[]; foldersAdded: number }> {
  const saved = await saveBatch(
    db,
    userId,
    input.parts.map((p) => ({
      kind: 'knowledge' as const,
      category: p.category,
      title: p.title || '拆分片段',
      content: p.content,
      source: p.source,
      path: '',
    })),
    { onPathConflict: 'suffix', skipMirror: true, recordFolders: true },
  );

  if (input.originMaterialId && input.originAction !== 'ignore') {
    if (input.originAction === 'trash') {
      await softDelete(db, userId, { ids: [input.originMaterialId], skipMirror: true });
    } else if (input.originAction === 'keep_marked') {
      const orig = await db
        .from('workbench_materials')
        .select('source')
        .eq('id', input.originMaterialId)
        .maybeSingle();
      const oldSrc = ((orig.data as { source?: string } | null)?.source ?? '').replace(/\s*·\s*已拆成 \d+ 份$/, '');
      const marked = `${oldSrc ? `${oldSrc} · ` : ''}已拆成 ${input.parts.length} 份`.slice(0, 200);
      await db
        .from('workbench_materials')
        .update({ source: marked, updated_at: new Date().toISOString() })
        .eq('id', input.originMaterialId);
    }
  }

  await mirrorBestEffort(db, userId);
  return { savedIds: saved.items.map((x) => x.id), foldersAdded: saved.foldersAdded };
}

export const KnowledgeRepository = {
  upsertTaskOutputMaterials,
  writeDoc: writeKnowledgeDoc,
  saveBatch,
  softDelete,
  restoreFromTrash,
  purgeDeleted,
  moveOrRenamePath,
  splitLargeFile,
} as const;
