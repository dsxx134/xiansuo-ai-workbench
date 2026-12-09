import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SKILL_MAX_CHARS, insideRoot, parseSkillMeta, truncateSkill, validSkillName } from '@/lib/skills';
import { listSkills, readSkill } from '@/lib/skills.server';
import { stepSchema } from '@/lib/workbench-engine';

describe('Skill 纯规则', () => {
  it('读 SKILL.md 头部的 name 和 description', () => {
    expect(parseSkillMeta('pdf', '---\nname: PDF 处理\ndescription: "读写 PDF"\n---\n正文')).toEqual({ name: 'pdf', title: 'PDF 处理', description: '读写 PDF' });
  });
  it('没有头部时用文件夹名和第一行', () => {
    expect(parseSkillMeta('notes', '# 写笔记\n内容')).toEqual({ name: 'notes', title: 'notes', description: '写笔记' });
  });
  it('拒绝越界的名字', () => {
    for (const bad of ['..', '.', 'a/b', 'a\\b', '']) expect(validSkillName(bad)).toBe(false);
    expect(validSkillName('pdf')).toBe(true);
  });
  it('路径必须还在根目录里', () => {
    expect(insideRoot('/home/a/skills', '/home/a/skills/pdf')).toBe(true);
    expect(insideRoot('/home/a/skills', '/home/a/skills-evil/pdf')).toBe(false);
    expect(insideRoot('/home/a/skills', '/etc')).toBe(false);
  });
  it('超长说明截断并提示', () => {
    const r = truncateSkill('x'.repeat(SKILL_MAX_CHARS + 10));
    expect(r.truncated).toBe(true);
    expect(r.text).toContain('已截断');
  });
  it('旧版本步骤没有 skill 时按不引用读取', () => {
    expect(stepSchema.parse({ id: 's1', title: 't', detail: '', kind: 'work', requiresConfirmation: false }).skill).toBeUndefined();
  });
});

describe('Skill 读取', () => {
  const root = mkdtempSync(join(tmpdir(), 'skills-'));
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  mkdirSync(join(root, 'pdf'));
  writeFileSync(join(root, 'pdf', 'SKILL.md'), '---\nname: PDF\ndescription: 读写 PDF\n---\n按规范做');
  writeFileSync(join(root, 'pdf', 'extra.md'), '补充说明');
  writeFileSync(join(outside, 'SKILL.md'), '机密');
  symlinkSync(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');

  it('只列出带 SKILL.md 且不跳出根目录的文件夹', async () => {
    expect((await listSkills(root)).map((s) => s.name)).toEqual(['pdf']);
  });
  it('读 SKILL.md 和同级说明', async () => {
    const r = await readSkill({ dir: root, name: 'pdf' }, [root]);
    expect(r.title).toBe('PDF');
    expect(r.text).toContain('按规范做');
    expect(r.text).toContain('补充说明');
  });
  it('拒绝符号链接跳出根目录', async () => {
    await expect(readSkill({ dir: root, name: 'escape' }, [root])).rejects.toThrow('以外');
  });
  it('拒绝没有接入的文件夹', async () => {
    await expect(readSkill({ dir: root, name: 'pdf' }, [])).rejects.toThrow('没有接入');
  });
  it('拒绝 .. 名字', async () => {
    await expect(readSkill({ dir: root, name: '..' }, [root])).rejects.toThrow();
  });
});


describe('账号里保存的 Skill', () => {
  it('步骤可以引用账号里的 Skill 或电脑文件夹里的 Skill，旧的文件夹引用照常读得懂', async () => {
    const { skillRefSchema, skillRefKey, isSavedSkill } = await import('@/lib/skills');
    const saved = skillRefSchema.parse({ id: '11111111-1111-4111-8111-111111111111', name: '口语化写法' });
    const local = skillRefSchema.parse({ dir: '/home/me/skills', name: 'writer' });
    expect(isSavedSkill(saved)).toBe(true);
    expect(isSavedSkill(local)).toBe(false);
    expect(skillRefKey(saved)).toBe('saved::11111111-1111-4111-8111-111111111111');
    expect(skillRefKey(local)).toBe('/home/me/skills::writer');
    expect(skillRefKey(null)).toBe('');
    expect(skillRefSchema.safeParse({ name: '只有名字' }).success).toBe(false);
  });

  it('没填名称时从说明开头取名称和一句话说明；空说明和超长说明不收', async () => {
    const { savedSkillFields, savedSkillInput, SKILL_MAX_CHARS } = await import('@/lib/skills');
    expect(savedSkillFields({ name: '', content: '---\nname: 朋友圈写法\ndescription: 短句口语\n---\n正文' })).toMatchObject({ name: '朋友圈写法', description: '短句口语' });
    expect(savedSkillFields({ name: '我起的名', content: '# 标题\n内容' })).toMatchObject({ name: '我起的名', description: '标题' });
    expect(savedSkillFields({ name: '', content: '# 只有标题' }).name).toBe('未命名 Skill');
    expect(savedSkillInput.safeParse({ name: '', content: '   ' }).success).toBe(false);
    expect(savedSkillInput.safeParse({ name: '', content: 'x'.repeat(SKILL_MAX_CHARS + 1) }).success).toBe(false);
  });
});
