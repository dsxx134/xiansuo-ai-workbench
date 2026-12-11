// 提问之前先过关：AI 想问机主的问题，先核对资料里是不是已经写明、机主以前是不是答过，或基于全库检索给出推荐口径与引用文档。纯规则，不调用模型。
// 结论只有四种：按资料已有答案（material）、机主以前答过可沿用（said）、全库命中推荐建议（suggested）、确实要问（不出现在结果里）。
// 答案不会被悄悄用掉：它只是预填在卡片的回答框与引用芯片里，带着出处，机主看一眼、可以改或移掉引用，点了才生效。

export const GATE_WINDOW = 320; // 每段给模型看的原文长度
export const GATE_WINDOWS = 2; // 每个问题每份资料最多几段
export const REUSE_MIN = 0.55; // 和以前问过的问题有多像才算同一个问题
export const SUGGEST_MIN_SCORE = 3; // 全库检索推荐最低命中分

export interface Settled {
  answer: string;
  from: 'material' | 'said' | 'suggested';
  quote: string;
  materialId?: string | undefined;
  title?: string | undefined;
  remarkId?: string | undefined;
  recommendedMaterialIds?: string[] | undefined;
  recommendedTitles?: string[] | undefined;
}
export interface GateDoc { id: string; title: string; content: string }
export interface RankedGateDoc extends GateDoc { score: number; snippet: string }
export interface GateFound { q: number; doc: number; quote: string; answer: string }

const STOP_BIGRAMS = new Set([
  '是不', '不是', '有没', '没有', '要不', '不要', '能不', '不能',
  '什么', '怎么', '如何', '是否', '可以', '应该', '需要', '这个',
  '这次', '一下', '还是', '或者', '以及', '关于', '我们', '你们',
  '他们', '这里', '那里', '一个', '一些', '哪些', '哪个', '的话',
  '请问', '多少', '哪张', '哪里', '怎样', '如何',
]);

export const normalize = (s: string) => s.replace(/[\s\u3000]+/g, '').replace(/[，。、；：！？,.;:!?"'“”‘’（）()【】\[\]《》<>*#`\-—_|]/g, '').toLowerCase();
const grams = (s: string) => { const t = normalize(s); const out = new Set<string>(); for (let i = 0; i + 1 < t.length; i += 1) out.add(t.slice(i, i + 2)); return out; };
const meaningfulGrams = (s: string) => {
  const all = grams(s);
  const filtered = new Set<string>();
  for (const g of all) if (!STOP_BIGRAMS.has(g)) filtered.add(g);
  return filtered.size ? filtered : all;
};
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

// 扫描机主全库知识文档，按标题重合 + 正文滑窗重合排序返回最相关的候选文档（即使任务尚未手动挂载）。
export function rankCandidateDocsForQuestion(
  question: string,
  allDocs: GateDoc[],
  maxDocs = 4,
): RankedGateDoc[] {
  const q = meaningfulGrams(question);
  if (!q.size || !allDocs.length || maxDocs <= 0) return [];
  const step = Math.max(40, Math.floor(GATE_WINDOW / 2));
  const ranked: (RankedGateDoc & { _titleHits: number })[] = [];

  for (const doc of allDocs) {
    const content = doc.content.trim();
    if (!content) continue;
    const titleGrams = grams(doc.title);
    let titleHits = 0;
    for (const g of q) if (titleGrams.has(g)) titleHits += 1;

    let bestWinScore = 0;
    let bestWinText = '';
    for (let at = 0; at < content.length; at += step) {
      const slice = content.slice(at, at + GATE_WINDOW);
      const wg = grams(slice);
      let n = 0;
      for (const g of q) if (wg.has(g)) n += 1;
      if (n > bestWinScore) {
        bestWinScore = n;
        bestWinText = slice;
      }
    }
    const windows = bestWindows(question, content, GATE_WINDOW, 1);
    const snippet = (bestWinText || windows[0] || content.slice(0, GATE_WINDOW)).trim();
    const matched = titleHits >= 2 || bestWinScore >= SUGGEST_MIN_SCORE || (titleHits >= 1 && bestWinScore >= 1);
    const titleCoverageBonus = titleHits > 0 && titleGrams.size > 0 ? Math.round((titleHits / titleGrams.size) * 3) : 0;
    const score = titleHits * 3 + titleCoverageBonus + bestWinScore;
    if (matched && score >= SUGGEST_MIN_SCORE) {
      ranked.push({ ...doc, score, snippet, _titleHits: titleHits });
    }
  }

  return ranked
    .sort((a, b) => b.score - a.score || b._titleHits - a._titleHits || a.id.localeCompare(b.id))
    .slice(0, maxDocs)
    .map(({ _titleHits: _drop, ...doc }) => doc);
}

function extractCrispSentence(question: string, snippet: string): string {
  const q = meaningfulGrams(question);
  const parts = snippet
    .split(/[。！？!\n；;]+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 4);
  if (!parts.length) return snippet.replace(/\s+/g, ' ').trim().slice(0, 140);

  let best = '';
  let bestScore = -Infinity;
  for (const part of parts) {
    const pg = grams(part);
    let overlap = 0;
    for (const g of q) if (pg.has(g)) overlap += 1;
    const hedgePenalty = isHedge(part) ? -5 : 0;
    const lengthBonus = part.length <= 120 ? 0.5 : 0;
    const score = overlap + hedgePenalty + lengthBonus;
    if (score > bestScore) {
      bestScore = score;
      best = part;
    }
  }
  return (best || parts[0]!).slice(0, 220);
}

// 对模型未逐字核定且历史上未答过的问题，基于全库检索结果生成预填建议与推荐引用文档（from='suggested'）。
export function suggestFromKnowledgeDocs(
  questions: string[],
  allDocs: GateDoc[],
  taken: Record<number, Settled> = {},
): Record<number, Settled> {
  const out: Record<number, Settled> = {};
  questions.forEach((q, i) => {
    if (taken[i]) return;
    const ranked = rankCandidateDocsForQuestion(q, allDocs, 3);
    if (!ranked.length) return;
    const primary = ranked[0]!;
    const excerpt = extractCrispSentence(q, primary.snippet);
    const quote = (excerpt || primary.snippet).trim().slice(0, 300);
    const answer = (
      excerpt && !isHedge(excerpt)
        ? `建议参考《${primary.title}》中的对应口径，如：${excerpt}`
        : `建议参考《${primary.title}》中的对应口径`
    ).slice(0, 300);
    out[i] = {
      answer,
      from: 'suggested',
      quote,
      materialId: primary.id,
      title: primary.title.slice(0, 200),
      recommendedMaterialIds: ranked.slice(0, 3).map((d) => d.id.slice(0, 80)),
      recommendedTitles: ranked.slice(0, 3).map((d) => d.title.slice(0, 200)),
    };
  });
  return out;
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
    out[i] = {
      answer: answer.slice(0, 300),
      from: 'material',
      quote: quote.slice(0, 300),
      materialId: doc.id,
      title: doc.title.slice(0, 200),
      recommendedMaterialIds: [doc.id.slice(0, 80)],
      recommendedTitles: [doc.title.slice(0, 200)],
    };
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
