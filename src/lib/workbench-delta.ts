// 外部 Agent 增量回写聚合工具纯规则：校验增量入参、安全追加知识库文本、格式化显式同步回执。
import { z } from 'zod';
import { MAX_CHARS } from './knowledge';

export const deltaKnowledgeItemSchema = z.object({
  mode: z.enum(['create', 'append', 'replace']).default('create'),
  id: z.string().uuid().optional(),
  title: z.string().min(1).max(120).optional(),
  content: z.string().min(1).max(MAX_CHARS),
  category: z.string().max(130).optional(),
  kind: z.enum(['knowledge', 'business', 'client']).optional(),
  source: z.string().max(200).optional(),
});

export const deltaTuningItemSchema = z.object({
  rule: z.string().min(2).max(600),
  target: z.enum(['preference', 'sop', 'knowledge', 'skill']).default('preference'),
  category: z.string().max(40).default('其他'),
  rationale: z.string().max(600).default(''),
  said: z.string().max(2000).default(''),
  task_id: z.string().uuid().optional(),
  playbook_id: z.string().uuid().optional(),
  step_title: z.string().max(120).default(''),
  target_ref: z.string().max(200).default(''),
  signal: z.enum(['positive', 'negative']).default('negative'),
  exemplar_ref: z.string().max(160).default(''),
  exemplar_snippet: z.string().max(800).default(''),
});

export const deltaTaskItemSchema = z.object({
  mode: z.enum(['create', 'attach']).default('attach'),
  input: z.string().min(1).max(20000).optional(),
  task_id: z.string().uuid().optional(),
  revision: z.number().int().nonnegative().optional(),
  note: z.string().max(2000).optional(),
  material_ids: z.array(z.string().uuid()).max(20).optional(),
});

export const workbenchDeltaInputFields = {
  summary: z.string().max(200).optional().describe('Optional one-line summary of what changed in this turn.'),
  knowledge_updates: z
    .array(deltaKnowledgeItemSchema)
    .max(10)
    .default([])
    .describe('Create, append to, or replace knowledge-base files.'),
  tuning_notes: z
    .array(deltaTuningItemSchema)
    .max(10)
    .default([])
    .describe('Submit pending tuning/exemplar notes (never auto-adopted).'),
  task_updates: z
    .array(deltaTaskItemSchema)
    .max(10)
    .default([])
    .describe('Create new tasks (pending owner confirmation) or attach context/notes to existing tasks.'),
};

export const workbenchDeltaInputSchema = z.object(workbenchDeltaInputFields);
export type WorkbenchDeltaInput = z.infer<typeof workbenchDeltaInputSchema>;

export interface WorkbenchDeltaApplied {
  knowledge: { id: string; title: string; mode: 'create' | 'append' | 'replace'; folder: string }[];
  tuning: { id: string; rule: string; target: string; signal: 'positive' | 'negative' }[];
  tasks: { id: string; title: string; mode: 'create' | 'attach'; revision?: number | undefined }[];
}

export interface WorkbenchDeltaResult {
  ok: boolean;
  summary: string;
  applied: WorkbenchDeltaApplied;
  skipped: string[];
  errors: string[];
}

export function appendKnowledgeContent(
  existing: string,
  addition: string,
  stamp?: string,
): { content: string; duplicate: boolean } {
  const cleanExisting = existing.replace(/\u0000/g, '').trim();
  const cleanAdd = addition.replace(/\u0000/g, '').trim();
  if (!cleanAdd) return { content: cleanExisting, duplicate: true };
  if (cleanExisting.includes(cleanAdd)) return { content: cleanExisting, duplicate: true };

  const cleanStamp = stamp?.replace(/\u0000/g, '').trim();
  const block = cleanStamp ? `[${cleanStamp}]\n${cleanAdd}` : cleanAdd;
  if (!cleanExisting) return { content: block.slice(0, MAX_CHARS), duplicate: false };

  const joined = `${cleanExisting}\n\n${block}`;
  if (joined.length <= MAX_CHARS) return { content: joined, duplicate: false };
  if (block.length >= MAX_CHARS) return { content: block.slice(0, MAX_CHARS), duplicate: false };

  const keepLen = Math.max(0, MAX_CHARS - block.length - 6);
  const head = keepLen > 0 ? `${cleanExisting.slice(0, keepLen).trimEnd()}\n\n…\n\n` : '';
  return { content: `${head}${block}`.slice(0, MAX_CHARS), duplicate: false };
}

export function hasAnyDelta(input: Pick<WorkbenchDeltaInput, 'knowledge_updates' | 'tuning_notes' | 'task_updates'>): boolean {
  return (
    (input.knowledge_updates?.length ?? 0) > 0
    || (input.tuning_notes?.length ?? 0) > 0
    || (input.task_updates?.length ?? 0) > 0
  );
}

export function formatSyncReceipt(res: WorkbenchDeltaResult): string {
  const parts: string[] = [];
  if (res.applied.knowledge.length) {
    const labels = res.applied.knowledge.map((k) =>
      `${k.mode === 'create' ? '新建' : k.mode === 'append' ? '追加' : '更新'}《${k.title}》${k.folder ? `（${k.folder}）` : ''}`,
    );
    parts.push(`知识库：${labels.join('、')}`);
  }
  if (res.applied.tuning.length) {
    const labels = res.applied.tuning.map((t) => `「${t.rule.slice(0, 36)}」(${t.target} · 待确认)`);
    parts.push(`调优建议：${labels.join('、')}`);
  }
  if (res.applied.tasks.length) {
    const labels = res.applied.tasks.map((t) => `${t.mode === 'create' ? '新建待确认任务' : '补充上下文'}「${t.title.slice(0, 32)}」`);
    parts.push(`任务清单：${labels.join('、')}`);
  }
  if (res.skipped.length) parts.push(`已跳过：${res.skipped.slice(0, 3).join('；')}`);
  if (res.errors.length) parts.push(`未完成：${res.errors.slice(0, 3).join('；')}`);

  if (!parts.length) return '工作台同步回执：本轮无新增业务增量';
  return ['**工作台同步回执**', ...parts.map((p) => `- ${p}`)].join('\n');
}
