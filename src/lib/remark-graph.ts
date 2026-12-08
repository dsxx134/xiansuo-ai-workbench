// 机主在一件事里说的每句话（回答、补充、重做意见…）连同它的来龙去脉：哪一步、针对什么说的、接着哪一句说的、后来整理成了什么。
// 纯规则：服务端在任务动作成功后照这里的规则落库；AI 整理、提问关卡、调优页面都读同一份。
import { z } from 'zod';

export const REMARK_KINDS = ['answer', 'supplement', 'redo', 'input', 'edit', 'chat'] as const;
export type RemarkKind = (typeof REMARK_KINDS)[number];
export const KIND_LABEL: Record<RemarkKind, string> = { answer: '回答问题', supplement: '补充', redo: '重做意见', input: '开始前的说明', edit: '改稿要求', chat: '聊天框' };
export const REMARK_LIMIT = 12; // 一次动作最多带几句

// 浏览器随任务动作一起交上来的一句话。about：针对哪张卡、当时原文的一小段、这句话附了哪些资料。
export const remarkInputSchema = z.object({
  kind: z.enum(REMARK_KINDS),
  said: z.string().trim().min(1).max(2000),
  asked: z.string().trim().max(600).default(''),
  stepId: z.string().max(120).default(''),
  about: z.object({
    itemId: z.string().max(120).optional(),
    excerpt: z.string().max(400).optional(),
    materialIds: z.array(z.string().uuid()).max(20).optional(),
    images: z.number().int().min(0).max(9).optional(),
  }).default({}),
});
export type RemarkInput = z.infer<typeof remarkInputSchema>;

export interface Remark { id: string; task_id: string; step_id: string; step_title: string; kind: string; said: string; asked: string; parent_id: string | null; status: string; created_at: string }

const byTime = (a: Remark, b: Remark) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

// 新说的一句接在谁后面：同一件事同一步里最近的那一句。同一次提交的几句依次相接。
export function chainParent(existing: Pick<Remark, 'id' | 'step_id' | 'created_at'>[], stepId: string): string | null {
  const same = existing.filter((r) => r.step_id === stepId);
  if (!same.length) return null;
  return same.reduce((last, r) => (r.created_at.localeCompare(last.created_at) >= 0 ? r : last)).id;
}

// 一句话所在的整条线：顺着 parent 往上找到头，再把接在后面的都带上，按时间排。
export function threadOf(all: Remark[], id: string): Remark[] {
  const map = new Map(all.map((r) => [r.id, r]));
  let head = map.get(id);
  if (!head) return [];
  const seen = new Set<string>([head.id]);
  while (head.parent_id && map.has(head.parent_id) && !seen.has(head.parent_id)) { head = map.get(head.parent_id)!; seen.add(head.id); }
  const out = new Set<string>([head.id]);
  let grew = true;
  while (grew) { grew = false; for (const r of all) if (r.parent_id && out.has(r.parent_id) && !out.has(r.id)) { out.add(r.id); grew = true; } }
  return all.filter((r) => out.has(r.id)).sort(byTime);
}

// 一件事里所有的话，按「一步一条线」分组，给 AI 整理时看：同一条线上的话要连起来理解，后一句可能只是追问或对前一句的补充。
export function threadsOfTask(all: Remark[]): { stepId: string; stepTitle: string; lines: Remark[] }[] {
  const groups = new Map<string, Remark[]>();
  for (const r of [...all].sort(byTime)) groups.set(r.step_id, [...(groups.get(r.step_id) ?? []), r]);
  return [...groups.entries()].map(([stepId, lines]) => ({ stepId, stepTitle: lines[0]?.step_title ?? '', lines }));
}

// 以前回答过的问题（提问关卡用）：只要带着问题的回答，最新的在前，同一个问题只留最新一次。
export function answeredBefore(all: Remark[], limit = 40): { id: string; asked: string; said: string; taskId: string }[] {
  const seen = new Set<string>(); const out: { id: string; asked: string; said: string; taskId: string }[] = [];
  for (const r of [...all].sort(byTime).reverse()) {
    if (!(r.kind === 'answer' || r.kind === 'input') || !r.asked.trim()) continue;
    const key = r.asked.replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key); out.push({ id: r.id, asked: r.asked, said: r.said, taskId: r.task_id });
    if (out.length >= limit) break;
  }
  return out;
}

// 旧任务的补充回填：这件事在「说过的话」上线前记在任务里的补充，补成一句句原话。
// 只回填原话，不生成任何提议；已经记过的（原话互相包含）不重复补。关于「某一步」开头的归到那一步，其余算整件事的。
const squash = (t: string) => t.replace(/\s+/g, '');
export function backfillRemarks(state: { answer: string | null; supplements: string[]; steps: { id: string; title: string }[] }, existingSaid: string[]): { kind: RemarkKind; said: string; stepId: string }[] {
  const known = existingSaid.map(squash).filter(Boolean);
  const covered = (text: string) => { const k = squash(text); return !k || known.some((e) => e === k || (e.length >= 4 && k.includes(e)) || (k.length >= 4 && e.includes(k))); };
  const out: { kind: RemarkKind; said: string; stepId: string }[] = [];
  const add = (kind: RemarkKind, said: string, stepId: string) => { const text = said.trim().slice(0, 2000); if (covered(text)) return; known.push(squash(text)); out.push({ kind, said: text, stepId }); };
  if (state.answer?.trim()) add('answer', state.answer, '');
  for (const raw of state.supplements) {
    const m = /^关于「([^」]+)」：([\s\S]*)$/.exec(raw.trim());
    const step = m ? state.steps.find((s) => s.title === m[1]) : undefined;
    if (m && step) add('redo', m[2] ?? '', step.id); else add('supplement', raw, '');
  }
  return out.slice(0, 60);
}
