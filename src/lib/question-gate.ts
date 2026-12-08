// 提问之前先过关：AI 想问机主的问题，先核对资料里是不是已经写明、机主以前是不是答过。纯规则，不调用模型。
// 结论只有三种：按资料已有答案（material）、机主以前答过可沿用（said）、确实要问（不出现在结果里）。
// 答案不会被悄悄用掉：它只是预填在卡片的回答框里，带着出处，机主看一眼、可以改，点了才生效。

export const GATE_WINDOW = 320; // 每段给模型看的原文长度
export const GATE_WINDOWS = 2; // 每个问题每份资料最多几段
export const REUSE_MIN = 0.55; // 和以前问过的问题有多像才算同一个问题

export interface Settled { answer: string; from: 'material' | 'said'; quote: string; materialId?: string | undefined; title?: string | undefined; remarkId?: string | undefined }
export interface GateDoc { id: string; title: string; content: string }
export interface GateFound { q: number; doc: number; quote: string; answer: string }

export const normalize = (s: string) => s.replace(/[\s\u3000]+/g, '').replace(/[，。、；：！？,.;:!?"'“”‘’（）()【】\[\]《》<>*#`\-—_|]/g, '').toLowerCase();
const grams = (s: string) => { const t = normalize(s); const out = new Set<string>(); for (let i = 0; i + 1 < t.length; i += 1) out.add(t.slice(i, i + 2)); return out; };
export function similarity(a: string, b: string): number {
  const x = grams(a); const y = grams(b);
  if (!x.size || !y.size) return 0;
  let n = 0; for (const g of x) if (y.has(g)) n += 1;
  return n / Math.sqrt(x.size * y.size);
}

// 资料自己说了“还没定”的句子不能当答案。
const HEDGE = /(以.{0,12}为准|待定|另行通知|尚未确定|还没定|暂定|待确认)/;
export const isHedge = (quote: string) => HEDGE.test(quote);

// 一份资料全文里和这个问题最相关的几段（按用词重合度），不只看开头。
export function bestWindows(question: string, content: string, size = GATE_WINDOW, count = GATE_WINDOWS): string[] {
  const q = grams(question);
  if (!q.size || !content.trim()) return [];
  const step = Math.max(40, Math.floor(size / 2));
  const scored: { at: number; score: number }[] = [];
  for (let at = 0; at < content.length; at += step) {
    const g = grams(content.slice(at, at + size)); let n = 0; for (const x of g) if (q.has(x)) n += 1;
    if (n >= 3) scored.push({ at, score: n });
  }
  const picked: { at: number; score: number }[] = [];
  for (const s of scored.sort((a, b) => b.score - a.score || a.at - b.at)) {
    if (picked.some((p) => Math.abs(p.at - s.at) < size)) continue;
    picked.push(s); if (picked.length >= count) break;
  }
  return picked.sort((a, b) => a.at - b.at).map((p) => content.slice(p.at, p.at + size));
}

// 模型说“资料里有答案”时哪些算数：指的那份资料存在、引的那句话真的在全文里、那句话不是“以…为准”这类没定的说法、答案不是空的。
export function acceptGate(found: GateFound[], questions: string[], docs: GateDoc[]): Record<number, Settled> {
  const out: Record<number, Settled> = {};
  for (const f of found) {
    const doc = docs[f.doc - 1]; const i = f.q - 1;
    const quote = f.quote.trim(); const answer = f.answer.trim();
    if (!doc || !questions[i] || out[i] || !answer) continue;
    const nq = normalize(quote);
    if (nq.length < 6 || !normalize(doc.content).includes(nq) || isHedge(quote)) continue;
    out[i] = { answer: answer.slice(0, 300), from: 'material', quote: quote.slice(0, 300), materialId: doc.id, title: doc.title.slice(0, 200) };
  }
  return out;
}

// 机主以前答过的同一个问题：不当新问题问，带出上次的回答等他点头。
export function reuseAnswers(questions: string[], past: { id: string; asked: string; said: string }[], taken: Record<number, Settled> = {}): Record<number, Settled> {
  const out: Record<number, Settled> = {};
  questions.forEach((q, i) => {
    if (taken[i]) return;
    let best: { score: number; p: { id: string; asked: string; said: string } } | null = null;
    for (const p of past) { const score = similarity(q, p.asked); if (score >= REUSE_MIN && (!best || score > best.score)) best = { score, p }; }
    if (best && best.p.said.trim()) out[i] = { answer: best.p.said.trim().slice(0, 300), from: 'said', quote: best.p.asked.slice(0, 300), remarkId: best.p.id };
  });
  return out;
}
