// 调优意见的服务端函数：改去向、把确认过的增量写进知识库或 Skill。写进 SOP 走 adoptMemoryToSop，记成写作偏好走 settleMemory。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireUser } from './require-user';
import { TUNE_TARGETS, appendToSkill, buildNewSkillContent, isNewSkillRef, newSkillNameFromRef } from './tuning';
import { SAVED_SKILL_LIMIT, savedSkillFields } from './skills';

// 改一条意见的去向和文字（还没生效，只是改提议）。
export const retargetTuning = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  id: z.string().uuid(), target: z.enum(TUNE_TARGETS), targetRef: z.string().max(300).default(''),
  rule: z.string().trim().min(2).max(600).optional(), stepId: z.string().max(120).optional(), stepTitle: z.string().max(120).optional(),
  playbookId: z.string().uuid().nullable().optional(), playbookTitle: z.string().max(120).optional(),
}).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_memories').update({
    target: data.target, target_ref: data.targetRef, updated_at: new Date().toISOString(),
    ...(data.rule !== undefined ? { rule: data.rule } : {}),
    ...(data.stepId !== undefined ? { step_id: data.stepId } : {}),
    ...(data.stepTitle !== undefined ? { step_title: data.stepTitle } : {}),
    ...(data.playbookId !== undefined ? { playbook_id: data.playbookId } : {}),
    ...(data.playbookTitle !== undefined ? { playbook_title: data.playbookTitle } : {}),
  }).eq('id', data.id).select('*').single();
  if (r.error) throw new Error('没有改成功，请重试');
  return r.data;
});

// 机主确认后，把这条增量写进知识库（新建一份文件）、追加到存量 Skill，或直接新建为一个增量 Skill。
export const applyTuning = createServerFn({ method: 'POST' }).middleware([requireUser]).inputValidator((d) => z.object({
  id: z.string().uuid(),
  rule: z.string().trim().min(2).max(600).optional(),
  newSkillName: z.string().trim().min(1).max(60).optional(),
}).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const { log } = await import('./log.server');
  const FACTS_TITLE = '业务口径';
  const mem = await db.from('workbench_memories').select('*').eq('id', data.id).single();
  if (mem.error) throw new Error('没找到这条意见');
  const m = mem.data; const rule = (data.rule ?? m.rule).trim(); const now = new Date().toISOString();
  let where = '';
  let nextTargetRef: string | undefined;
  if (m.target === 'knowledge') {
    // 业务事实和口径：都记进同一份《业务口径》，一条一行，方便翻看和改；提问关卡也读这一份。
    if (m.target_ref === FACTS_TITLE) {
      const line = `- ${rule}`;
      const cur = await db.from('workbench_materials').select('id,content').eq('kind', 'knowledge').eq('title', FACTS_TITLE).is('deleted_at' as never, null).limit(1);
      const file = cur.data?.[0];
      if (file) {
        if (!file.content.includes(line)) { const up = await db.from('workbench_materials').update({ content: `${file.content.trimEnd()}\n${line}\n`.slice(0, 200000), updated_at: now }).eq('id', file.id).select('id').single(); if (up.error) throw new Error('没有存进知识库，请重试'); }
      } else {
        const ins = await db.from('workbench_materials').insert({ owner_id: context.userId, kind: 'knowledge', category: FACTS_TITLE, title: FACTS_TITLE, content: `# ${FACTS_TITLE}\n\n你在做事时回答过、并确认要记下来的业务事实和对外口径。AI 提问前会先查这里。\n\n${line}\n`, source: '调优沉淀', path: '', task_id: null }).select('id').single();
        if (ins.error) throw new Error('没有存进知识库，请重试');
      }
      where = `知识库《${FACTS_TITLE}》`;
    } else {
    const { cleanCategory } = await import('./knowledge');
    const category = cleanCategory(m.target_ref || `调优沉淀/${m.playbook_title || '通用'}`);
    const content = [rule, m.said && m.said !== rule ? `当时的原话：${m.said}` : '', m.rationale ? `依据：${m.rationale}` : ''].filter(Boolean).join('\n\n');
    const ins = await db.from('workbench_materials').insert({ owner_id: context.userId, kind: 'knowledge', category, title: rule.slice(0, 40), content, source: '调优沉淀', path: '', task_id: m.task_id }).select('id').single();
    if (ins.error) throw new Error('没有存进知识库，请重试');
    where = `知识库「${category}」`;
    }
  } else if (m.target === 'skill') {
    const createNew = isNewSkillRef(m.target_ref) || Boolean(data.newSkillName?.trim());
    if (createNew) {
      const skillName = (data.newSkillName?.trim() || newSkillNameFromRef(m.target_ref)).slice(0, 60);
      if (!skillName) throw new Error('先填写这个增量 Skill 的名称');
      const have = await db.from('workbench_skills').select('id').limit(SAVED_SKILL_LIMIT);
      if ((have.data ?? []).length >= SAVED_SKILL_LIMIT) throw new Error(`最多保存 ${SAVED_SKILL_LIMIT} 个 Skill，请先删掉不用的`);
      const fields = savedSkillFields({
        name: skillName,
        content: buildNewSkillContent({ name: skillName, rule, said: m.said, rationale: m.rationale }),
      });
      const ins = await db.from('workbench_skills').insert({ owner_id: context.userId, ...fields }).select('id,name').single();
      if (ins.error || !ins.data) throw new Error('没有新建 Skill 成功，请重试');
      nextTargetRef = ins.data.id;
      where = `新 Skill「${ins.data.name}」`;
    } else {
      if (!/^[0-9a-f-]{36}$/i.test(m.target_ref)) throw new Error('还没选要写进哪个 Skill，或切到新建增量 Skill');
      const sk = await db.from('workbench_skills').select('id,name,content').eq('id', m.target_ref).maybeSingle();
      if (!sk.data) throw new Error('这个 Skill 已经不在了，请换一个，或改成新建增量 Skill');
      const next = appendToSkill(sk.data.content, rule);
      if (next.content.length > 262144) throw new Error('这个 Skill 的说明太长了，写不进去，请先精简');
      if (next.changed) {
        const up = await db.from('workbench_skills').update({ content: next.content, updated_at: now }).eq('id', sk.data.id).select('id').single();
        if (up.error) throw new Error('没有写进 Skill，请重试');
      }
      where = `Skill「${sk.data.name}」`;
    }
  } else throw new Error('这条意见的去向不是知识库或 Skill');
  const done = await db.from('workbench_memories').update({
    rule, status: 'adopted', enabled: true, confirmed_at: now, updated_at: now,
    ...(nextTargetRef ? { target_ref: nextTargetRef } : {}),
  }).eq('id', m.id).select('*').single();
  if (done.error) throw new Error('已经写进去了，但状态没有更新，请刷新');
  log('info', 'tune.applied', { target: m.target });
  return { memory: done.data, where };
});

// 一条意见的来龙去脉：它来自哪句原话，那句话前后还说了什么（同一件事同一步里的一条线）。
export const getRemarkThread = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ remarkId: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const db = context.supabase;
  const one = await db.from('workbench_remarks').select('task_id').eq('id', data.remarkId).maybeSingle();
  if (!one.data) return { lines: [] };
  const { threadOf } = await import('./remark-graph');
  const all = await db.from('workbench_remarks').select('id,task_id,step_id,step_title,kind,said,asked,parent_id,status,created_at').eq('task_id', one.data.task_id).order('created_at').limit(300);
  return { lines: threadOf(all.data ?? [], data.remarkId).map((r) => ({ id: r.id, kind: r.kind, stepTitle: r.step_title, asked: r.asked, said: r.said, status: r.status, at: r.created_at })) };
});

// 一件事聊天框里的对话（刷新后还在）。只读这件事自己的，最近 120 句，按时间正序。
export const getTaskChat = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ taskId: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_chat_messages').select('id,role,content,created_at').eq('task_id', data.taskId).order('created_at', { ascending: false }).limit(120);
  return { messages: (r.data ?? []).reverse().map((m) => ({ id: m.id, role: m.role === 'user' ? 'me' as const : 'ai' as const, text: m.content, created_at: m.created_at })) };
});

// 一件事里机主说过的话（回答问题 / 补充 / 重做意见），用于对话栏吸附层里按「意见 → 调优」上下级展示。
export const getTaskRemarks = createServerFn({ method: 'GET' }).middleware([requireUser]).inputValidator((d) => z.object({ taskId: z.string().uuid() }).parse(d)).handler(async ({ data, context }) => {
  const r = await context.supabase.from('workbench_remarks').select('id,step_id,step_title,kind,said,asked,status,created_at').eq('task_id', data.taskId).order('created_at', { ascending: false }).limit(80);
  return { remarks: (r.data ?? []).map((x) => ({ id: x.id, stepId: x.step_id, stepTitle: x.step_title, kind: x.kind, said: x.said, asked: x.asked, status: x.status, at: x.created_at })) };
});
