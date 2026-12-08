// 调优的纯规则：一条微调意见该沉淀到哪（写作偏好 / SOP / 知识库 / Skill）、现在走到哪一步、去哪个页面继续调。
// 意见都存在偏好记忆表里：pending = AI 提的或刚记下的，等机主看；confirmed = 机主确认了，写稿时已经会照做；
// adopted = 已经写进去向（SOP 新版、知识库文件、Skill 说明）；dismissed = 不要了。
import { z } from 'zod';

export const TUNE_TARGETS = ['preference', 'sop', 'knowledge', 'skill'] as const;
export type TuneTarget = (typeof TUNE_TARGETS)[number];
export const TARGET_LABEL: Record<TuneTarget, string> = { preference: '写作偏好', sop: 'SOP', knowledge: '知识库', skill: 'Skill' };
export const TARGET_PAGE: Record<TuneTarget, '/playbooks' | '/materials' | '/skills'> = { preference: '/playbooks', sop: '/playbooks', knowledge: '/materials', skill: '/skills' };
export const TUNE_SOURCES = ['task_tune', 'chat'] as const;
export const TUNE_ITEM_LIMIT = 5;

export const tuneTarget = (v: unknown): TuneTarget => ((TUNE_TARGETS as readonly unknown[]).includes(v) ? (v as TuneTarget) : 'preference');

// 模型给的一条提议。target 写不对就当写作偏好，不让一条意见因为格式丢掉。
export const tuneItemSchema = z.object({
  said: z.string().max(2000).default(''),
  rule: z.string().min(1).max(600),
  target: z.preprocess(tuneTarget, z.enum(TUNE_TARGETS)),
  step_title: z.string().max(120).default(''),
  ref_name: z.string().max(200).default(''),
  category: z.string().max(20).default('其他'),
  rationale: z.string().max(600).default(''),
});
export type TuneItem = z.infer<typeof tuneItemSchema>;
export const tuneOutputSchema = z.object({
  kind: z.preprocess((v) => (v === 'question' ? 'question' : 'opinion'), z.enum(['opinion', 'question'])),
  reply: z.string().max(600).default(''),
  items: z.array(tuneItemSchema).max(8).default([]),
});

export interface TuneRow { id: string; status: string; target: string; task_id: string | null; playbook_id: string | null; updated_at: string }

// 去向落不了地就退回写作偏好：没有对应的 SOP 不能写进 SOP，没有对应的 Skill 不能写进 Skill。
export function settleTarget(item: Pick<TuneItem, 'target' | 'ref_name'>, has: { playbook: boolean; skills: { id: string; name: string }[] }): { target: TuneTarget; ref: string } {
  if (item.target === 'sop') return has.playbook ? { target: 'sop', ref: '' } : { target: 'preference', ref: '' };
  if (item.target === 'skill') {
    const name = item.ref_name.trim();
    const hit = has.skills.find((s) => s.name === name) ?? (name ? has.skills.find((s) => s.name.includes(name) || name.includes(s.name)) : undefined) ?? (has.skills.length === 1 ? has.skills[0] : undefined);
    return hit ? { target: 'skill', ref: hit.id } : { target: 'preference', ref: '' };
  }
  if (item.target === 'knowledge') return { target: 'knowledge', ref: item.ref_name.trim().replace(/^\/+|\/+$/g, '').slice(0, 120) };
  return { target: 'preference', ref: '' };
}

// 一句意见模型没给出提议时，也原样记下来等机主处理：意见不能丢。
export function fallbackItem(message: string): TuneItem {
  const text = message.trim().slice(0, 600);
  return { said: text, rule: text, target: 'preference', step_title: '', ref_name: '', category: '其他', rationale: '你在任务里说的原话，还没有整理' };
}

// 这件事名下的调优：不要了的不显示。
export const tuningOfTask = <T extends TuneRow>(rows: T[], taskId: string): T[] => rows.filter((r) => r.task_id === taskId && r.status !== 'dismissed');
// 某个板块里等着处理的调优：AI 提的（pending）和机主确认过但还没写进去的（confirmed）。
export const tuningInbox = <T extends TuneRow>(rows: T[], target: TuneTarget): T[] => rows.filter((r) => r.target === target && r.task_id !== null && (r.status === 'pending' || r.status === 'confirmed'));
export const tuneStage = (status: string): '等你看' | '已确认，写稿时会照做' | '已写进去' | '不要了' =>
  status === 'adopted' ? '已写进去' : status === 'confirmed' ? '已确认，写稿时会照做' : status === 'dismissed' ? '不要了' : '等你看';

// 把一条规则追加到 Skill 说明末尾的「调优补充」里；已经有同样的话就不重复加。
export function appendToSkill(content: string, rule: string): { content: string; changed: boolean } {
  const line = `- ${rule.trim()}`;
  if (!rule.trim() || content.includes(line)) return { content, changed: false };
  const next = content.includes('## 调优补充') ? `${content.trimEnd()}\n${line}\n` : `${content.trimEnd()}\n\n## 调优补充\n${line}\n`;
  return { content: next, changed: true };
}

// 一条已生效的意见之后在哪些事的哪一步被带给了 AI。同一件事同一步只记一次（更新时间），最多留最近 20 处。
export const USED_IN_LIMIT = 20;
export const usedInSchema = z.array(z.object({ taskId: z.string(), taskTitle: z.string().default(''), stepId: z.string().default(''), stepTitle: z.string().default(''), at: z.string().default('') })).catch([]);
export type UsedIn = z.infer<typeof usedInSchema>[number];
export function recordUse(raw: unknown, use: UsedIn): UsedIn[] {
  const rest = usedInSchema.parse(raw ?? []).filter((u) => !(u.taskId === use.taskId && u.stepId === use.stepId));
  return [...rest, { ...use, taskTitle: use.taskTitle.slice(0, 120), stepTitle: use.stepTitle.slice(0, 120) }].slice(-USED_IN_LIMIT);
}
// 展示用：同一件事并成一行，最近用上的在前。
export function usesByTask(raw: unknown): { taskId: string; taskTitle: string; steps: string[]; at: string }[] {
  const out = new Map<string, { taskId: string; taskTitle: string; steps: string[]; at: string }>();
  for (const u of usedInSchema.parse(raw ?? [])) {
    const cur = out.get(u.taskId) ?? { taskId: u.taskId, taskTitle: u.taskTitle, steps: [], at: '' };
    if (u.stepTitle && !cur.steps.includes(u.stepTitle)) cur.steps.push(u.stepTitle);
    if (u.at > cur.at) cur.at = u.at;
    out.set(u.taskId, cur);
  }
  return [...out.values()].sort((a, b) => b.at.localeCompare(a.at));
}
// 可以清理的提示：已经生效、但过了 30 天一次都没用上的。只提示，删不删由机主定。
export const STALE_DAYS = 30;
export function isStale(m: { status: string; enabled?: boolean; used_in?: unknown; confirmed_at?: string | null; updated_at: string }, now: number): boolean {
  if (!(m.status === 'confirmed' || m.status === 'adopted') || m.enabled === false) return false;
  if (usedInSchema.parse(m.used_in ?? []).length) return false;
  const since = Date.parse(m.confirmed_at ?? m.updated_at);
  return Number.isFinite(since) && now - since > STALE_DAYS * 86400000;
}
