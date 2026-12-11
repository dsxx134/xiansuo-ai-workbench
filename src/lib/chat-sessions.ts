// 对话会话纯规则：在不改动数据库表结构的前提下，用 settings.kb.chatSessions 把各板块和各任务的聊天记录分组为独立会话。
// 旧消息（不在任何会话里的）归入「更早的对话」，不丢失历史。
import { z } from 'zod';

export const LEGACY_SESSION_ID = '__legacy__';
export const NEW_SESSION_ID = '__new__';
export const EXECUTION_SESSION_ID = '__execution__';
export const CHAT_SESSION_LIMIT = 60;
export const CHAT_SESSION_MSG_LIMIT = 200;

export const chatSessionSchema = z.object({
  id: z.string().min(1).max(40),
  scope: z.string().min(1).max(60),
  title: z.string().max(80).default('新对话'),
  at: z.string().max(40).default(''),
  messageIds: z.array(z.string().max(60)).max(CHAT_SESSION_MSG_LIMIT).default([]),
  conversationId: z.string().max(120).default(''),
  deviceId: z.string().max(80).default(''),
});
export type ChatSessionRecord = z.infer<typeof chatSessionSchema>;

export interface ScopedMessage {
  id: string;
  content?: string;
  text?: string;
  created_at?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  at: string;
  count: number;
  isExecutionSession?: boolean | undefined;
  conversationId?: string | undefined;
  deviceId?: string | undefined;
  status?: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | undefined;
}

export interface TaskExecutionSessionMeta {
  conversationId?: string | undefined;
  deviceId?: string | undefined;
  status?: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | undefined;
  at?: string | undefined;
  stepTitle?: string | undefined;
  turnCount?: number | undefined;
}

export const taskScope = (taskId: string) => `task:${taskId}`;

function msgText(m: ScopedMessage): string {
  return (m.content ?? m.text ?? '').trim();
}

export function makeSessionTitle(firstText: string, fallback = '新对话'): string {
  const clean = firstText.replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 24) : fallback;
}

// 列出某个板块或任务的全部会话（按最近活动时间倒序）；未归入任何会话的老消息自动归成「更早的对话」。
export function sessionsForScope<T extends ScopedMessage>(
  sessions: readonly ChatSessionRecord[],
  messages: readonly T[],
  scope: string,
): SessionSummary[] {
  const msgById = new Map(messages.map((m) => [m.id, m]));
  const claimed = new Set<string>();
  const out: SessionSummary[] = [];

  for (const s of sessions) {
    if (s.scope !== scope) continue;
    const hit = s.messageIds.filter((id) => msgById.has(id));
    for (const id of hit) claimed.add(id);
    if (!hit.length) continue;
    const last = msgById.get(hit[hit.length - 1]!);
    out.push({
      id: s.id,
      title: s.title || makeSessionTitle(msgText(msgById.get(hit[0]!)!)),
      at: last?.created_at || s.at || new Date(0).toISOString(),
      count: hit.length,
    });
  }

  const legacy = messages.filter((m) => !claimed.has(m.id));
  if (legacy.length) {
    const last = legacy[legacy.length - 1]!;
    const first = legacy[0]!;
    out.push({
      id: LEGACY_SESSION_ID,
      title: makeSessionTitle(msgText(first), '更早的对话'),
      at: last.created_at || new Date(0).toISOString(),
      count: legacy.length,
    });
  }

  return out.sort((a, b) => b.at.localeCompare(a.at));
}

function executionSessionTitle(meta: TaskExecutionSessionMeta): string {
  const cid = (meta.conversationId ?? '').trim();
  if (cid) return `本任务执行会话 · ${cid.slice(0, 8)}`;
  if (meta.stepTitle?.trim()) return `本任务执行会话 · ${meta.stepTitle.trim().slice(0, 14)}`;
  return '本任务执行会话';
}

/**
 * 为 `scope = task:<taskId>` 生成包含「每任务默认主执行 Session」的会话列表（严格按 scope 隔离，零跨任务串味）：
 * - 若该任务已有绑定同一 conversationId（或为唯一任务会话且未分叉）的正式 ChatSessionRecord，自动合并为同一条主执行 Session，避免列表重复；
 * - 若该任务只自动跑了步骤（BridgeJob）尚未发过聊天消息，自动在列表首项合成主执行 Session；
 * - 显式新开的旁路会话保留为独立项（`isExecutionSession: false`）。
 */
export function sessionsForTaskScope<T extends ScopedMessage>(
  sessions: readonly ChatSessionRecord[],
  messages: readonly T[],
  scope: string,
  executionMeta?: TaskExecutionSessionMeta | null | undefined,
): SessionSummary[] {
  const base = sessionsForScope(sessions, messages, scope);
  if (!scope.startsWith('task:') || !executionMeta) {
    return base;
  }

  const execConv = (executionMeta.conversationId ?? '').trim();
  const execAt = executionMeta.at?.trim() || new Date(0).toISOString();
  const isLive = executionMeta.status === 'queued' || executionMeta.status === 'running';
  const scopedRecords = sessions.filter((s) => s.scope === scope);

  // 1. 优先找绑定了同一 conversationId 的正式聊天会话进行合并（防一真一假双条目）
  let matchedId: string | null = null;
  if (execConv) {
    const byConv = scopedRecords.find((r) => r.conversationId.trim() === execConv);
    if (byConv && base.some((b) => b.id === byConv.id)) {
      matchedId = byConv.id;
    }
  }
  // 2. 若未按 conv 命中且本任务只有 1 条旧消息/未绑定独立 conv 的默认会话，也合并为主执行会话
  if (!matchedId && base.length === 1) {
    const only = base[0]!;
    const rec = scopedRecords.find((r) => r.id === only.id);
    if (only.id === LEGACY_SESSION_ID || !rec?.conversationId?.trim()) {
      matchedId = only.id;
    }
  }

  let merged: SessionSummary[];
  if (matchedId) {
    merged = base.map((item) => {
      if (item.id !== matchedId) return item;
      const newerAt = execAt > item.at ? execAt : item.at;
      return {
        ...item,
        isExecutionSession: true,
        ...(execConv ? { conversationId: execConv } : {}),
        ...(executionMeta.deviceId ? { deviceId: executionMeta.deviceId } : {}),
        ...(executionMeta.status ? { status: executionMeta.status } : {}),
        at: newerAt,
      };
    });
  } else {
    const synth: SessionSummary = {
      id: EXECUTION_SESSION_ID,
      title: executionSessionTitle(executionMeta),
      at: execAt,
      count: Math.max(0, executionMeta.turnCount ?? 0),
      isExecutionSession: true,
      ...(execConv ? { conversationId: execConv } : {}),
      ...(executionMeta.deviceId ? { deviceId: executionMeta.deviceId } : {}),
      ...(executionMeta.status ? { status: executionMeta.status } : {}),
    };
    merged = [synth, ...base];
  }

  // 补全各旁路会话的 conversationId 元信息（供 UI 展示与隔离核对）
  const recById = new Map(scopedRecords.map((r) => [r.id, r]));
  const enriched = merged.map((item) => {
    const rec = recById.get(item.id);
    return {
      ...item,
      conversationId: item.conversationId || rec?.conversationId?.trim() || undefined,
      deviceId: item.deviceId || rec?.deviceId?.trim() || undefined,
    };
  });

  // 活跃执行会话始终置顶；其余按最近时间倒序
  return enriched.sort((a, b) => {
    if (isLive && Boolean(a.isExecutionSession) !== Boolean(b.isExecutionSession)) {
      return a.isExecutionSession ? -1 : 1;
    }
    return b.at.localeCompare(a.at);
  });
}

/**
 * 取出任务右侧当前选中会话的消息与「是否展示主执行流画布」标志：
 * - 切到 `NEW_SESSION_ID` 或用户显式新开的旁路会话时，`isExecutionView = false`（绝不混入主执行流）；
 * - 选中主执行 Session（或默认未指定时存在主执行 Session）时，`isExecutionView = true`。
 */
export function messagesForTaskScope<T extends ScopedMessage>(
  sessions: readonly ChatSessionRecord[],
  messages: readonly T[],
  scope: string,
  activeSessionId: string | null | undefined,
  executionMeta?: TaskExecutionSessionMeta | null | undefined,
): { resolvedId: string | null; messages: T[]; isExecutionView: boolean } {
  if (activeSessionId === NEW_SESSION_ID) {
    return { resolvedId: NEW_SESSION_ID, messages: [], isExecutionView: false };
  }
  const list = sessionsForTaskScope(sessions, messages, scope, executionMeta);
  if (!list.length) {
    return { resolvedId: activeSessionId ?? null, messages: [], isExecutionView: Boolean(executionMeta) };
  }

  const picked =
    (activeSessionId ? list.find((s) => s.id === activeSessionId) : null) ??
    list.find((s) => s.isExecutionSession) ??
    list[0]!;

  if (picked.id === EXECUTION_SESSION_ID) {
    // 合成的主执行 Session 仅包含尚未被任何显式旁路会话认领的孤立消息（通常为空）
    const claimed = new Set<string>();
    for (const s of sessions) if (s.scope === scope) for (const id of s.messageIds) claimed.add(id);
    return {
      resolvedId: EXECUTION_SESSION_ID,
      messages: messages.filter((m) => !claimed.has(m.id)),
      isExecutionView: true,
    };
  }

  const baseRes = messagesForSession(sessions, messages, scope, picked.id);
  return {
    resolvedId: baseRes.resolvedId,
    messages: baseRes.messages,
    isExecutionView: Boolean(picked.isExecutionSession),
  };
}

// 取出当前选中会话里的消息：
// - '__new__'：全新空白会话；
// - null / undefined：默认选最近一条会话（有正式会话选最新的，否则选更早的对话）；
// - '__legacy__'：未归入正式会话的旧消息；
// - 具体 sessionId：只返回属于该会话的消息（按时间顺序）。
export function messagesForSession<T extends ScopedMessage>(
  sessions: readonly ChatSessionRecord[],
  messages: readonly T[],
  scope: string,
  activeSessionId: string | null | undefined,
): { resolvedId: string | null; messages: T[] } {
  if (activeSessionId === NEW_SESSION_ID) return { resolvedId: NEW_SESSION_ID, messages: [] };
  const list = sessionsForScope(sessions, messages, scope);
  if (!list.length) return { resolvedId: activeSessionId ?? null, messages: [] };

  const targetId = activeSessionId && list.some((s) => s.id === activeSessionId) ? activeSessionId : list[0]!.id;
  if (targetId === LEGACY_SESSION_ID) {
    const claimed = new Set<string>();
    for (const s of sessions) if (s.scope === scope) for (const id of s.messageIds) claimed.add(id);
    return { resolvedId: LEGACY_SESSION_ID, messages: messages.filter((m) => !claimed.has(m.id)) };
  }

  const rec = sessions.find((s) => s.scope === scope && s.id === targetId);
  if (!rec) return { resolvedId: targetId, messages: [] };
  const allowed = new Set(rec.messageIds);
  return { resolvedId: targetId, messages: messages.filter((m) => allowed.has(m.id)) };
}

// 把新存进库的消息 id 记入会话列表（幂等、最新会话排前、上限 60 段），并保留外部会话绑定。
export function recordSessionMessages(
  sessions: readonly ChatSessionRecord[],
  input: { sessionId: string; scope: string; title: string; messageIds: string[]; at: string; conversationId?: string | undefined; deviceId?: string | undefined },
): ChatSessionRecord[] {
  const cleanIds = input.messageIds.filter(Boolean);
  if (!input.sessionId || !cleanIds.length) return [...sessions];
  const existing = sessions.find((s) => s.id === input.sessionId && s.scope === input.scope);
  const mergedIds = [...new Set([...(existing?.messageIds ?? []), ...cleanIds])].slice(-CHAT_SESSION_MSG_LIMIT);
  const next: ChatSessionRecord = {
    id: input.sessionId,
    scope: input.scope,
    title: existing?.title || makeSessionTitle(input.title),
    at: input.at,
    messageIds: mergedIds,
    conversationId: input.conversationId?.trim() || existing?.conversationId || '',
    deviceId: input.deviceId?.trim() || existing?.deviceId || '',
  };
  return [next, ...sessions.filter((s) => !(s.id === input.sessionId && s.scope === input.scope))].slice(0, CHAT_SESSION_LIMIT);
}

// 绑定/更新某个工作台会话与外部 Agent conversationId 的 1:1 映射。
export function bindSessionConversation(
  sessions: readonly ChatSessionRecord[],
  input: { sessionId: string; scope: string; conversationId: string; deviceId: string; title?: string | undefined; at?: string | undefined },
): ChatSessionRecord[] {
  const conv = input.conversationId.trim().slice(0, 120);
  const dev = input.deviceId.trim().slice(0, 80);
  if (!input.sessionId || !conv) return [...sessions];
  const existing = sessions.find((s) => s.id === input.sessionId && s.scope === input.scope);
  const next: ChatSessionRecord = {
    id: input.sessionId,
    scope: input.scope,
    title: existing?.title || makeSessionTitle(input.title ?? '', '新对话'),
    at: input.at || existing?.at || new Date().toISOString(),
    messageIds: existing?.messageIds ?? [],
    conversationId: conv,
    deviceId: dev || existing?.deviceId || '',
  };
  return [next, ...sessions.filter((s) => !(s.id === input.sessionId && s.scope === input.scope))].slice(0, CHAT_SESSION_LIMIT);
}
