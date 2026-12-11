// 混合召回（BM25 + CJK 2-gram + 文档角色权重 + 温和时效）与 Letta 风格三级上下文预算分配（纯函数，零 I/O）
import { classifyDocRole, type DocRole } from './knowledge-governance';

export const DEFAULT_TOTAL_CHAR_BUDGET = 90_000;
export const DEFAULT_MAX_TOTAL_SKILL_CHARS = 24_000;
export const DEFAULT_MAX_SINGLE_SKILL_CHARS = 8_000;
export const DEFAULT_MAX_SKILLS = 6;
export const DEFAULT_MAX_SINGLE_MATERIAL_CHARS = 10_000;
export const DEFAULT_MAX_SINGLE_PREV_OUTPUT_CHARS = 8_000;
export const DEFAULT_MAX_SINGLE_EDIT_CHARS = 3_000;
export const DEFAULT_MAX_SINGLE_TOOL_BLOCK_CHARS = 6_000;

export interface RankableMaterial {
  id: string;
  kind?: string | null | undefined;
  category?: string | null | undefined;
  title: string;
  content?: string | null | undefined;
  source?: string | null | undefined;
  path?: string | null | undefined;
  updated_at?: string | null | undefined;
  created_at?: string | null | undefined;
  updatedAt?: string | null | undefined;
  createdAt?: string | null | undefined;
}

export interface RankMaterialsOptions {
  /** 机主显式挂载或当前步骤置顶的资料 ID */
  pinnedIds?: ReadonlySet<string> | readonly string[] | undefined;
  /** 返回条数上限，省略时返回全部（按得分降序） */
  limit?: number | undefined;
  /** 当前时间戳（毫秒），便于测试确定性验证时效权重 */
  nowMs?: number | undefined;
  /** 是否剔除未置顶的测试示例文档，默认 false（仅大幅降权） */
  excludeTestSamples?: boolean | undefined;
}

export interface RankedMaterialScore<T extends RankableMaterial = RankableMaterial> {
  material: T;
  score: number;
  role: DocRole;
  lexicalScore: number;
  roleMultiplier: number;
  rolePrior: number;
  recencyBonus: number;
  pinned: boolean;
}

const ASCII_WORD_RE = /[a-z0-9][a-z0-9_-]*/gi;
const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;

function tokenizeForHybrid(raw: string): { tokens: string[]; bigrams: Set<string> } {
  const text = (raw ?? '').toLowerCase();
  const tokens: string[] = [];
  const bigrams = new Set<string>();
  if (!text) return { tokens, bigrams };

  for (const m of text.matchAll(ASCII_WORD_RE)) {
    const word = m[0];
    if (word.length >= 2) tokens.push(word);
  }
  for (const m of text.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      tokens.push(bg);
      bigrams.add(bg);
    }
  }
  return { tokens, bigrams };
}

function countTermFreq(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  return tf;
}

function roleWeightsOf(role: DocRole, kind?: string | null): { multiplier: number; prior: number } {
  switch (role) {
    case 'l0_truth':
      return { multiplier: 2.5, prior: 4.0 };
    case 'historical_minutes':
      return { multiplier: 0.5, prior: 0 };
    case 'daily_draft':
      return { multiplier: 0.45, prior: 0 };
    case 'test_sample':
      return { multiplier: 0.1, prior: -5.0 };
    case 'summary_note':
      return { multiplier: 0.85, prior: 0.15 };
    case 'general':
      return kind === 'business' ? { multiplier: 1.5, prior: 2.0 } : { multiplier: 1.0, prior: 0.4 };
  }
}

function parseDocTimestampMs(doc: RankableMaterial): number {
  const raw = doc.updated_at ?? doc.updatedAt ?? doc.created_at ?? doc.createdAt ?? '';
  if (!raw) return 0;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * 混合相关性排序（返回带分项明细的得分列表）：
 * - BM25F（标题 3.5x、分类 2.0x、正文 1.0x）+ CJK 2-gram 重合率 + 标题短语命中
 * - 结合 classifyDocRole 文档角色权重（L0 官方真源显著加权，历史纪要/日更草稿/测试示例降权）
 * - 温和时效微调（上限 0.6），确保最新日更永远不会把底层 L0 真源挤出召回窗
 */
export function scoreMaterialsForQuery<T extends RankableMaterial>(
  materials: readonly T[],
  query: string,
  opts?: RankMaterialsOptions,
): RankedMaterialScore<T>[] {
  if (!materials.length) return [];

  const pinnedSet: ReadonlySet<string> = opts?.pinnedIds
    ? opts.pinnedIds instanceof Set
      ? opts.pinnedIds
      : new Set(opts.pinnedIds)
    : new Set<string>();
  const nowMs = opts?.nowMs ?? Date.now();
  const excludeTestSamples = opts?.excludeTestSamples === true;

  const qRaw = (query ?? '').trim();
  const qTok = tokenizeForHybrid(qRaw);
  const qtf = new Map<string, number>();
  for (const t of qTok.tokens) {
    qtf.set(t, Math.min(3, (qtf.get(t) ?? 0) + 1));
  }
  const qSegments = qRaw
    .toLowerCase()
    .split(/[\s,，。！？；;、/|()（）【】[\]「」《》:：]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .slice(0, 16);

  const indexed = materials.flatMap((m, idx) => {
    const pinned = pinnedSet.has(m.id);
    const role = classifyDocRole({
      title: m.title,
      category: m.category ?? '',
      source: m.source ?? '',
      path: m.path ?? '',
      content: m.content ?? '',
    });
    if (excludeTestSamples && role === 'test_sample' && !pinned) return [];

    const titleTok = tokenizeForHybrid(m.title ?? '');
    const catTok = tokenizeForHybrid(m.category ?? '');
    const bodyTok = tokenizeForHybrid((m.content ?? '').slice(0, 6000));
    const tfTitle = countTermFreq(titleTok.tokens);
    const tfCat = countTermFreq(catTok.tokens);
    const tfBody = countTermFreq(bodyTok.tokens);

    const uniqueTerms = new Set<string>([...tfTitle.keys(), ...tfCat.keys(), ...tfBody.keys()]);
    const dl = Math.max(1, titleTok.tokens.length + catTok.tokens.length + bodyTok.tokens.length);

    return [
      {
        material: m,
        idx,
        pinned,
        role,
        titleLower: (m.title ?? '').toLowerCase(),
        titleTok,
        catTok,
        bodyTok,
        tfTitle,
        tfCat,
        tfBody,
        uniqueTerms,
        dl,
        tsMs: parseDocTimestampMs(m),
      },
    ];
  });

  const N = indexed.length;
  if (!N) return [];

  const df = new Map<string, number>();
  let totalDl = 0;
  for (const entry of indexed) {
    totalDl += entry.dl;
    for (const term of entry.uniqueTerms) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  const avgdl = Math.max(1, totalDl / N);
  const k1 = 1.5;
  const b = 0.75;

  const scored: RankedMaterialScore<T>[] = indexed.map((entry) => {
    let bm25 = 0;
    const dlNorm = k1 * (1 - b + b * (entry.dl / avgdl));
    for (const [term, qWeight] of qtf) {
      const wtf =
        3.5 * (entry.tfTitle.get(term) ?? 0) +
        2.0 * (entry.tfCat.get(term) ?? 0) +
        1.0 * (entry.tfBody.get(term) ?? 0);
      if (wtf <= 0) continue;
      const termDf = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5));
      bm25 += qWeight * idf * ((wtf * (k1 + 1)) / (wtf + dlNorm));
    }

    let bigramBonus = 0;
    if (qTok.bigrams.size > 0) {
      let titleCatHits = 0;
      let bodyHits = 0;
      for (const bg of qTok.bigrams) {
        if (entry.titleTok.bigrams.has(bg) || entry.catTok.bigrams.has(bg)) titleCatHits += 1;
        if (entry.bodyTok.bigrams.has(bg)) bodyHits += 1;
      }
      bigramBonus = 4.5 * (titleCatHits / qTok.bigrams.size) + 2.0 * (bodyHits / qTok.bigrams.size);
    }

    let phraseBonus = 0;
    if (entry.titleLower && qSegments.length > 0) {
      let segHits = 0;
      for (const seg of qSegments) {
        if (entry.titleLower.includes(seg)) segHits += 1;
      }
      phraseBonus = Math.min(4.5, segHits * 1.5);
    }

    const lexicalScore = bm25 + bigramBonus + phraseBonus;
    const { multiplier: roleMultiplier, prior: rolePrior } = roleWeightsOf(entry.role, entry.material.kind);

    let recencyBonus = 0;
    if (entry.tsMs > 0) {
      const ageDays = Math.max(0, (nowMs - entry.tsMs) / 86_400_000);
      recencyBonus = 0.6 / (1 + ageDays / 30);
    }

    const score = (entry.pinned ? 1000 : 0) + lexicalScore * roleMultiplier + rolePrior + recencyBonus;

    return {
      material: entry.material,
      score,
      role: entry.role,
      lexicalScore,
      roleMultiplier,
      rolePrior,
      recencyBonus,
      pinned: entry.pinned,
    };
  });

  scored.sort((a, bItem) => {
    if (bItem.score !== a.score) return bItem.score - a.score;
    return parseDocTimestampMs(bItem.material) - parseDocTimestampMs(a.material);
  });

  if (opts?.limit !== undefined && opts.limit >= 0) {
    return scored.slice(0, Math.floor(opts.limit));
  }
  return scored;
}

export function rankMaterialsForQuery<T extends RankableMaterial>(
  materials: readonly T[],
  query: string,
  opts?: RankMaterialsOptions,
): T[] {
  return scoreMaterialsForQuery(materials, query, opts).map((x) => x.material);
}

// ── Letta 风格三级上下文预算分配 ──

export interface BudgetSkillInput {
  title: string;
  text: string;
}

export interface BudgetMaterialInput {
  id: string;
  title: string;
  kind: string;
  content: string;
}

export interface BudgetPreviousOutputInput {
  step_id: string;
  title: string;
  content: string;
  edits?: unknown;
}

export interface BudgetHumanEditInput {
  step_id?: string | undefined;
  title: string;
  original: string;
  revised: string;
}

export interface BudgetToolBlockInput {
  title: string;
  content: string;
}

export interface BudgetRulingsInput {
  settled: string[];
  open: string[];
}

export interface ContextBudgetInput<
  TPref = unknown,
  TExemplar = unknown,
  TSkill extends BudgetSkillInput = BudgetSkillInput,
  TMat extends BudgetMaterialInput = BudgetMaterialInput,
  TPrev extends BudgetPreviousOutputInput = BudgetPreviousOutputInput,
  TEdit extends BudgetHumanEditInput = BudgetHumanEditInput,
  TTool extends BudgetToolBlockInput = BudgetToolBlockInput,
> {
  // Tier 1（置顶必守，绝不截断）
  activePrefs?: readonly TPref[] | undefined;
  rulings?: BudgetRulingsInput | undefined;
  exemplars?: readonly TExemplar[] | undefined;
  // Tier 2（有界 Skill 配额）
  skills?: readonly TSkill[] | undefined;
  // Tier 3（按相关性与预算分配）
  materials?: readonly TMat[] | undefined;
  previousOutputs?: readonly TPrev[] | undefined;
  humanEdits?: readonly TEdit[] | undefined;
  toolBlocks?: readonly TTool[] | undefined;
}

export interface ContextBudgetOptions {
  totalCharBudget?: number | undefined;
  maxTotalSkillChars?: number | undefined;
  maxSingleSkillChars?: number | undefined;
  maxSkills?: number | undefined;
  maxSingleMaterialChars?: number | undefined;
  maxSinglePrevOutputChars?: number | undefined;
  maxSingleEditChars?: number | undefined;
  maxSingleToolBlockChars?: number | undefined;
}

export interface ContextBudgetStats {
  totalCharBudget: number;
  tier1Chars: number;
  tier2Chars: number;
  tier3Chars: number;
  totalUsedChars: number;
  skillsChars: number;
  materialsChars: number;
  previousOutputsChars: number;
  humanEditsChars: number;
  toolBlocksChars: number;
  truncatedSkills: number;
  droppedSkills: number;
  truncatedMaterials: number;
  droppedMaterials: number;
  truncatedPreviousOutputs: number;
  droppedPreviousOutputs: number;
  truncatedHumanEdits: number;
  droppedHumanEdits: number;
  truncatedToolBlocks: number;
  droppedToolBlocks: number;
}

export interface ContextBudgetResult<
  TPref = unknown,
  TExemplar = unknown,
  TSkill extends BudgetSkillInput = BudgetSkillInput,
  TMat extends BudgetMaterialInput = BudgetMaterialInput,
  TPrev extends BudgetPreviousOutputInput = BudgetPreviousOutputInput,
  TEdit extends BudgetHumanEditInput = BudgetHumanEditInput,
  TTool extends BudgetToolBlockInput = BudgetToolBlockInput,
> {
  activePrefs: TPref[];
  rulings: BudgetRulingsInput;
  exemplars: TExemplar[];
  skills: TSkill[];
  materials: TMat[];
  previousOutputs: TPrev[];
  humanEdits: TEdit[];
  toolBlocks: TTool[];
  stats: ContextBudgetStats;
}

function truncateTextToBudget(text: string, maxLen: number, suffix: string): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= suffix.length + 4) {
    let end = maxLen;
    if (end > 0) {
      const c = text.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end -= 1;
    }
    return text.slice(0, end);
  }
  let end = maxLen - suffix.length;
  if (end > 0) {
    const c = text.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  }
  return text.slice(0, end) + suffix;
}

function waterFillCaps(lengths: readonly number[], totalBudget: number, perItemMax: number): number[] {
  const k = lengths.length;
  if (!k) return [];
  const budget = Math.max(0, Math.floor(totalBudget));
  const itemMax = Math.max(0, Math.floor(perItemMax));
  const capped = lengths.map((l) => Math.min(Math.max(0, Math.floor(l)), itemMax));
  const sumCapped = capped.reduce((n, v) => n + v, 0);
  if (sumCapped <= budget) return capped;

  const alloc = new Array<number>(k).fill(0);
  let remaining = budget;
  let active = capped.map((_, i) => i).filter((i) => (capped[i] ?? 0) > 0);

  while (active.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / active.length);
    if (share === 0) {
      for (const i of active) {
        if (remaining <= 0) break;
        if ((alloc[i] ?? 0) < (capped[i] ?? 0)) {
          alloc[i] = (alloc[i] ?? 0) + 1;
          remaining -= 1;
        }
      }
      break;
    }
    const satisfied: number[] = [];
    const nextActive: number[] = [];
    for (const i of active) {
      const need = (capped[i] ?? 0) - (alloc[i] ?? 0);
      if (need <= share) satisfied.push(i);
      else nextActive.push(i);
    }
    if (satisfied.length > 0) {
      for (const i of satisfied) {
        const need = (capped[i] ?? 0) - (alloc[i] ?? 0);
        alloc[i] = capped[i] ?? 0;
        remaining -= need;
      }
      active = nextActive;
    } else {
      for (const i of active) {
        alloc[i] = (alloc[i] ?? 0) + share;
        remaining -= share;
      }
      for (const i of active) {
        if (remaining <= 0) break;
        if ((alloc[i] ?? 0) < (capped[i] ?? 0)) {
          alloc[i] = (alloc[i] ?? 0) + 1;
          remaining -= 1;
        }
      }
      break;
    }
  }
  return alloc;
}

function distributeBucketBudgets(
  demands: readonly [number, number, number, number],
  weights: readonly [number, number, number, number],
  totalBudget: number,
): [number, number, number, number] {
  const budget = Math.max(0, Math.floor(totalBudget));
  const alloc: [number, number, number, number] = [0, 0, 0, 0];
  const totalDemand = demands[0] + demands[1] + demands[2] + demands[3];
  if (totalDemand <= budget) {
    return [demands[0], demands[1], demands[2], demands[3]];
  }

  let remaining = budget;
  let active = [0, 1, 2, 3].filter((i) => (demands[i] ?? 0) > 0);
  while (active.length > 0 && remaining > 0) {
    const wSum = active.reduce((s, i) => s + (weights[i] ?? 0), 0);
    if (wSum <= 0) break;
    let settledAny = false;
    const nextActive: number[] = [];
    for (const i of active) {
      const share = Math.floor((remaining * (weights[i] ?? 0)) / wSum);
      const need = (demands[i] ?? 0) - alloc[i]!;
      if (need <= share) {
        alloc[i] = demands[i]!;
        remaining -= need;
        settledAny = true;
      } else {
        nextActive.push(i);
      }
    }
    if (settledAny) {
      active = nextActive;
      continue;
    }
    for (const i of active) {
      const share = Math.floor((remaining * (weights[i] ?? 0)) / wSum);
      const add = Math.min(share, (demands[i] ?? 0) - alloc[i]!);
      alloc[i] = alloc[i]! + add;
      remaining -= add;
    }
    for (const i of active) {
      if (remaining <= 0) break;
      const room = (demands[i] ?? 0) - alloc[i]!;
      if (room > 0) {
        const add = Math.min(room, remaining);
        alloc[i] = alloc[i]! + add;
        remaining -= add;
      }
    }
    break;
  }
  return alloc;
}

function measurePinnedJsonChars(value: unknown, empty: boolean): number {
  if (empty) return 0;
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

export function allocateContextBudget<
  TPref = unknown,
  TExemplar = unknown,
  TSkill extends BudgetSkillInput = BudgetSkillInput,
  TMat extends BudgetMaterialInput = BudgetMaterialInput,
  TPrev extends BudgetPreviousOutputInput = BudgetPreviousOutputInput,
  TEdit extends BudgetHumanEditInput = BudgetHumanEditInput,
  TTool extends BudgetToolBlockInput = BudgetToolBlockInput,
>(
  input: ContextBudgetInput<TPref, TExemplar, TSkill, TMat, TPrev, TEdit, TTool>,
  opts?: ContextBudgetOptions,
): ContextBudgetResult<TPref, TExemplar, TSkill, TMat, TPrev, TEdit, TTool> {
  const totalCharBudget = Math.max(0, Math.floor(opts?.totalCharBudget ?? DEFAULT_TOTAL_CHAR_BUDGET));
  const maxSkills = Math.max(0, Math.floor(opts?.maxSkills ?? DEFAULT_MAX_SKILLS));
  const maxTotalSkillChars = Math.max(0, Math.floor(opts?.maxTotalSkillChars ?? DEFAULT_MAX_TOTAL_SKILL_CHARS));
  const maxSingleMaterialChars = Math.max(
    0,
    Math.floor(opts?.maxSingleMaterialChars ?? DEFAULT_MAX_SINGLE_MATERIAL_CHARS),
  );
  const maxSinglePrevOutputChars = Math.max(
    0,
    Math.floor(opts?.maxSinglePrevOutputChars ?? DEFAULT_MAX_SINGLE_PREV_OUTPUT_CHARS),
  );
  const maxSingleEditChars = Math.max(0, Math.floor(opts?.maxSingleEditChars ?? DEFAULT_MAX_SINGLE_EDIT_CHARS));
  const maxSingleToolBlockChars = Math.max(
    0,
    Math.floor(opts?.maxSingleToolBlockChars ?? DEFAULT_MAX_SINGLE_TOOL_BLOCK_CHARS),
  );

  // ── Tier 1: Pinned (NEVER truncated) ──
  const activePrefs = [...(input.activePrefs ?? [])];
  const rulings: BudgetRulingsInput = {
    settled: [...(input.rulings?.settled ?? [])],
    open: [...(input.rulings?.open ?? [])],
  };
  const exemplars = [...(input.exemplars ?? [])];

  const tier1Chars =
    measurePinnedJsonChars(activePrefs, activePrefs.length === 0) +
    measurePinnedJsonChars(rulings, rulings.settled.length === 0 && rulings.open.length === 0) +
    measurePinnedJsonChars(exemplars, exemplars.length === 0);

  const remainingAfterTier1 = Math.max(0, totalCharBudget - tier1Chars);

  // ── Tier 2: Bounded Skills ──
  const rawSkills = [...(input.skills ?? [])];
  const keptRawSkills = rawSkills.slice(0, maxSkills);
  let droppedSkills = Math.max(0, rawSkills.length - keptRawSkills.length);
  let truncatedSkills = 0;

  const skillBudget = Math.min(maxTotalSkillChars, remainingAfterTier1);
  const perSkillMax =
    opts?.maxSingleSkillChars !== undefined
      ? Math.max(0, Math.floor(opts.maxSingleSkillChars))
      : keptRawSkills.length === 1
        ? Math.min(12_000, skillBudget)
        : DEFAULT_MAX_SINGLE_SKILL_CHARS;

  const skillCaps = waterFillCaps(
    keptRawSkills.map((s) => s.text.length),
    skillBudget,
    perSkillMax,
  );

  const skills: TSkill[] = [];
  let skillsChars = 0;
  for (let i = 0; i < keptRawSkills.length; i += 1) {
    const s = keptRawSkills[i]!;
    const cap = skillCaps[i] ?? 0;
    if (s.text.length > 0 && cap <= 0) {
      droppedSkills += 1;
      continue;
    }
    const text = s.text.length > cap ? truncateTextToBudget(s.text, cap, '\n…（Skill 已按预算截断）') : s.text;
    if (text.length < s.text.length) truncatedSkills += 1;
    skillsChars += text.length;
    skills.push({ ...s, text });
  }
  const tier2Chars = skillsChars;

  // ── Tier 3: Materials, Previous Outputs, Human Edits, Tool Blocks ──
  const tier3Budget = Math.max(0, remainingAfterTier1 - tier2Chars);

  const rawMaterials = [...(input.materials ?? [])];
  const rawPrevOutputs = [...(input.previousOutputs ?? [])];
  const rawHumanEdits = [...(input.humanEdits ?? [])];
  const rawToolBlocks = [...(input.toolBlocks ?? [])];

  const matDemand = rawMaterials.reduce((n, m) => n + Math.min(m.content.length, maxSingleMaterialChars), 0);
  const prevDemand = rawPrevOutputs.reduce((n, p) => n + Math.min(p.content.length, maxSinglePrevOutputChars), 0);
  const editDemand = rawHumanEdits.reduce(
    (n, e) => n + Math.min(e.original.length, maxSingleEditChars) + Math.min(e.revised.length, maxSingleEditChars),
    0,
  );
  const toolDemand = rawToolBlocks.reduce((n, t) => n + Math.min(t.content.length, maxSingleToolBlockChars), 0);

  const [matBudget, prevBudget, editBudget, toolBudget] = distributeBucketBudgets(
    [matDemand, prevDemand, editDemand, toolDemand],
    [0.5, 0.25, 0.12, 0.13],
    tier3Budget,
  );

  // Materials: ranked highest-relevance first -> sequential fill so top docs keep full fidelity
  const materials: TMat[] = [];
  let materialsChars = 0;
  let truncatedMaterials = 0;
  let droppedMaterials = 0;
  let matRem = matBudget;
  for (const m of rawMaterials) {
    if (!m.content) {
      materials.push({ ...m });
      continue;
    }
    if (matRem <= 0) {
      droppedMaterials += 1;
      continue;
    }
    const cap = Math.min(maxSingleMaterialChars, matRem);
    const content =
      m.content.length > cap ? truncateTextToBudget(m.content, cap, '\n…（资料已按预算截断）') : m.content;
    if (!content) {
      droppedMaterials += 1;
      continue;
    }
    if (content.length < m.content.length) truncatedMaterials += 1;
    materialsChars += content.length;
    matRem -= content.length;
    materials.push({ ...m, content });
  }

  // Previous Outputs: water-fill across prior steps so every completed step stays visible
  const prevCaps = waterFillCaps(
    rawPrevOutputs.map((p) => p.content.length),
    prevBudget,
    maxSinglePrevOutputChars,
  );
  const previousOutputs: TPrev[] = [];
  let previousOutputsChars = 0;
  let truncatedPreviousOutputs = 0;
  let droppedPreviousOutputs = 0;
  for (let i = 0; i < rawPrevOutputs.length; i += 1) {
    const p = rawPrevOutputs[i]!;
    const cap = prevCaps[i] ?? 0;
    if (p.content.length > 0 && cap <= 0) {
      droppedPreviousOutputs += 1;
      continue;
    }
    const content =
      p.content.length > cap ? truncateTextToBudget(p.content, cap, '\n…（前序成果已按预算截断）') : p.content;
    if (content.length < p.content.length) truncatedPreviousOutputs += 1;
    previousOutputsChars += content.length;
    previousOutputs.push({ ...p, content });
  }

  // Human Edits: water-fill across edit pairs
  const editCaps = waterFillCaps(
    rawHumanEdits.map(
      (e) => Math.min(e.original.length, maxSingleEditChars) + Math.min(e.revised.length, maxSingleEditChars),
    ),
    editBudget,
    maxSingleEditChars * 2,
  );
  const humanEdits: TEdit[] = [];
  let humanEditsChars = 0;
  let truncatedHumanEdits = 0;
  let droppedHumanEdits = 0;
  for (let i = 0; i < rawHumanEdits.length; i += 1) {
    const e = rawHumanEdits[i]!;
    const pairCap = editCaps[i] ?? 0;
    const rawLen = e.original.length + e.revised.length;
    if (rawLen > 0 && pairCap <= 0) {
      droppedHumanEdits += 1;
      continue;
    }
    const [origCap, revCap] = waterFillCaps([e.original.length, e.revised.length], pairCap, maxSingleEditChars);
    const original =
      e.original.length > (origCap ?? 0)
        ? truncateTextToBudget(e.original, origCap ?? 0, '…')
        : e.original;
    const revised =
      e.revised.length > (revCap ?? 0)
        ? truncateTextToBudget(e.revised, revCap ?? 0, '…')
        : e.revised;
    if (original.length < e.original.length || revised.length < e.revised.length) {
      truncatedHumanEdits += 1;
    }
    humanEditsChars += original.length + revised.length;
    humanEdits.push({ ...e, original, revised });
  }

  // Tool Blocks: sequential fill up to per-block cap
  const toolBlocks: TTool[] = [];
  let toolBlocksChars = 0;
  let truncatedToolBlocks = 0;
  let droppedToolBlocks = 0;
  let toolRem = toolBudget;
  for (const tb of rawToolBlocks) {
    if (!tb.content) {
      toolBlocks.push({ ...tb });
      continue;
    }
    if (toolRem <= 0) {
      droppedToolBlocks += 1;
      continue;
    }
    const cap = Math.min(maxSingleToolBlockChars, toolRem);
    const content =
      tb.content.length > cap ? truncateTextToBudget(tb.content, cap, '\n…（工具结果已按预算截断）') : tb.content;
    if (!content) {
      droppedToolBlocks += 1;
      continue;
    }
    if (content.length < tb.content.length) truncatedToolBlocks += 1;
    toolBlocksChars += content.length;
    toolRem -= content.length;
    toolBlocks.push({ ...tb, content });
  }

  const tier3Chars = materialsChars + previousOutputsChars + humanEditsChars + toolBlocksChars;
  const totalUsedChars = tier1Chars + tier2Chars + tier3Chars;

  return {
    activePrefs,
    rulings,
    exemplars,
    skills,
    materials,
    previousOutputs,
    humanEdits,
    toolBlocks,
    stats: {
      totalCharBudget,
      tier1Chars,
      tier2Chars,
      tier3Chars,
      totalUsedChars,
      skillsChars,
      materialsChars,
      previousOutputsChars,
      humanEditsChars,
      toolBlocksChars,
      truncatedSkills,
      droppedSkills,
      truncatedMaterials,
      droppedMaterials,
      truncatedPreviousOutputs,
      droppedPreviousOutputs,
      truncatedHumanEdits,
      droppedHumanEdits,
      truncatedToolBlocks,
      droppedToolBlocks,
    },
  };
}
