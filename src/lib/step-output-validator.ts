// 内部 AI 与外部 Agent 共用的步骤产出校验器：纯函数，不碰网络与数据库。
// 引擎是唯一的裁判：不合规的产出在这里统一拦截并给出具体原因。
import type { ExternalCall } from './skills';
import { trimStepQuestions, type Settled, type SourceRef } from './workbench-engine';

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
    return {
      title: it.title.trim().slice(0, 300),
      body: it.body.slice(0, 60000),
      refs,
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
