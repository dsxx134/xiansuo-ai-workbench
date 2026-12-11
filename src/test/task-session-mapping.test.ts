import { describe, expect, it } from 'vitest';
import {
  EXECUTION_SESSION_ID,
  NEW_SESSION_ID,
  messagesForTaskScope,
  recordSessionMessages,
  sessionsForTaskScope,
  taskScope,
  type ChatSessionRecord,
} from '@/lib/chat-sessions';
import {
  mappedAgentJobsForTask,
  resolveTaskExecutionConversation,
  type BridgeJob,
} from '@/lib/device-bridge';
import { buildUnifiedChatCanvas } from '@/lib/agent-stream';

function makeJob(overrides: Partial<BridgeJob> = {}): BridgeJob {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'task_step',
    deviceId: '22222222-2222-4222-8222-222222222222',
    deviceName: '本机 Mac',
    agentId: 'agy-app',
    agentLabel: 'Antigravity',
    model: 'gemini-4-neon-xhigh',
    cwd: '',
    cwdMode: 'direct',
    deliveryMode: 'mcp_async',
    conversationId: '6223582c-1111-4111-8111-aaaaaaaaaaaa',
    resumeConversationId: '',
    queueReason: '',
    triggeredBy: '',
    taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    taskTitle: '任务 A',
    stepId: 's1',
    stepTitle: '盘点数据',
    chatScope: '',
    chatSessionId: '',
    chatSurface: '',
    playbookId: '',
    citedMaterialIds: [],
    prompt: '',
    status: 'running',
    createdAt: '2026-12-10T15:00:00.000Z',
    startedAt: '2026-12-10T15:00:02.000Z',
    finishedAt: '',
    progress: '正在执行步骤',
    logs: [],
    resultSummary: '',
    error: '',
    artifacts: [],
    agentTrace: [
      { seq: 1, kind: 'status', title: '当前进展', text: '正在检索知识库', at: '2026-12-10T15:00:05.000Z' },
    ],
    ...overrides,
  };
}

describe('Task-Scoped Primary Execution Session (Issue 01)', () => {
  const taskA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const taskB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const convA = '6223582c-1111-4111-8111-aaaaaaaaaaaa';
  const convB = '99887766-2222-4222-8222-bbbbbbbbbbbb';

  it('auto-synthesizes a primary execution session for tasks with active BridgeJob even when chat history is empty', () => {
    const scopeA = taskScope(taskA);
    const list = sessionsForTaskScope([], [], scopeA, {
      conversationId: convA,
      deviceId: 'dev-1',
      status: 'running',
      at: '2026-12-10T15:01:00.000Z',
      stepTitle: '盘点数据',
      turnCount: 1,
    });

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: EXECUTION_SESSION_ID,
      isExecutionSession: true,
      conversationId: convA,
      status: 'running',
    });
    expect(list[0]!.title).toContain('6223582c');

    const resolved = messagesForTaskScope([], [], scopeA, null, {
      conversationId: convA,
      status: 'running',
      at: '2026-12-10T15:01:00.000Z',
    });
    expect(resolved.resolvedId).toBe(EXECUTION_SESSION_ID);
    expect(resolved.isExecutionView).toBe(true);
    expect(resolved.messages).toEqual([]);
  });

  it('merges primary execution session with the formal ChatSessionRecord sharing the same conversationId without duplicating entries', () => {
    const scopeA = taskScope(taskA);
    const msgs = [
      { id: 'm1', role: 'me' as const, text: '把语气改短一点', created_at: '2026-12-10T15:02:00.000Z' },
      { id: 'm2', role: 'ai' as const, text: '已调整为精简大白话', created_at: '2026-12-10T15:02:10.000Z' },
    ];
    const sessions = recordSessionMessages([], {
      sessionId: 'sess-primary-a',
      scope: scopeA,
      title: '把语气改短一点',
      messageIds: ['m1', 'm2'],
      at: '2026-12-10T15:02:10.000Z',
      conversationId: convA,
      deviceId: 'dev-1',
    });

    const list = sessionsForTaskScope(sessions, msgs, scopeA, {
      conversationId: convA,
      deviceId: 'dev-1',
      status: 'running',
      at: '2026-12-10T15:03:00.000Z',
    });

    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe('sess-primary-a');
    expect(list[0]!.isExecutionSession).toBe(true);
    expect(list[0]!.conversationId).toBe(convA);
    expect(list[0]!.count).toBe(2);

    const resolved = messagesForTaskScope(sessions, msgs, scopeA, null, {
      conversationId: convA,
      status: 'running',
      at: '2026-12-10T15:03:00.000Z',
    });
    expect(resolved.resolvedId).toBe('sess-primary-a');
    expect(resolved.isExecutionView).toBe(true);
    expect(resolved.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('strictly isolates Task A and Task B sessions, timelines, and conversationIds', () => {
    const scopeA = taskScope(taskA);
    const scopeB = taskScope(taskB);
    const jobA = makeJob({ id: '11111111-1111-4111-8111-111111111101', taskId: taskA, conversationId: convA });
    const jobB = makeJob({
      id: '11111111-1111-4111-8111-111111111102',
      taskId: taskB,
      taskTitle: '任务 B',
      conversationId: convB,
      stepTitle: '撰写文案',
    });
    const jobs = [jobA, jobB];
    const sessions: ChatSessionRecord[] = [
      { id: 'sa', scope: scopeA, title: '任务 A 纠偏', at: '2026-12-10T15:01:00Z', messageIds: ['ma1'], conversationId: convA, deviceId: 'dev-1' },
      { id: 'sb', scope: scopeB, title: '任务 B 纠偏', at: '2026-12-10T15:02:00Z', messageIds: ['mb1'], conversationId: convB, deviceId: 'dev-1' },
    ];

    // Mapped jobs strictly filter by taskId
    const mappedA = mappedAgentJobsForTask(jobs, taskA, 's1');
    const mappedB = mappedAgentJobsForTask(jobs, taskB, 's1');
    expect(mappedA.jobs.map((j) => j.conversationId)).toEqual([convA]);
    expect(mappedB.jobs.map((j) => j.conversationId)).toEqual([convB]);

    // Unified canvas never leaks Task A into Task B
    const canvasB = buildUnifiedChatCanvas(mappedB.jobs, []);
    expect(canvasB.every((e) => e.type !== 'agent_turn' || e.conversationId === convB)).toBe(true);

    // resolveTaskExecutionConversation strictly isolates by taskId
    expect(resolveTaskExecutionConversation(jobs, sessions, taskA).conversationId).toBe(convA);
    expect(resolveTaskExecutionConversation(jobs, sessions, taskB).conversationId).toBe(convB);

    // sessionsForTaskScope never mixes scopes
    const listA = sessionsForTaskScope(sessions, [{ id: 'ma1', text: 'A 消息', created_at: '2026-12-10T15:01:00Z' }], scopeA, {
      conversationId: convA,
      status: 'running',
      at: '2026-12-10T15:01:00Z',
    });
    const listB = sessionsForTaskScope(sessions, [{ id: 'mb1', text: 'B 消息', created_at: '2026-12-10T15:02:00Z' }], scopeB, {
      conversationId: convB,
      status: 'running',
      at: '2026-12-10T15:02:00Z',
    });
    expect(listA.map((s) => s.id)).toEqual(['sa']);
    expect(listB.map((s) => s.id)).toEqual(['sb']);
  });

  it('isolates NEW_SESSION_ID and explicit side-chat sessions from the primary execution stream', () => {
    const scopeA = taskScope(taskA);
    const sideConv = 'dddddddd-3333-4333-8333-cccccccccccc';
    const msgs = [
      { id: 'm-side', role: 'me' as const, text: '临时问个旁路问题', created_at: '2026-12-10T15:05:00Z' },
    ];
    const sessions: ChatSessionRecord[] = [
      { id: 'side-1', scope: scopeA, title: '临时问个旁路问题', at: '2026-12-10T15:05:00Z', messageIds: ['m-side'], conversationId: sideConv, deviceId: 'dev-1' },
    ];
    const execMeta = { conversationId: convA, deviceId: 'dev-1', status: 'running' as const, at: '2026-12-10T15:04:00Z' };

    // Live execution session pinned to top alongside the separate side-chat session
    const list = sessionsForTaskScope(sessions, msgs, scopeA, execMeta);
    expect(list).toHaveLength(2);
    expect(list[0]!.id).toBe(EXECUTION_SESSION_ID);
    expect(list[0]!.isExecutionSession).toBe(true);
    expect(list[1]!.id).toBe('side-1');
    expect(list[1]!.isExecutionSession).toBeFalsy();

    // Selecting NEW_SESSION_ID returns blank isolated view
    const fresh = messagesForTaskScope(sessions, msgs, scopeA, NEW_SESSION_ID, execMeta);
    expect(fresh).toEqual({ resolvedId: NEW_SESSION_ID, messages: [], isExecutionView: false });

    // Selecting explicit side-chat isolates it from the execution canvas
    const side = messagesForTaskScope(sessions, msgs, scopeA, 'side-1', execMeta);
    expect(side.resolvedId).toBe('side-1');
    expect(side.isExecutionView).toBe(false);
    expect(side.messages.map((m) => m.id)).toEqual(['m-side']);

    // Switching back to EXECUTION_SESSION_ID restores primary execution view
    const backToExec = messagesForTaskScope(sessions, msgs, scopeA, EXECUTION_SESSION_ID, execMeta);
    expect(backToExec.resolvedId).toBe(EXECUTION_SESSION_ID);
    expect(backToExec.isExecutionView).toBe(true);
  });
});
