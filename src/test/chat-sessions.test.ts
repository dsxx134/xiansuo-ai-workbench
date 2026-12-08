import { describe, expect, it } from 'vitest';
import {
  LEGACY_SESSION_ID,
  NEW_SESSION_ID,
  messagesForSession,
  recordSessionMessages,
  sessionsForScope,
  taskScope,
  type ChatSessionRecord,
} from '@/lib/chat-sessions';

describe('对话会话纯规则', () => {
  const msgs = [
    { id: 'm1', content: '旧消息一', created_at: '2026-12-08T01:00:00Z' },
    { id: 'm2', content: '旧回复一', created_at: '2026-12-08T01:00:01Z' },
    { id: 'm3', content: '整理知识库分类', created_at: '2026-12-08T02:00:00Z' },
    { id: 'm4', content: '已整理', created_at: '2026-12-08T02:00:01Z' },
    { id: 'm5', content: '起草一套朋友圈 SOP', created_at: '2026-12-08T03:00:00Z' },
    { id: 'm6', content: '已起草', created_at: '2026-12-08T03:00:01Z' },
  ];

  it('未归入任何会话的老消息自动归成「更早的对话」', () => {
    const list = sessionsForScope([], msgs.slice(0, 2), 'knowledge');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: LEGACY_SESSION_ID, title: '旧消息一', count: 2 });
    const loaded = messagesForSession([], msgs.slice(0, 2), 'knowledge', null);
    expect(loaded.resolvedId).toBe(LEGACY_SESSION_ID);
    expect(loaded.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('按 scope 隔离会话，按最近活动时间倒序排列，并能精确切换与新开空白会话', () => {
    let sessions: ChatSessionRecord[] = [];
    sessions = recordSessionMessages(sessions, { sessionId: 's1', scope: 'knowledge', title: '整理知识库分类', messageIds: ['m3', 'm4'], at: '2026-12-08T02:00:01Z' });
    sessions = recordSessionMessages(sessions, { sessionId: 's2', scope: 'knowledge', title: '起草一套朋友圈 SOP', messageIds: ['m5', 'm6'], at: '2026-12-08T03:00:01Z' });
    sessions = recordSessionMessages(sessions, { sessionId: 't1', scope: taskScope('task-1'), title: '任务里的会话', messageIds: ['m1'], at: '2026-12-08T04:00:00Z' });

    const list = sessionsForScope(sessions, msgs, 'knowledge');
    expect(list.map((s) => s.id)).toEqual(['s2', 's1', LEGACY_SESSION_ID]);

    // 默认选中最新会话 s2
    expect(messagesForSession(sessions, msgs, 'knowledge', null).messages.map((m) => m.id)).toEqual(['m5', 'm6']);
    // 切换到 s1 只看 s1
    expect(messagesForSession(sessions, msgs, 'knowledge', 's1').messages.map((m) => m.id)).toEqual(['m3', 'm4']);
    // 切换到更早的对话只看 m1 m2
    expect(messagesForSession(sessions, msgs, 'knowledge', LEGACY_SESSION_ID).messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    // 新开空白会话返回空数组
    const fresh = messagesForSession(sessions, msgs, 'knowledge', NEW_SESSION_ID);
    expect(fresh.resolvedId).toBe(NEW_SESSION_ID);
    expect(fresh.messages).toEqual([]);
  });

  it('同一会话追加消息保持原标题并去重', () => {
    let sessions = recordSessionMessages([], { sessionId: 's1', scope: 'sop', title: '第一句标题', messageIds: ['m1', 'm2'], at: '2026-12-08T01:00:00Z' });
    sessions = recordSessionMessages(sessions, { sessionId: 's1', scope: 'sop', title: '第二句不覆盖标题', messageIds: ['m2', 'm3'], at: '2026-12-08T02:00:00Z' });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ title: '第一句标题', messageIds: ['m1', 'm2', 'm3'], at: '2026-12-08T02:00:00Z' });
  });
});
