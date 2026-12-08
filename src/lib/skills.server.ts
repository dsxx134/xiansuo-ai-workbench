// 本机 Skill 目录的只读访问：只在本机版服务端用。每次读都先求真实路径，确认还在已接入的根目录里。
import { DEFAULT_SKILL_DIRS, insideRoot, parseSkillMeta, truncateSkill, validSkillName, type LocalSkillRef, type SkillMeta } from './skills';
import { log } from './log.server';

async function mods() {
  const fs = await import('node:fs/promises'); const path = await import('node:path'); const os = await import('node:os');
  return { fs, path, os };
}

export async function resolveDir(raw: string): Promise<string | null> {
  const { fs, path, os } = await mods();
  const expanded = raw.trim().replace(/^~(?=$|[\\/])/, os.homedir());
  if (!expanded || !path.isAbsolute(expanded)) return null;
  try { const real = await fs.realpath(expanded); return (await fs.stat(real)).isDirectory() ? real : null; } catch { return null; }
}

export async function listSkills(root: string): Promise<SkillMeta[]> {
  const { fs, path } = await mods();
  const real = await resolveDir(root);
  if (!real) return [];
  const entries = await fs.readdir(real, { withFileTypes: true }).catch(() => []);
  const out: SkillMeta[] = [];
  for (const e of entries.slice(0, 500)) {
    if (!validSkillName(e.name) || e.name.startsWith('.')) continue;
    try {
      const dir = await fs.realpath(path.join(real, e.name));
      if (!insideRoot(real, dir)) continue;
      const file = path.join(dir, 'SKILL.md');
      const head = (await fs.readFile(file, 'utf8')).slice(0, 4000);
      out.push(parseSkillMeta(e.name, head));
    } catch { /* 不是 Skill 文件夹 */ }
    if (out.length >= 200) break;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function defaultCandidates(): Promise<{ dir: string; count: number }[]> {
  const { path, os } = await mods();
  const home = os.homedir();
  const found = await Promise.all(DEFAULT_SKILL_DIRS.map(async (rel) => {
    const dir = path.join(home, rel); const real = await resolveDir(dir);
    return real ? { dir: real, count: (await listSkills(real)).length } : null;
  }));
  return found.filter((x): x is { dir: string; count: number } => !!x);
}

// 读一个 Skill 的说明：SKILL.md 加同级的 .md 文件，总长有上限。
export async function readSkill(ref: LocalSkillRef, registered: string[]): Promise<{ title: string; text: string; truncated: boolean }> {
  const started = Date.now();
  const { fs, path } = await mods();
  const fail = (why: string) => { log('warn', 'skill.read', { ok: false, ms: Date.now() - started }); return new Error(why); };
  if (!validSkillName(ref.name)) throw fail(`Skill「${ref.name}」的名字不对`);
  const root = await resolveDir(ref.dir);
  const allowed = root && (await Promise.all(registered.map(resolveDir))).some((r) => r === root);
  if (!root || !allowed) throw fail(`Skill「${ref.name}」所在的文件夹没有接入或已不存在，请到「Skill」板块重新扫描`);
  let dir: string;
  try { dir = await fs.realpath(path.join(root, ref.name)); } catch { throw fail(`找不到 Skill「${ref.name}」，可能已被删除或改名，请到「Skill」板块重新扫描`); }
  if (!insideRoot(root, dir)) throw fail(`Skill「${ref.name}」指向了接入文件夹以外的位置，已拒绝读取`);
  let main: string;
  try { main = await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8'); } catch { throw fail(`Skill「${ref.name}」里没有 SKILL.md`); }
  const parts = [main];
  const siblings = (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isFile() && /\.md$/i.test(e.name) && e.name !== 'SKILL.md').slice(0, 20);
  for (const e of siblings) {
    try { const real = await fs.realpath(path.join(dir, e.name)); if (insideRoot(dir, real)) parts.push(`\n\n# ${e.name}\n\n${await fs.readFile(real, 'utf8')}`); } catch { /* 跳过 */ }
  }
  const { text, truncated } = truncateSkill(parts.join(''));
  log('info', 'skill.read', { ok: true, chars: text.length, truncated, ms: Date.now() - started });
  return { title: parseSkillMeta(ref.name, main).title, text, truncated };
}
