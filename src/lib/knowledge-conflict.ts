// 知识库冲突的纯规则：哪些资料要查、和谁比、AI 找到的冲突算不算数、机主怎么对齐、对齐结果怎么交给后面的写稿。
// AI 只负责指出“这两句话说法不一样”；引的原话必须真的在资料里才算数，以哪份为准只有机主点了才算。
import { z } from 'zod';
import { normalizeText, pairKey } from './knowledge-dedupe';

export const CONFLICT_EXCERPT = 2400; // 每份资料给 AI 看的总长度（短资料全文；长资料 = 开头 + 全文里和对方最相关的几段）
export const EXCERPT_HEAD = 800; export const EXCERPT_WINDOW = 800;
export const SCAN_BATCH = 4; // 一次查几份新资料
export const RELATED = 3; // 每份新资料和几份最相关的旧资料比
export const AUTO_SCAN_LIMIT = 12; // 待查超过这么多份就不自动查，等机主点（避免一次花很多）
export const CONFLICT_LIMIT = 100;

const side = z.object({ id: z.string().max(80), title: z.string().max(200), quote: z.string().max(400) });
export const conflictSchema = z.object({
  id: z.string().max(40), a: side, b: side, topic: z.string().max(80), why: z.string().max(300),
  status: z.enum(['open', 'resolved', 'ignored']).default('open'), keep: z.enum(['a', 'b']).nullable().default(null),
  note: z.string().max(300).default(''), at: z.string().max(40).default(''),
});
export type Conflict = z.infer<typeof conflictSchema>;
export interface ConflictDoc { id: string; title: string; content: string; updatedAt: string; kind: string; source: string }
export interface FoundConflict { a: number; b: number; topic: string; a_quote: string; b_quote: string; why: string }

// 查哪些：知识库文件和“我的业务”。客户资料各说各的、任务成果是稿子，都不拿来比。
export const scannable = (d: ConflictDoc) => (d.kind === 'knowledge' || d.kind === 'business') && !d.source.startsWith('任务成果') && normalizeText(d.content).length >= 40;
// 还没查过，或查过之后又改了的。
export const pendingDocs = (docs: ConflictDoc[], checked: Record<string, string>) => docs.filter((d) => scannable(d) && checked[d.id] !== d.updatedAt);

const grams = (d: ConflictDoc) => { const t = normalizeText(`${d.title}${d.content.slice(0, 1200)}`); const out = new Set<string>(); for (let i = 0; i + 1 < t.length; i += 1) out.add(t.slice(i, i + 2)); return out; };
// 和这份资料讲同一类事的其他资料（按用词重合度），只有讲同一件事才可能冲突；被机主标记「以后别再提醒」的资料对直接跳过。
export function relatedDocs(doc: ConflictDoc, all: ConflictDoc[], k = RELATED, mutedPairs: readonly string[] = []): ConflictDoc[] {
  const mine = grams(doc);
  if (!mine.size) return [];
  const muted = new Set(mutedPairs);
  return all.filter((d) => d.id !== doc.id && scannable(d) && !muted.has(pairKey(doc.id, d.id))).map((d) => { const g = grams(d); let n = 0; for (const x of g) if (mine.has(x)) n += 1; return { d, score: g.size ? n / Math.sqrt(g.size * mine.size) : 0 }; })
    .filter((x) => x.score >= 0.08).sort((x, y) => y.score - x.score || x.d.id.localeCompare(y.d.id)).slice(0, k).map((x) => x.d);
}

// 一份长资料给 AI 看哪些段落：开头一段，加上全文里和“要比的那些资料”用词最重合的两段（不只看开头）。短资料给全文。
export function conflictExcerpt(doc: ConflictDoc, against: ConflictDoc[]): string {
  const text = doc.content;
  if (text.length <= CONFLICT_EXCERPT) return text;
  const want = new Set<string>(); for (const d of against) if (d.id !== doc.id) for (const g of grams(d)) want.add(g);
  const scored: { at: number; score: number }[] = [];
  for (let at = EXCERPT_HEAD; at < text.length; at += EXCERPT_WINDOW / 2) {
    const t = normalizeText(text.slice(at, at + EXCERPT_WINDOW)); let n = 0; const seen = new Set<string>();
    for (let i = 0; i + 1 < t.length; i += 1) { const g = t.slice(i, i + 2); if (!seen.has(g)) { seen.add(g); if (want.has(g)) n += 1; } }
    scored.push({ at, score: n });
  }
  const picked: number[] = [];
  for (const x of scored.sort((a, b) => b.score - a.score || a.at - b.at)) { if (x.score < 3) break; if (picked.some((p) => Math.abs(p - x.at) < EXCERPT_WINDOW)) continue; picked.push(x.at); if (picked.length >= 2) break; }
  return [text.slice(0, EXCERPT_HEAD), ...picked.sort((a, b) => a - b).map((at) => text.slice(at, at + EXCERPT_WINDOW))].join('\n……\n');
}

const hash = (s: string) => { let h = 5381; for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); };
const has = (content: string, quote: string) => { const q = normalizeText(quote); return q.length >= 4 && normalizeText(content).includes(q); };
// 同一对资料、引的是同一句话，就是同一处冲突（不管这次 AI 怎么起名）。
export const sameConflict = (x: Conflict, y: Conflict) => pairKey(x.a.id, x.b.id) === pairKey(y.a.id, y.b.id) && [x.a.quote, x.b.quote].some((q) => [y.a.quote, y.b.quote].some((p) => normalizeText(p) === normalizeText(q)));

// AI 找到的冲突里哪些算数：两份不同的资料、两句原话都真的在各自的资料里、两句不一样、不在「不再提醒」名单里、以前没提过（含机主说过“不算冲突”或已忽略的）。
export function acceptFound(found: FoundConflict[], shown: ConflictDoc[], existing: Conflict[], now: string, mutedPairs: readonly string[] = []): Conflict[] {
  const out: Conflict[] = [];
  const muted = new Set(mutedPairs);
  for (const f of found) {
    const a = shown[f.a - 1]; const b = shown[f.b - 1];
    if (!a || !b || a.id === b.id) continue;
    if (muted.has(pairKey(a.id, b.id))) continue;
    // 给 AI 看的是全文里挑出来的段落，所以原话只要真的在这份资料的全文里就算数。
    if (!has(a.content, f.a_quote) || !has(b.content, f.b_quote)) continue;
    if (normalizeText(f.a_quote) === normalizeText(f.b_quote)) continue;
    const c: Conflict = { id: hash(`${pairKey(a.id, b.id)}|${normalizeText(f.a_quote)}|${normalizeText(f.b_quote)}`), a: { id: a.id, title: a.title.slice(0, 200), quote: f.a_quote.trim().slice(0, 400) }, b: { id: b.id, title: b.title.slice(0, 200), quote: f.b_quote.trim().slice(0, 400) }, topic: f.topic.trim().slice(0, 80) || '说法不一致', why: f.why.trim().slice(0, 300), status: 'open', keep: null, note: '', at: now };
    if ([...existing, ...out].some((x) => sameConflict(x, c))) continue;
    out.push(c);
  }
  return out;
}

// 资料删了的冲突去掉；还没对齐的，只要有一边那句话已经不在资料里了（机主改过了），也去掉。
export function pruneConflicts(existing: Conflict[], docs: ConflictDoc[]): Conflict[] {
  const byId = new Map(docs.map((d) => [d.id, d]));
  return existing.filter((c) => {
    const a = byId.get(c.a.id); const b = byId.get(c.b.id);
    if (!a || !b) return false;
    return c.status !== 'open' || (has(a.content, c.a.quote) && has(b.content, c.b.quote));
  });
}

export const openConflicts = (list: Conflict[]) => list.filter((c) => c.status === 'open');

export type ConflictVerdict = 'a' | 'b' | 'both' | 'ignore' | 'mute_pair' | 'reopen';
export const conflictPairKey = (c: Pick<Conflict, 'a' | 'b'>) => pairKey(c.a.id, c.b.id);

// 机主对齐：以哪份为准（resolved），两句都对 / 忽略 / 这两份以后不再提醒（ignored），或重新打开。
export function settleConflict(list: Conflict[], id: string, verdict: ConflictVerdict, note: string, now: string): Conflict[] {
  const hit = list.find((c) => c.id === id);
  if (!hit) throw new Error('没找到这处冲突，可能资料已经改过了');
  if (verdict === 'mute_pair') {
    const pk = conflictPairKey(hit);
    return list.map((c) => conflictPairKey(c) === pk && c.status === 'open'
      ? { ...c, status: 'ignored' as const, keep: null, note: note.trim().slice(0, 300) || '这两份资料以后不再提醒', at: now }
      : c);
  }
  return list.map((c) => c.id !== id ? c
    : verdict === 'reopen' ? { ...c, status: 'open' as const, keep: null, note: '', at: now }
    : verdict === 'both' ? { ...c, status: 'ignored' as const, keep: null, note: note.trim().slice(0, 300), at: now }
    : verdict === 'ignore' ? { ...c, status: 'ignored' as const, keep: null, note: note.trim().slice(0, 300) || '已忽略', at: now }
    : { ...c, status: 'resolved' as const, keep: verdict, note: note.trim().slice(0, 300), at: now });
}

export function addMutedPair(mutedPairs: readonly string[], c: Pick<Conflict, 'a' | 'b'>): string[] {
  const pk = conflictPairKey(c);
  return mutedPairs.includes(pk) ? [...mutedPairs] : [...mutedPairs, pk].slice(-200);
}

export function removeMutedPair(mutedPairs: readonly string[], pk: string): string[] {
  return mutedPairs.filter((x) => x !== pk);
}

// 写稿时带上：这件事用到的资料里，机主已经对齐的口径，和还没对齐的冲突（没对齐的不许 AI 自己挑一边）。
export function rulingsFor(list: Conflict[], materialIds: string[]): { settled: string[]; open: string[] } {
  const used = new Set(materialIds);
  const mine = list.filter((c) => used.has(c.a.id) || used.has(c.b.id));
  return {
    settled: mine.filter((c) => c.status === 'resolved' && c.keep).map((c) => { const win = c.keep === 'a' ? c.a : c.b; const lose = c.keep === 'a' ? c.b : c.a; return `关于「${c.topic}」：以《${win.title}》的「${win.quote}」为准，《${lose.title}》里的「${lose.quote}」不要用${c.note ? `（老板备注：${c.note}）` : ''}`; }).slice(0, 20),
    open: mine.filter((c) => c.status === 'open').map((c) => `关于「${c.topic}」：《${c.a.title}》写「${c.a.quote}」，《${c.b.title}》写「${c.b.quote}」，老板还没定以哪个为准`).slice(0, 20),
  };
}
