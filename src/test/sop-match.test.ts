import { describe, expect, it } from 'vitest';
import { checkPick, claimsChange, diffSteps, settleSop, type DraftStep, type SopCandidate } from '@/lib/sop-match';
import { validated, FormatError } from '@/lib/model-harness';

const step = (title: string, detail = `${title}的说明`, o: Partial<DraftStep> = {}): DraftStep => ({ title, detail, kind: 'work', requiresConfirmation: false, pauseOnQuestion: false, needs: [], output: '文档', ask: '', outputName: '', outputPath: '', ...o });
const withId = (s: DraftStep, i: number) => ({ ...s, id: `s${i + 1}` });
const long = '写清楚这一步。'.repeat(120);
const base = [step('对齐今天的素材'), step('写朋友圈初稿', long), step('发布前自查')];
const own: SopCandidate = { id: 'own-1', uuid: 'own-1', title: '朋友圈日更', version: 2, steps: base.map(withId), basis: '用你的 SOP' };
const ref: SopCandidate = { id: 'builtin:moments', uuid: null, title: '朋友圈日更', version: 1, steps: base.map(withId), basis: '参考草稿' };
const all = [own, ref];
const shown = base.map((s) => ({ ...s, detail: s.detail.slice(0, 400) })); // 模型看到并原样交回的样子

describe('AI 说要增改步骤，就必须真的写进步骤', () => {
  it('说“在最前面补一步梳理卖点”但没改步骤：先要求它改', () => {
    const pick = { playbook: ref.id, adapt: false, sop_why: '大体贴合，但要在最前面补一步梳理卖点', steps: [] };
    expect(checkPick(pick, all).soft).toContain('steps 里没有体现');
  });
  it('声称改了（adapt）却交回一模一样的步骤，或干脆不给步骤：不合格', () => {
    expect(checkPick({ playbook: own.id, adapt: true, sop_why: '补一步', steps: shown }, all).hard).toBeTruthy();
    expect(checkPick({ playbook: own.id, adapt: true, sop_why: '补一步', steps: [] }, all).hard).toBeTruthy();
  });
  it('选了不存在的做法，或说没有贴合的却不拟步骤：不合格', () => {
    expect(checkPick({ playbook: 'nope', adapt: false, sop_why: '', steps: [] }, all).hard).toBeTruthy();
    expect(checkPick({ playbook: null, adapt: false, sop_why: '都不适用', steps: [] }, all).hard).toBeTruthy();
  });
  it('只修改某一步的 pauseOnQuestion 也算步骤改动', () => {
    const toggled = shown.map((x, i) => (i === 0 ? { ...x, pauseOnQuestion: true } : x));
    expect(diffSteps(base, toggled).changed).toEqual(['对齐今天的素材']);
    expect(checkPick({ playbook: own.id, adapt: true, sop_why: '把第一步改成有疑问必须当场停', steps: toggled }, all)).toEqual({});
  });

  it('说法和步骤一致时放行', () => {
    expect(checkPick({ playbook: own.id, adapt: false, sop_why: '完全贴合每天写朋友圈这件事', steps: [] }, all)).toEqual({});
    expect(checkPick({ playbook: ref.id, adapt: true, sop_why: '要在最前面补一步梳理卖点', steps: [step('梳理卖点'), ...shown] }, all)).toEqual({});
  });

  it('补的那一步真的进了步骤，并写明实际改动；没动的步骤保留完整原文', () => {
    const r = settleSop({ playbook: own.id, adapt: true, sop_why: '要在最前面补一步梳理卖点', steps: [step('梳理卖点'), ...shown] }, all);
    expect(r.adapted).toBe(true);
    expect(r.steps.map((s) => s.title)).toEqual(['梳理卖点', '对齐今天的素材', '写朋友圈初稿', '发布前自查']);
    expect(r.steps[2]?.detail).toBe(long);
    expect(r.why).toContain('实际改动：新加「梳理卖点」');
    expect(r.why).not.toContain('改了');
  });
  it('能匹配机主自己的 SOP 就原样用：这一步不改出新版，也不展示提增改的说法', () => {
    const pick = { playbook: own.id, adapt: true, sop_why: '要在最前面补一步梳理卖点', steps: [step('梳理卖点'), ...shown] };
    expect(checkPick(pick, all, { keepOwn: true })).toEqual({});
    expect(checkPick({ ...pick, steps: [] }, all, { keepOwn: true })).toEqual({});
    expect(settleSop(pick, all, { keepOwn: true })).toMatchObject({ adapted: false, steps: [], why: '', mismatch: false });
    expect(settleSop({ playbook: own.id, adapt: false, sop_why: '完全贴合每天写朋友圈这件事', steps: [] }, all, { keepOwn: true }).why).toBe('完全贴合每天写朋友圈这件事');
    // 参考草稿不是机主自己的，仍然可以在上面增改
    expect(settleSop({ ...pick, playbook: ref.id }, all, { keepOwn: true }).adapted).toBe(true);
  });
  it('参考草稿上的增改同样生效', () => {
    const r = settleSop({ playbook: ref.id, adapt: true, sop_why: '补一步梳理卖点', steps: [step('梳理卖点'), ...shown] }, all);
    expect(r.adapted).toBe(true); expect(r.chosen?.uuid).toBeNull(); expect(r.steps).toHaveLength(4);
  });
  it('忘了标 adapt 但步骤确实变了：以步骤为准，算改动', () => {
    const r = settleSop({ playbook: own.id, adapt: false, sop_why: '贴合', steps: [...shown, step('记录改稿差异')] }, all);
    expect(r.adapted).toBe(true); expect(r.why).toContain('新加「记录改稿差异」');
  });
  it('改一次后仍然只说不做：按原步骤走，不展示那句对不上的说法', () => {
    const r = settleSop({ playbook: ref.id, adapt: false, sop_why: '要在最前面补一步梳理卖点', steps: [] }, all);
    expect(r).toMatchObject({ adapted: false, why: '', mismatch: true, steps: [] });
  });
  it('没有贴合的做法时用新拟的步骤', () => {
    const r = settleSop({ playbook: null, adapt: false, sop_why: '都不适用', steps: [step('甲'), step('乙')] }, all);
    expect(r.chosen).toBeNull(); expect(r.steps).toHaveLength(2); expect(r.why).toBe('都不适用');
  });

  it('改动明细：新加、改了、去掉、只换顺序', () => {
    expect(diffSteps(base, shown)).toEqual({ added: [], changed: [], removed: [] });
    expect(diffSteps(base, [shown[0]!, { ...shown[1]!, ask: '今天的素材' }])).toEqual({ added: [], changed: ['写朋友圈初稿'], removed: ['发布前自查'] });
    expect(diffSteps(base, [shown[1]!, shown[0]!, shown[2]!]).changed).toEqual(['步骤顺序']);
  });
  it('只把真正声称增改的说法当作声称', () => {
    for (const s of ['要在最前面补一步梳理卖点', '需要增加一个预审环节', '第二步要调整', '把发布这一步去掉']) expect(claimsChange(s)).toBe(true);
    for (const s of ['完全贴合每天写朋友圈这件事', '这套做法从素材到发布的步骤都对得上', '']) expect(claimsChange(s)).toBe(false);
  });

  // 和服务端同一套接法：第一次对不上就带着原因重问一次；第二次只拦结构性矛盾。
  const ask = (answers: unknown[]) => {
    let n = 0; const reasons: (string | null)[] = [];
    const out = validated(async (repair) => { reasons.push(repair?.reason ?? null); return JSON.stringify(answers[n++]); }, (v) => {
      const o = v as Parameters<typeof checkPick>[0]; const p = checkPick(o, all); const reason = p.hard ?? (n === 1 ? p.soft : undefined);
      if (reason) throw new Error(reason); return o;
    });
    return { out, reasons };
  };
  it('只说不做 → 重问一次 → 第二次把步骤补上', async () => {
    const said = { playbook: ref.id, adapt: false, sop_why: '要在最前面补一步梳理卖点', steps: [] };
    const fixed = { ...said, adapt: true, steps: [step('梳理卖点'), ...shown] };
    const { out, reasons } = ask([said, fixed]);
    expect(settleSop(await out, all).steps[0]?.title).toBe('梳理卖点');
    expect(reasons).toHaveLength(2); expect(reasons[1]).toContain('steps 里没有体现');
  });
  it('第二次仍声称改了却没改：停下，不带着矛盾往下走', async () => {
    const bad = { playbook: own.id, adapt: true, sop_why: '补一步', steps: shown };
    await expect(ask([bad, bad]).out).rejects.toBeInstanceOf(FormatError);
  });
});
