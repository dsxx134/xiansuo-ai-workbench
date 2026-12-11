// 内部 AI 与外部 Agent 共用的步骤产出校验器：纯函数，不碰网络与数据库。
// 引擎是唯一的裁判：不合规的产出在这里统一拦截并给出具体原因。
import { auditAcceptanceRubric, detectFalseBlockerQuestions } from './goal-loop-contract';
import type { ExternalCall } from './skills';
import {
  ITEM_IMAGE_LIMIT,
  ITEM_IMAGE_MAX_URL,
  itemImageSchema,
  placeholders,
  trimStepQuestions,
  type ImageRef,
  type Settled,
  type SourceRef,
} from './workbench-engine';

export const DEFAULT_MAX_PLACEHOLDERS_PER_CARD = 3;

const RAW_MARKDOWN_HEADER_RE = /^#{1,6}\s/m;
const RAW_MARKDOWN_FENCE_RE = /```/;

export interface AuditableOutputItem {
  title?: string | undefined;
  body: string;
}

export interface AuditStepOutputOptions {
  /** 单张卡片允许的最大【待补充】数量，默认 3（对应五不问红线 d） */
  maxPlaceholdersPerCardLimit?: number | undefined;
  /** 成果类型（如 '内容' | '文档' | '表格' | '客户资料'） */
  outputKind?: string | undefined;
  /** 是否允许 Markdown 标题/代码块围栏，默认 false */
  allowMarkdown?: boolean | undefined;
  /** 本步骤之前已问过或已挂起待问的问题条数；大于 0 时保留旧占位不触发「有占位无问题」告警 */
  previouslyAskedCount?: number | undefined;
  /** 本步骤显式验收标准清单（step.acceptance），用于轻量软覆盖度自检 */
  acceptanceRubric?: readonly string[] | undefined;
}

export interface ExcessivePlaceholderCard {
  index: number;
  title: string;
  count: number;
}

export interface BannedMarkdownCard {
  index: number;
  title: string;
  matches: ('heading' | 'code_fence')[];
}

export interface UnmatchedPlaceholdersAudit {
  placeholdersWithoutQuestions: boolean;
  questionsWithoutPlaceholders: boolean;
  mismatch: boolean;
}

export interface StepOutputQualityAudit {
  placeholderCount: number;
  maxPlaceholdersPerCard: number;
  excessivePlaceholders: ExcessivePlaceholderCard[];
  bannedMarkdownCards: BannedMarkdownCard[];
  unmatchedPlaceholders: UnmatchedPlaceholdersAudit;
  falseBlockerQuestions: string[];
  rubricUncovered: string[];
  warnings: string[];
}

export function auditStepOutputQuality(
  items: readonly AuditableOutputItem[],
  questions: readonly string[],
  opts?: AuditStepOutputOptions,
): StepOutputQualityAudit {
  const limit =
    typeof opts?.maxPlaceholdersPerCardLimit === 'number' && Number.isFinite(opts.maxPlaceholdersPerCardLimit)
      ? Math.max(0, Math.floor(opts.maxPlaceholdersPerCardLimit))
      : DEFAULT_MAX_PLACEHOLDERS_PER_CARD;
  const allowMarkdown = opts?.allowMarkdown === true;

  let placeholderCount = 0;
  let maxPlaceholdersPerCard = 0;
  const excessivePlaceholders: ExcessivePlaceholderCard[] = [];
  const bannedMarkdownCards: BannedMarkdownCard[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i]!;
    const body = typeof it.body === 'string' ? it.body : '';
    const cardTitle = (it.title ?? '').trim() || `第 ${i + 1} 张卡片`;

    const count = placeholders(body);
    placeholderCount += count;
    if (count > maxPlaceholdersPerCard) maxPlaceholdersPerCard = count;
    if (count > limit) {
      excessivePlaceholders.push({ index: i, title: cardTitle, count });
      warnings.push(`卡片「${cardTitle}」包含 ${count} 处【待补充】（超过单卡最多 ${limit} 处上限）`);
    }

    if (!allowMarkdown) {
      const matches: ('heading' | 'code_fence')[] = [];
      if (RAW_MARKDOWN_HEADER_RE.test(body)) matches.push('heading');
      if (RAW_MARKDOWN_FENCE_RE.test(body)) matches.push('code_fence');
      if (matches.length > 0) {
        bannedMarkdownCards.push({ index: i, title: cardTitle, matches });
        warnings.push(`卡片「${cardTitle}」包含原始 Markdown 符号（${matches.join('、')}），纯文本成果应去除 # 标题与代码块围栏`);
      }
    }
  }

  const cleanQuestions = (questions ?? []).map((q) => String(q ?? '').trim()).filter(Boolean);
  const hasPrevAsked = typeof opts?.previouslyAskedCount === 'number' && opts.previouslyAskedCount > 0;
  const placeholdersWithoutQuestions = placeholderCount > 0 && cleanQuestions.length === 0 && !hasPrevAsked;
  const questionsWithoutPlaceholders = cleanQuestions.length > 0 && placeholderCount === 0;
  const mismatch = placeholdersWithoutQuestions || questionsWithoutPlaceholders;

  if (placeholdersWithoutQuestions) {
    warnings.push(`正文包含 ${placeholderCount} 处【待补充】，但未在 questions 中给出对应待确认问题`);
  }
  if (questionsWithoutPlaceholders) {
    warnings.push(`提出了 ${cleanQuestions.length} 条待确认问题，但各卡片正文中未标出【待补充】位置`);
  }

  const falseBlockerQuestions = detectFalseBlockerQuestions(cleanQuestions);
  if (falseBlockerQuestions.length > 0) {
    warnings.push(
      `发现 ${falseBlockerQuestions.length} 条疑似向机主索要可自查资料/数据的假阻塞提问，建议先自查知识库或只读原子能力`,
    );
  }

  const rubricAudit = auditAcceptanceRubric(items, opts?.acceptanceRubric);
  const rubricUncovered = rubricAudit.uncoveredCriteria;
  if (rubricUncovered.length > 0) {
    warnings.push(
      `有 ${rubricUncovered.length} 条步骤验收标准尚未在产文中明显呼应：${rubricUncovered.slice(0, 3).join('；')}`,
    );
  }

  return {
    placeholderCount,
    maxPlaceholdersPerCard,
    excessivePlaceholders,
    bannedMarkdownCards,
    unmatchedPlaceholders: {
      placeholdersWithoutQuestions,
      questionsWithoutPlaceholders,
      mismatch,
    },
    falseBlockerQuestions,
    rubricUncovered,
    warnings,
  };
}

export class StepOutputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepOutputValidationError';
  }
}

export interface StepOutputCandidateItem {
  title: string;
  body: string;
  materialIds?: string[] | undefined;
  sourceIndexes?: number[] | undefined;
  images?: { name: string; dataUrl: string }[] | undefined;
}

export interface ValidateStepOutputInput {
  stepId: string;
  fallbackTitle: string;
  title: string;
  summary: string;
  items: StepOutputCandidateItem[];
  questions: string[];
  previouslyAsked: string[];
  allowedMaterials: { id: string; title: string }[];
  calls?: ExternalCall[];
  settled?: Record<string, Settled>;
}

export function validateAndBuildStepOutput(input: ValidateStepOutputInput) {
  if (!Array.isArray(input.items) || !input.items.length) {
    throw new StepOutputValidationError('成果 items 至少需要包含 1 条非空正文');
  }
  const nonEmpty = input.items.slice(0, 40).filter((it) => it.body.trim().length > 0);
  if (!nonEmpty.length) {
    throw new StepOutputValidationError('成果 items 至少需要包含 1 条非空正文');
  }

  const materialMap = new Map(input.allowedMaterials.map((m) => [m.id, m]));
  const items = nonEmpty.map((it) => {
    const refs: SourceRef[] = [];
    const seen = new Set<string>();
    const pushRef = (m: { id: string; title: string } | undefined) => {
      if (!m || seen.has(m.id) || refs.length >= 20) return;
      seen.add(m.id);
      refs.push({ id: m.id, title: m.title.slice(0, 200) });
    };
    if (Array.isArray(it.sourceIndexes)) {
      for (const n of it.sourceIndexes) {
        if (Number.isInteger(n) && n >= 1) pushRef(input.allowedMaterials[n - 1]);
      }
    }
    if (Array.isArray(it.materialIds)) {
      for (const id of it.materialIds) pushRef(materialMap.get(id));
    }
    let images: ImageRef[] | undefined;
    if (Array.isArray(it.images) && it.images.length) {
      if (it.images.length > ITEM_IMAGE_LIMIT) {
        throw new StepOutputValidationError(`单张卡片最多挂载 ${ITEM_IMAGE_LIMIT} 张配图`);
      }
      images = it.images.map((im, idx) => {
        const parsed = itemImageSchema.safeParse({
          name: typeof im?.name === 'string' ? im.name.trim() : '',
          dataUrl: typeof im?.dataUrl === 'string' ? im.dataUrl.trim() : '',
        });
        if (!parsed.success) {
          throw new StepOutputValidationError(
            `卡片「${it.title.trim() || '未命名'}」第 ${idx + 1} 张配图格式或体积不合规（仅支持压缩后的 data:image/png|jpeg|webp|gif;base64,... 且 dataUrl 不超过 ${ITEM_IMAGE_MAX_URL} 字符）`,
          );
        }
        return parsed.data;
      });
    }
    return {
      title: it.title.trim().slice(0, 300),
      body: it.body.slice(0, 60000),
      refs,
      ...(images?.length ? { images } : {}),
    };
  });

  const questions = trimStepQuestions(input.previouslyAsked, input.questions);
  return {
    stepId: input.stepId,
    title: input.title.trim().slice(0, 300) || input.fallbackTitle.slice(0, 300),
    summary: input.summary.slice(0, 1000),
    content: '',
    items,
    questions,
    ...(input.calls?.length ? { calls: input.calls.slice(0, 10) } : {}),
    ...(input.settled && Object.keys(input.settled).length ? { settled: input.settled } : {}),
  };
}
