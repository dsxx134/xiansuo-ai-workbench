// Skill 的服务端函数。账号里保存的 Skill 各种登录方式都能用；本机文件夹那部分只在本机版、且请求来自本机时可用，接入只记路径，不复制文件。
import { createServerFn } from '@tanstack/react-start';
import { getRequest, setResponseHeader } from '@tanstack/react-start/server';
import { z } from 'zod';
import { requireUser } from './require-user';
import { savedSkillInput, type SkillMeta } from './skills';

const EXTRA_LOCAL_SKILL_DIRS = ['.gemini/skills', '.gemini/antigravity/skills'] as const;

async function localOnly(): Promise<boolean> {
  try { setResponseHeader('cache-control', 'no-store'); } catch { /* ignore */ }
  const { serverAuthMode } = await import('./hosting');
  if (serverAuthMode() !== 'local') return false;
  const { localRequestAllowed } = await import('./caller.server');
  if (!localRequestAllowed(getRequest())) throw new Error('仅允许从本机访问 Skill 设置。');
  return true;
}

export interface SkillOverview { available: boolean; dirs: { dir: string; ok: boolean; skills: SkillMeta[] }[]; candidates: { dir: string; count: number }[] }
export interface LocalSkillSummary { dir: string; name: string; title: string; description: string; registered: boolean }

async function discoverAllCandidates(registeredDirs: readonly string[]) {
  const { resolveDir, listSkills, defaultCandidates } = await import('./skills.server');
  const os = await import('node:os');
  const path = await import('node:path');
  const base = await defaultCandidates();
  const seen = new Set(base.map((c) => c.dir));
  const home = os.homedir();
  for (const rel of EXTRA_LOCAL_SKILL_DIRS) {
    const real = await resolveDir(path.join(home, rel));
    if (real && !seen.has(real)) {
      seen.add(real);
      const list = await listSkills(real);
      if (list.length > 0) base.push({ dir: real, count: list.length });
    }
  }
  const regSet = new Set(registeredDirs);
  return base.filter((c) => !regSet.has(c.dir));
}

export const getSkillsFn = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }): Promise<SkillOverview> => {
  if (!(await localOnly())) return { available: false, dirs: [], candidates: [] };
  const { kbShape } = await import('./settings-shape');
  const { listSkills, resolveDir } = await import('./skills.server');
  const st = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  const dirs = await Promise.all(kb.skillDirs.map(async (dir) => { const real = await resolveDir(dir); return { dir, ok: !!real, skills: real ? await listSkills(real) : [] }; }));
  const candidates = await discoverAllCandidates(kb.skillDirs);
  return { available: true, dirs, candidates };
});

export const listLocalSkillsFn = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }): Promise<{ available: boolean; skills: LocalSkillSummary[] }> => {
  if (!(await localOnly())) return { available: false, skills: [] };
  const { kbShape } = await import('./settings-shape');
  const { listSkills, resolveDir } = await import('./skills.server');
  const st = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
  const kb = kbShape.parse(st.data?.kb ?? {});
  const out: LocalSkillSummary[] = [];
  const seenKey = new Set<string>();
  const resolvedDirs = await Promise.all(kb.skillDirs.map(async (dir) => ({ dir, real: await resolveDir(dir) })));
  for (const { real } of resolvedDirs) {
    if (!real) continue;
    const list = await listSkills(real);
    for (const s of list) {
      const k = `${real}::${s.name}`;
      if (seenKey.has(k)) continue;
      seenKey.add(k);
      out.push({ dir: real, name: s.name, title: s.title, description: s.description, registered: true });
    }
  }
  const candidates = await discoverAllCandidates(resolvedDirs.map((x) => x.real ?? x.dir));
  for (const c of candidates) {
    const list = await listSkills(c.dir);
    for (const s of list) {
      const k = `${c.dir}::${s.name}`;
      if (seenKey.has(k)) continue;
      seenKey.add(k);
      out.push({ dir: c.dir, name: s.name, title: s.title, description: s.description, registered: false });
    }
  }
  return { available: true, skills: out };
});

export const addSkillDirFn = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ dir: z.string().trim().min(1, '请填写文件夹路径').max(300) }).parse(d)).handler(async ({ data, context }) => {
  if (!(await localOnly())) throw new Error('本机 Skill 只在本机版可用。');
  const { resolveDir, listSkills } = await import('./skills.server');
  const { mutateKb } = await import('./kb-settings.server');
  const { scheduleLocalCloudSync } = await import('./methodology-store.server');
  const real = await resolveDir(data.dir);
  if (!real) throw new Error('找不到这个文件夹，请填完整路径（可以用 ~ 表示主目录）');
  await mutateKb(
    context.supabase,
    context.userId,
    (kb) => {
      if (kb.skillDirs.includes(real)) return { result: undefined };
      if (kb.skillDirs.length >= 20) throw new Error('最多接入 20 个 Skill 文件夹');
      return { patch: { skillDirs: [...kb.skillDirs, real] }, result: undefined };
    },
    { errorMessage: '没有接入成功，请重试' },
  );
  scheduleLocalCloudSync(context.supabase, context.userId);
  return { dir: real, count: (await listSkills(real)).length };
});

// 移除只删工作台里的记录，电脑上的文件不动。
export const removeSkillDirFn = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ dir: z.string().min(1).max(300) }).parse(d)).handler(async ({ data, context }) => {
  if (!(await localOnly())) throw new Error('本机 Skill 只在本机版可用。');
  const { mutateKb } = await import('./kb-settings.server');
  const { scheduleLocalCloudSync } = await import('./methodology-store.server');
  await mutateKb(
    context.supabase,
    context.userId,
    (kb) => ({ patch: { skillDirs: kb.skillDirs.filter((d) => d !== data.dir) }, result: undefined }),
    { errorMessage: '没有移除成功，请重试' },
  );
  scheduleLocalCloudSync(context.supabase, context.userId);
  return { ok: true };
});

// 把本机扫描到的 Skill 说明导入账号 Skill 库（只读原文件文字，不改原文件；供跨设备同步或云端共用）。
export const importLocalSkillFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ dir: z.string().min(1).max(300), name: z.string().min(1).max(120) }).parse(d))
  .handler(async ({ data, context }) => {
    if (!(await localOnly())) throw new Error('本机 Skill 只在本机版可用。');
    const { kbShape } = await import('./settings-shape');
    const { readSkill, resolveDir } = await import('./skills.server');
    const { upsertSkill } = await import('./methodology-store.server');
    const realDir = await resolveDir(data.dir);
    if (!realDir) throw new Error('找不到这个本机 Skill 文件夹');
    const st = await context.supabase.from('workbench_settings').select('kb').maybeSingle();
    const kb = kbShape.parse(st.data?.kb ?? {});
    const candidates = await discoverAllCandidates(kb.skillDirs);
    const allowedRoots = [...new Set([...kb.skillDirs, ...candidates.map((c) => c.dir)])];
    const read = await readSkill({ dir: realDir, name: data.name }, allowedRoots);
    const saved = await upsertSkill(context.supabase, context.userId, {
      name: read.title || data.name,
      content: read.text,
      matchByName: true,
      overwrite: true,
    });
    return { id: saved.id, name: saved.name, created: saved.created };
  });

// ── 账号里保存的 Skill（上传或粘贴）：只存文字，不存文件本身。──
export interface SavedSkill { id: string; name: string; description: string; chars: number; updatedAt: string }

export const getSavedSkillsFn = createServerFn({ method: 'GET' }).middleware([requireUser]).handler(async ({ context }): Promise<SavedSkill[]> => {
  const { listSkills } = await import('./methodology-store.server');
  return listSkills(context.supabase);
});

export const getSavedSkillFn = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const { getSkill } = await import('./methodology-store.server');
  const skill = await getSkill(context.supabase, data.id);
  if (!skill) throw new Error('这个 Skill 已经不在了');
  return { id: skill.id, name: skill.name, content: skill.content };
});

export const saveSkillFn = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => savedSkillInput.parse(d)).handler(async ({ data, context }) => {
  const { upsertSkill } = await import('./methodology-store.server');
  const res = await upsertSkill(context.supabase, context.userId, {
    ...(data.id ? { id: data.id } : {}),
    name: data.name,
    content: data.content,
  });
  return { id: res.id, name: res.name };
});

// 只删这条 Skill；引用它的 SOP 步骤不动，下次运行到时会暂停提醒。
export const deleteSkillFn = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const { deleteSkill } = await import('./methodology-store.server');
  await deleteSkill(context.supabase, context.userId, data.id);
  return { ok: true };
});
