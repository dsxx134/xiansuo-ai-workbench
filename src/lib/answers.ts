// AI 要问机主的问题：分点列出、逐条可答。这里只管把「答了的几条 + 另外补充的话」合成一段交给引擎的 note，不改引擎。
import type { Settled } from './question-gate';
import type { RemarkInput } from './remark-graph';

// settled：提问关卡给这一组里第几个问题预填的答案（带出处）。stepId：这些问题是哪一步问的。
export interface QuestionGroup { from: string; questions: string[]; settled?: Record<string, Settled> | undefined; stepId?: string | undefined }
export const ATTACHED_ONLY = '见我附上的资料';
export const NOTE_MAX = 2000;
export const answerKey = (group: number, index: number) => `${group}-${index}`;
export const questionCount = (groups: QuestionGroup[]) => groups.reduce((n, g) => n + g.questions.length, 0);

// 只带答了的；没答的不出现（正文里保持【待补充】）。超长时截断，保证能提交。
// attached：哪几条只附了资料或图片没写字，也算答了。
export function composeAnswers(groups: QuestionGroup[], answers: Record<string, string>, extra: string, max = NOTE_MAX, attached: Record<string, boolean> = {}): string {
  const lines = groups.flatMap((g, gi) => g.questions.flatMap((q, qi) => {
    const a = (answers[answerKey(gi, qi)] ?? '').trim() || (attached[answerKey(gi, qi)] ? ATTACHED_ONLY : '');
    return a ? [`${g.from ? `（${g.from}）` : ''}${q.trim()} → ${a}`] : [];
  }));
  const head = lines.length ? `我的回答：\n${lines.map((x, i) => `${i + 1}. ${x}`).join('\n')}` : '';
  return [head, extra.trim()].filter(Boolean).join('\n\n').slice(0, max);
}

// 卡片打开时每个回答框里先放什么：提问关卡有答案或推荐建议的先填上（机主可以改、可以清空），其余留空。
export function prefill(groups: QuestionGroup[]): Record<string, string> {
  const out: Record<string, string> = {};
  groups.forEach((g, gi) => g.questions.forEach((_q, qi) => { const s = g.settled?.[String(qi)]; if (s?.answer) out[answerKey(gi, qi)] = s.answer; }));
  return out;
}

// 卡片打开时每个问题默认预挂的推荐引用资料：优先使用 recommendedMaterialIds，兜底回退到单份 materialId。
export function prefillMaterials(groups: QuestionGroup[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  groups.forEach((g, gi) =>
    g.questions.forEach((_q, qi) => {
      const s = g.settled?.[String(qi)];
      if (!s) return;
      const raw = s.recommendedMaterialIds?.length
        ? s.recommendedMaterialIds
        : s.materialId
          ? [s.materialId]
          : [];
      const unique = [...new Set(raw.filter(Boolean))];
      if (unique.length) out[answerKey(gi, qi)] = unique;
    }),
  );
  return out;
}

// 提交时把答了的每一条记成「回答的是哪个问题」，另外补充的话单独一条；一起交给服务端原样存下。
export function answerRemarks(groups: QuestionGroup[], answers: Record<string, string>, extra: string, opts: { stepId: string; extraKind: 'redo' | 'supplement'; mats?: Record<string, string[]>; imgs?: Record<string, number> }): RemarkInput[] {
  const out: RemarkInput[] = [];
  groups.forEach((g, gi) => g.questions.forEach((q, qi) => {
    const k = answerKey(gi, qi); const mats = opts.mats?.[k] ?? []; const imgs = opts.imgs?.[k] ?? 0;
    const said = (answers[k] ?? '').trim() || (mats.length || imgs ? ATTACHED_ONLY : '');
    if (!said) return;
    const s = g.settled?.[String(qi)];
    const sourceLabel = s
      ? s.from === 'material'
        ? `按资料《${s.title ?? ''}》`
        : s.from === 'suggested'
          ? `按知识库建议《${s.recommendedTitles?.[0] ?? s.title ?? ''}》`
          : '沿用上次的回答'
      : '';
    out.push({ kind: 'answer', said: said.slice(0, 2000), asked: q.trim().slice(0, 600), stepId: g.stepId ?? opts.stepId, about: { ...(mats.length ? { materialIds: mats.slice(0, 20) } : {}), ...(imgs ? { images: imgs } : {}), ...(s && s.answer === said ? { excerpt: `${sourceLabel}：${s.quote}`.slice(0, 400) } : {}) } });
  }));
  if (extra.trim()) out.push({ kind: opts.extraKind, said: extra.trim().slice(0, 2000), asked: '', stepId: opts.stepId, about: {} });
  return out.slice(0, 12);
}
