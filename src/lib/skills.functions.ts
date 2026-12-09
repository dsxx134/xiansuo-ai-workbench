// Skill 的服务端函数。账号里保存的 Skill 各种登录方式都能用；本机文件夹那部分只在本机版、且请求来自本机时可用，接入只记路径，不复制文件。
import { createServerFn } from '@tanstack/react-start';
import { getRequest, setResponseHeader } from '@tanstack/react-start/server';
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import { requireUser } from './require-user';
import { SAVED_SKILL_LIMIT, savedSkillFields, savedSkillInput, type SkillMeta } from './skills';

const json = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

async function localOnly(): Promise<boolean> {
  try { setResponseHeader('cache-control', 'no-store'); } catch { /* ignore */ }
  const { serverAuthMode } = await import('./hosting');
  if (serverAuthMode() !== 'local') return false;
  const { localRequestAllowed } = await import('./caller.server');
  if (!localRequestAllowed(getRequest())) throw new Error('仅允许从本机访问 Skill 设置。');
  return true;
}

export interface SkillOverview { available: boolean; dirs: { dir: string; ok: boolean; skills: SkillMeta[] }[]; candidates: { dir: string; count: number }[] }

export const getSkillsFn = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }): Promise<SkillOverview> => {
  if (!(await localOnly())) return { available: false, dirs: [], candidates: [] };
  const { kbShape } = await import('./settings-shape');
  const { listSkills, resolveDir, defaultCandidates } = await import('./skills.server');
  const st = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  const dirs = await Promise.all(kb.skillDirs.map(async (dir) => { const real = await resolveDir(dir); return { dir, ok: !!real, skills: real ? await listSkills(real) : [] }; }));
  const candidates = (await defaultCandidates()).filter((c) => !kb.skillDirs.includes(c.dir));
  return { available: true, dirs, candidates };
});

export const addSkillDirFn = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ dir: z.string().trim().min(1, '请填写文件夹路径').max(300) }).parse(d)).handler(async ({ data, context }) => {
  if (!(await localOnly())) throw new Error('本机 Skill 只在本机版可用。');
  const { kbShape } = await import('./settings-shape');
  const { resolveDir, listSkills } = await import('./skills.server');
  const real = await resolveDir(data.dir);
  if (!real) throw new Error('找不到这个文件夹，请填完整路径（可以用 ~ 表示主目录）');
  const st = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  if (kb.skillDirs.includes(real)) return { dir: real, count: (await listSkills(real)).length };
  if (kb.skillDirs.length >= 20) throw new Error('最多接入 20 个 Skill 文件夹');
  const r = await context.supabase.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, skillDirs: [...kb.skillDirs, real] }) });
  if (r.error) throw new Error('没有接入成功，请重试');
  return { dir: real, count: (await listSkills(real)).length };
});

// 移除只删工作台里的记录，电脑上的文件不动。
export const removeSkillDirFn = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ dir: z.string().min(1).max(300) }).parse(d)).handler(async ({ data, context }) => {
  if (!(await localOnly())) throw new Error('本机 Skill 只在本机版可用。');
  const { kbShape } = await import('./settings-shape');
  const st = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  const r = await context.supabase.from('workbench_settings').upsert({ owner_id: context.userId, kb: json({ ...kb, skillDirs: kb.skillDirs.filter((d) => d !== data.dir) }) });
  if (r.error) throw new Error('没有移除成功，请重试');
  return { ok: true };
});

// ── 账号里保存的 Skill（上传或粘贴）：只存文字，不存文件本身。──
export interface SavedSkill { id: string; name: string; description: string; chars: number; updatedAt: string }

export const getSavedSkillsFn = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }): Promise<SavedSkill[]> => {
  const r = await context.supabase.from('workbench_skills').select('id,name,description,content,updated_at').order('created_at', { ascending: false }).limit(SAVED_SKILL_LIMIT);
  if (r.error) throw new Error('没有读到 Skill，请刷新重试');
  return (r.data ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description, chars: s.content.length, updatedAt: s.updated_at }));
});

export const getSavedSkillFn = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_skills').select('id,name,content').eq('id', data.id).maybeSingle();
  if (!r.data) throw new Error('这个 Skill 已经不在了');
  return { id: r.data.id, name: r.data.name, content: r.data.content };
});

export const saveSkillFn = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => savedSkillInput.parse(d)).handler(async ({ data, context }) => {
  const fields = savedSkillFields(data);
  const db = context.supabase;
  if (data.id) {
    const r = await db.from('workbench_skills').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', data.id).select('id,name').maybeSingle();
    if (r.error || !r.data) throw new Error('没有保存成功，请重试');
    return { id: r.data.id, name: r.data.name };
  }
  const have = await db.from('workbench_skills').select('id').limit(SAVED_SKILL_LIMIT);
  if ((have.data ?? []).length >= SAVED_SKILL_LIMIT) throw new Error(`最多保存 ${SAVED_SKILL_LIMIT} 个 Skill，请先删掉不用的`);
  const r = await db.from('workbench_skills').insert({ owner_id: context.userId, ...fields }).select('id,name').single();
  if (r.error || !r.data) throw new Error('没有保存成功，请重试');
  return { id: r.data.id, name: r.data.name };
});

// 只删这条 Skill；引用它的 SOP 步骤不动，下次运行到时会暂停提醒。
export const deleteSkillFn = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_skills').delete().eq('id', data.id).select('id,name');
  if (r.error) throw new Error('没有删除成功，请重试');
  if (r.data?.length) {
    const now = new Date().toISOString();
    const { recordSyncTombstones } = await import('./workspace-bundle.server');
    await recordSyncTombstones(
      context.supabase,
      context.userId,
      r.data.map((s) => ({ kind: 'skill', id: s.id, key: s.name, deletedAt: now })),
    );
  }
  return { ok: true };
});
