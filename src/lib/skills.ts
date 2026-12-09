// 本机 Skill 的纯规则：引用的形状、SKILL.md 头部解析、路径是否还在已接入的目录里。不碰文件系统，浏览器和服务端都能用。
import { z } from 'zod';

// 一步引用一个 Skill，有两种来源：
// - 账号里的（上传或粘贴保存的）：id = 那条记录，name = 当时的名称（记录删了也能说出名字）。
// - 本机文件夹里的（只在本机版）：dir = 已接入的根目录，name = 根目录下的子文件夹名。
export const savedSkillRefSchema = z.object({ id: z.string().uuid(), name: z.string().min(1).max(120) });
export const localSkillRefSchema = z.object({ dir: z.string().min(1).max(300), name: z.string().min(1).max(120) });
export const skillRefSchema = z.union([savedSkillRefSchema, localSkillRefSchema]);
export type LocalSkillRef = z.infer<typeof localSkillRefSchema>;
export type SkillRef = z.infer<typeof skillRefSchema>;
export const isSavedSkill = (r: SkillRef): r is z.infer<typeof savedSkillRefSchema> => 'id' in r;
// 两个引用是不是同一个 Skill（也用作下拉框的值）。
export const skillRefKey = (r: SkillRef | null | undefined): string => (!r ? '' : isSavedSkill(r) ? `saved::${r.id}` : `${r.dir}::${r.name}`);

// 账号里保存的 Skill：名称、一句话说明、说明全文。
export const SAVED_SKILL_LIMIT = 100;
export const savedSkillInput = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().max(120).default(''),
  content: z.string().max(256 * 1024, 'Skill 说明太长了，请控制在 25 万字以内').refine((v) => v.trim().length > 0, '请粘贴或上传 Skill 说明'),
});
// 没填名称就从说明开头取；说明里也没有就叫「未命名 Skill」。
export function savedSkillFields(input: { name: string; content: string }): { name: string; description: string; content: string } {
  const content = input.content.replace(/\u0000/g, '').trim();
  const meta = parseSkillMeta('', content);
  return { name: (input.name.trim() || meta.title || '未命名 Skill').slice(0, 120), description: meta.description.slice(0, 300), content };
}

// 成果卡上的「外部调用记录」：只记用了什么、何时、成没成、读了多少字，不记正文。
export const callSchema = z.object({ kind: z.enum(['skill', 'agent', 'connector']), name: z.string().max(120), at: z.string().max(40), ok: z.boolean(), chars: z.number().int().nonnegative() });
export type ExternalCall = z.infer<typeof callSchema>;

export const SKILL_MAX_CHARS = 256 * 1024;
// 交接资料建议的默认扫描位置（相对用户主目录）。
export const DEFAULT_SKILL_DIRS = ['.codex/skills', '.claude/skills', '.agents/skills', '.xiansuo/skills'] as const;

export interface SkillMeta { name: string; title: string; description: string }

// 读 SKILL.md 开头 --- 之间的 name / description；没有头部就用文件夹名和正文第一行。
export function parseSkillMeta(folder: string, text: string): SkillMeta {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const field = (key: string) => {
    if (!m?.[1]) return '';
    const line = m[1].split(/\r?\n/).find((l) => l.trimStart().startsWith(`${key}:`));
    return line ? line.slice(line.indexOf(':') + 1).trim().replace(/^["']|["']$/g, '') : '';
  };
  const body = m ? text.slice(m[0].length) : text;
  const firstLine = body.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
  return { name: folder, title: (field('name') || folder).slice(0, 120), description: (field('description') || firstLine).slice(0, 300) };
}

// 子文件夹名只能是一层普通名字，不能带分隔符或 . / ..。
export function validSkillName(name: string): boolean {
  return !!name && name.length <= 120 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
// 真实路径（已解析符号链接）是否仍在根目录里。
export function insideRoot(root: string, target: string): boolean {
  const r = norm(root); const t = norm(target);
  return !!r && (t === r || t.startsWith(`${r}/`));
}

export function truncateSkill(text: string): { text: string; truncated: boolean } {
  return text.length > SKILL_MAX_CHARS ? { text: `${text.slice(0, SKILL_MAX_CHARS)}\n\n【Skill 说明过长，后面的内容已截断】`, truncated: true } : { text, truncated: false };
}
