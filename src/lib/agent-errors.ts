// 外部 Agent 共享的基础错误与状态摘要函数：无网络与数据库依赖，避免模块循环引用。
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import { upgradeState, type TaskState } from './workbench-engine';

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentError';
  }
}

export const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

export function agentFail(what: string): never {
  throw new AgentError(what);
}

export function validUuid(id: string): string {
  return z.string().uuid().safeParse(id).success ? id : agentFail('编号不对');
}

// 一句话说明这件事现在停在哪、在等谁。
export function waitingFor(s: TaskState): string {
  if (s.status === 'done') return '已完成';
  if (s.error) return 'AI 这一步没有完成，等机主在工作台里点重试';
  if (s.status === 'confirming') return '等机主在工作台里确认理解和 SOP 后才开始';
  const output = s.outputs.find((o) => s.steps.some((x) => x.id === o.stepId && x.status !== 'done'));
  if (s.status === 'waiting' || output) return '等机主在工作台里确认这一步的成果';
  if (s.paused) return '已暂停，等机主在工作台里点继续';
  return s.working ? 'AI 正在做' : '进行中';
}

export function taskBrief(t: {
  id: string;
  title: string;
  project?: string;
  priority?: string;
  horizon?: string;
  revision?: number;
  state: unknown;
  updated_at: string;
}) {
  const s = upgradeState(t.state);
  return {
    id: t.id,
    title: t.title,
    project: t.project ?? '',
    priority: t.priority ?? 'medium',
    horizon: t.horizon ?? 'short',
    revision: t.revision ?? 0,
    status: s.status,
    waiting_for: waitingFor(s),
    sop: s.playbookTitle || '',
    sample: s.sample,
    steps_done: s.steps.filter((x) => x.status === 'done').length,
    steps_total: s.steps.length,
    updated_at: t.updated_at,
  };
}
