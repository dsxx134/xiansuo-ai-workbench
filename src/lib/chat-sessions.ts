// 对话会话纯规则：在不改动数据库表结构的前提下，用 settings.kb.chatSessions 把各板块和各任务的聊天记录分组为独立会话。
// 旧消息（不在任何会话里的）归入「更早的对话」，不丢失历史。
import { z } from 'zod';

export const LEGACY_SESSION_ID = '__legacy__';
export const NEW_SESSION_ID = '__new__';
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
