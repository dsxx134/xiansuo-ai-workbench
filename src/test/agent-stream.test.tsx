import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error ESM script module without .d.ts
import { parseTranscriptLines } from '../../scripts/bridge/transcript-watcher.mjs';

const serverFnHandlers = vi.hoisted(() => new Map<unknown, ReturnType<typeof vi.fn>>());

vi.mock('@tanstack/react-start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-start')>();
  return {
    ...actual,
    useServerFn: (fn: unknown) => serverFnHandlers.get(fn) ?? vi.fn().mockResolvedValue([]),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
  };
});

import { AgentCanvasTopBar, AgentChatCanvasList } from '@/components/workbench/AgentChatCanvas';
import { CHAT_SLOT_ID, ChatPanel } from '@/components/workbench/ChatPanel';
import { collectAllowedRuntimeModels } from '@/components/workbench/ChatRuntimePicker';
import { TaskChatPanel } from '@/components/workbench/TaskChatPanel';
import {
  buildDynamicSteerChips,
  buildUnifiedChatCanvas,
  splitBridgeJobIntoCanvasEntries,
  summarizeTurnAccordion,
  type CanvasAgentTurn,
} from '@/lib/agent-stream';
import {
  cancelBridgeJobFn,
  dispatchTaskStepFn,
  getBridgeStateFn,
} from '@/lib/bridge.functions';
import { postWorkbenchReplySchema } from '@/lib/chat-proposals.server';
import { DEFAULT_PRIMARY_ENGINE, type BridgeJob, type PublicBridgeDevice } from '@/lib/device-bridge';
import { getTaskChat, getTaskRemarks } from '@/lib/tuning.functions';
import { initialTask } from '@/lib/workbench-engine';
import { WorkbenchContext, type Ctx } from '@/lib/workbench-store';

afterEach(() => {
  serverFnHandlers.clear();
  cleanup();
});

function makeJob(overrides: Partial<BridgeJob> = {}): BridgeJob {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind: 'task_step',
    deviceId: '22222222-2222-4222-8222-222222222222',
    deviceName: '本机 Mac',
    agentId: 'agy-app',
    agentLabel: 'Antigravity App（可见会话）',
    model: 'gemini-4-neon-xhigh',
    cwd: '',
    cwdMode: 'direct',
    deliveryMode: 'mcp_async',
    conversationId: 'fe2b5d08-1111-4111-8111-111111111111',
    resumeConversationId: '',
    queueReason: '',
    triggeredBy: '主 AI 引擎接管',
    taskId: '33333333-3333-4333-8333-333333333333',
    taskTitle: '工作台健康修复',
    stepId: 'sys-audit-1',
    stepTitle: '拆解扣分项与提分优先级',
    chatScope: '',
    chatSessionId: '',
    chatSurface: '',
    playbookId: '',
    citedMaterialIds: [],
    prompt: '',
    status: 'done',
    createdAt: '2026-12-10T06:37:00.000Z',
    startedAt: '2026-12-10T06:37:01.000Z',
    finishedAt: '2026-12-10T06:37:43.000Z',
    progress: '已完成',
    logs: [],
    resultSummary: '',
    error: '',
    artifacts: [],
    agentTrace: [
      { seq: 1, kind: 'status', title: '当前进展', text: '正在核对知识库 33 项扣分', at: '2026-12-10T06:37:02Z' },
      { seq: 2, kind: 'thinking', title: '思考过程', text: 'Internal English CoT that must stay collapsed by default', at: '2026-12-10T06:37:03Z' },
      { seq: 3, kind: 'tool', title: '读取本地文件', text: 'workbench-audit.ts', at: '2026-12-10T06:37:05Z' },
      {
        seq: 4,
        kind: 'reply',
        title: 'Agent 回复',
        text: '### 核对结论\n\n| 类目 | 数量 |\n|---|---|\n| 模糊标题 | **30 项** |\n\n- 已整理完毕',
        at: '2026-12-10T06:37:20Z',
      },
      { seq: 5, kind: 'user', title: '机主纠偏', text: '先只修平行目录，标题放后面', at: '2026-12-10T06:37:25Z' },
      { seq: 6, kind: 'tool', title: '检索知识库', text: '直播逐字稿', at: '2026-12-10T06:37:30Z' },
      { seq: 7, kind: 'reply', title: 'Agent 回复', text: '收到，已优先列出 2 组平行重复目录。', at: '2026-12-10T06:37:43Z' },
    ],
    ...overrides,
  };
}

describe('AG-UI aligned Chat Canvas model & Antigravity collapsible UI', () => {
  it('splits a multi-turn bridge conversation into Turn 0 -> User Steering -> Turn 1 with focus headlines', () => {
    const entries = splitBridgeJobIntoCanvasEntries(makeJob());
    expect(entries.map((e) => e.type)).toEqual(['agent_turn', 'user_message', 'agent_turn']);

    const turn0 = entries[0];
    expect(turn0?.type).toBe('agent_turn');
    if (turn0?.type === 'agent_turn') {
      expect(turn0.focusLine).toBe('正在核对知识库 33 项扣分');
      expect(turn0.toolCount).toBe(1);
      expect(turn0.replyText).toContain('核对结论');
    }

    const userMsg = entries[1];
    expect(userMsg?.type).toBe('user_message');
    if (userMsg?.type === 'user_message') {
      expect(userMsg.text).toBe('先只修平行目录，标题放后面');
    }

    const turn1 = entries[2];
    expect(turn1?.type).toBe('agent_turn');
    if (turn1?.type === 'agent_turn') {
      expect(turn1.toolCount).toBe(1);
      expect(turn1.replyText).toContain('平行重复目录');
      expect(summarizeTurnAccordion(turn1)).toContain('调用 1 次工具');
    }
  });

  it('deduplicates steering user messages between agentTrace and saved workbench_chat_messages', () => {
    const merged = buildUnifiedChatCanvas(
      [makeJob()],
      [
        {
          id: 'chat-u-1',
          role: 'me',
          text: '先只修平行目录，标题放后面',
          created_at: '2026-12-10T06:37:24.000Z',
        },
        {
          id: 'chat-a-2',
          role: 'ai',
          text: '另外补充：可先合并空目录。',
          created_at: '2026-12-10T06:38:00.000Z',
        },
      ],
    );

    const userBubbles = merged.filter((e) => e.type === 'user_message');
    expect(userBubbles).toHaveLength(1);
    expect(merged.at(-1)?.type).toBe('chat_reply');
  });

  it('renders Chain-of-Thought accordion collapsed by default, expands on click, and formats Markdown tables cleanly', () => {
    const entries = splitBridgeJobIntoCanvasEntries(makeJob());
    render(
      <AgentChatCanvasList
        entries={entries}
        multiStep={false}
        mask={(s) => s}
        canSteer={true}
      />,
    );

    // Raw English CoT is NOT visible by default (collapsed like Antigravity!)
    expect(screen.queryByText(/Internal English CoT/)).toBeNull();
    expect(screen.queryByTestId('agent-cot-steps')).toBeNull();

    // Markdown table & bold rendered semantically in reply
    expect(screen.getByText('核对结论')).toBeTruthy();
    expect(screen.getByText('30 项').tagName).toBe('STRONG');
    expect(document.querySelector('table')).toBeTruthy();

    // Clicking the accordion expands the vertical thought + tool timeline
    const toggles = screen.getAllByTestId('agent-cot-toggle');
    fireEvent.click(toggles[0]!);
    expect(screen.getByTestId('agent-cot-steps')).toBeTruthy();
    expect(screen.getByText('workbench-audit.ts')).toBeTruthy();
  });

  it('hides automated Sidecar system dispatch prompts from user bubbles and shows resultSummary fallback on finished turn', () => {
    const job = makeJob({
      resultSummary: '已拆解出 3 类扣分项与修复顺序，等待你确认。',
      agentTrace: [
        { seq: 1, kind: 'tool', title: '读取本地文件', text: 'workbench-audit.ts', at: '2026-12-10T06:37:05Z' },
        {
          seq: 2,
          kind: 'user',
          title: '机主纠偏 / 补充',
          text: '你正在通过官方 Sidecar 接管线索 AI 工作台的「对齐理解」阶段。\n\n【对齐理解规范】...',
          at: '2026-12-10T06:37:10Z',
        },
        { seq: 3, kind: 'tool', title: '提交步骤成果', text: 'submit_step_output', at: '2026-12-10T06:37:20Z' },
      ],
    });
    const entries = splitBridgeJobIntoCanvasEntries(job);
    expect(entries.some((e) => e.type === 'user_message')).toBe(false);
    const last = entries.at(-1);
    expect(last?.type).toBe('agent_turn');
    if (last?.type === 'agent_turn') {
      expect(last.replyText).toBe('已拆解出 3 类扣分项与修复顺序，等待你确认。');
    }
  });

  it('prefers full replyPayload.reply (>1500 chars Markdown table) over a 400-char resultSummary', () => {
    const tableRows = Array.from({ length: 24 }, (_, idx) => {
      const n = idx + 1;
      return `| 渠道 #${n} | **Win / Mac 双端同步方案 ${n}** | 已验证端到端无截断，保留完整对比参数与验收标准（批次 ${n}） |`;
    }).join('\n');
    const fullReply = [
      '### 跨端部署完整核对清单',
      '',
      '| 渠道 | 平台支持 | 核对结论 |',
      '|---|---|---|',
      tableRows,
      '',
      '以上 24 项已全部核对完成，底部尾行完整保留。',
    ].join('\n');
    expect(fullReply.length).toBeGreaterThan(1500);

    const jobWithTrace = makeJob({
      resultSummary: fullReply.slice(0, 400),
      replyPayload: {
        reply: fullReply,
        messageIds: ['msg-full-1'],
        kind: 'opinion',
        suggestions: [],
        layout: [],
        kbChanged: 0,
      },
      agentTrace: [
        { seq: 1, kind: 'tool', title: '检索知识库', text: '跨端方案', at: '2026-12-10T06:37:05Z' },
        { seq: 2, kind: 'reply', title: '阶段说明', text: fullReply.slice(0, 400), at: '2026-12-10T06:37:20Z' },
      ],
    });

    const entries = splitBridgeJobIntoCanvasEntries(jobWithTrace);
    const last = entries.at(-1);
    expect(last?.type).toBe('agent_turn');
    if (last?.type === 'agent_turn') {
      expect(last.replyText).toBe(fullReply);
      expect(last.replyText).toContain('底部尾行完整保留');
      expect(last.replyText.length).toBeGreaterThan(1500);
    }

    // Also works when agentTrace is empty
    const jobWithoutTrace = makeJob({
      agentTrace: [],
      resultSummary: fullReply.slice(0, 400),
      replyPayload: {
        reply: fullReply,
        messageIds: ['msg-full-2'],
        kind: 'opinion',
        suggestions: [],
        layout: [],
        kbChanged: 0,
      },
    });
    const noTraceEntries = splitBridgeJobIntoCanvasEntries(jobWithoutTrace);
    const only = noTraceEntries[0];
    expect(only?.type).toBe('agent_turn');
    if (only?.type === 'agent_turn') {
      expect(only.replyText).toBe(fullReply);
    }

    // Schema supports up to 8000 chars cleanly
    expect(
      postWorkbenchReplySchema.safeParse({
        jobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        reply: '长'.repeat(6500),
      }).success,
    ).toBe(true);
  });

  it('upgrades a truncated agent_turn reply with the full workbench_chat_messages reply during deduplication', () => {
    const tableRows = Array.from({ length: 28 }, (_, idx) => {
      const n = idx + 1;
      return `| 项目 ${n} | **Win / Mac 兼容验收 ${n}** | 完整说明文本用于验证去重升级不会被截断在 400 字处 |`;
    }).join('\n');
    const fullChatReply = `### 完整对比表\n\n| 项 | 平台 | 说明 |\n|---|---|---|\n${tableRows}\n\n尾注：全部平台已覆盖。`;
    expect(fullChatReply.length).toBeGreaterThan(1500);
    const choppedAt400 = fullChatReply.slice(0, 400);

    const job = makeJob({
      agentTrace: [
        { seq: 1, kind: 'tool', title: '阅读知识库文档', text: '发布清单', at: '2026-12-10T06:37:05Z' },
        { seq: 2, kind: 'reply', title: 'Agent 回复', text: choppedAt400, at: '2026-12-10T06:37:20Z' },
      ],
      resultSummary: choppedAt400,
    });

    const merged = buildUnifiedChatCanvas(
      [job],
      [
        {
          id: 'chat-ai-full',
          role: 'ai',
          text: fullChatReply,
          created_at: '2026-12-10T06:37:22.000Z',
        },
      ],
    );

    // Deduplicated to a single agent_turn (no duplicate chat_reply), upgraded to the full reply!
    expect(merged.filter((e) => e.type === 'chat_reply')).toHaveLength(0);
    const turns = merged.filter((e): e is CanvasAgentTurn => e.type === 'agent_turn');
    expect(turns).toHaveLength(1);
    expect(turns[0]!.replyText).toBe(fullChatReply);
    expect(turns[0]!.replyText).toContain('尾注：全部平台已覆盖');
  });

  it('parseTranscriptLines preserves >1200-char Markdown table replies intact and avoids mid-row truncation past 4000 chars', () => {
    const rows1600 = Array.from({ length: 28 }, (_, i) => {
      const n = i + 1;
      return `| 项 ${n} | **Win / Mac 双端测试项 ${n}** | 完整表格单元格内容不被 1150 字符阈值截断 |`;
    }).join('\n');
    const reply1600 = `### 长表输出\n\n| 编号 | 平台 | 结论 |\n|---|---|---|\n${rows1600}\n\n全部 28 行完整保留。`;
    expect(reply1600.length).toBeGreaterThan(1500);
    expect(reply1600.length).toBeLessThan(4000);

    const jsonl = JSON.stringify({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-10T06:40:00Z',
      content: reply1600,
    });
    const trace = parseTranscriptLines(jsonl, { maxItems: 30 }) as { kind: string; text: string }[];
    expect(trace).toHaveLength(1);
    expect(trace[0]?.kind).toBe('reply');
    expect(trace[0]?.text).toBe(reply1600);
    expect(trace[0]?.text).toContain('全部 28 行完整保留');

    // Over 4000 chars with table: trims cleanly at a row boundary instead of cutting mid-row
    const hugeRows = Array.from({ length: 90 }, (_, i) => {
      return `| 行 ${i + 1} | **Win / Mac 完整行 ${i + 1}** | 这是用于测试超过四千字时避免表格断在单元格中间的填充说明文本 |`;
    }).join('\n');
    const replyOver4000 = `### 超长表格\n\n| 序号 | 平台 | 备注 |\n|---|---|---|\n${hugeRows}`;
    expect(replyOver4000.length).toBeGreaterThan(4200);
    const traceHuge = parseTranscriptLines(
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T06:41:00Z',
        content: replyOver4000,
      }),
      { maxItems: 30 },
    ) as { kind: string; text: string }[];
    const hugeText = traceHuge[0]?.text ?? '';
    expect(hugeText.length).toBeLessThanOrEqual(4000);
    const lines = hugeText.split('\n');
    expect(lines.at(-1)).toBe('…');
    // Every retained table line ends cleanly with "|"
    const lastTableRow = lines.at(-2) ?? '';
    expect(lastTableRow.endsWith('|')).toBe(true);
  });

  it('buildDynamicSteerChips returns distinct context-aware suggestions for reading-files, running-command, error, and queued states', () => {
    const baseTurn: CanvasAgentTurn = {
      type: 'agent_turn',
      id: 'turn:1:0',
      jobId: 'job-1',
      turnIndex: 0,
      kind: 'task_step',
      stepId: 's1',
      stepLabel: '拆解扣分项',
      conversationId: 'conv-1',
      deviceName: '本机 Mac',
      model: 'gemini-4-neon-xhigh',
      status: 'running',
      createdAt: '2026-12-10T06:37:00Z',
      focusLine: '',
      thoughtSteps: [],
      toolCount: 1,
      errorCount: 0,
      replyText: '',
      replyAt: '',
      errorText: '',
    };

    const readingChips = buildDynamicSteerChips({
      ...baseTurn,
      focusLine: '正在读取 workbench-audit.ts',
      thoughtSteps: [
        { seq: 1, kind: 'tool', label: '读取本地文件', detail: 'workbench-audit.ts', at: '2026-12-10T06:37:02Z' },
      ],
    });
    const commandChips = buildDynamicSteerChips({
      ...baseTurn,
      focusLine: '正在运行回归测试',
      thoughtSteps: [
        { seq: 1, kind: 'tool', label: '运行本地命令', detail: 'npx vitest run', at: '2026-12-10T06:37:02Z' },
      ],
    });
    const errorChips = buildDynamicSteerChips({
      ...baseTurn,
      status: 'failed',
      errorCount: 1,
      errorText: 'MCP 返回 没找到这件事',
      thoughtSteps: [
        { seq: 1, kind: 'error', label: '执行遇到阻塞', detail: '没找到这件事', at: '2026-12-10T06:37:02Z' },
      ],
    });
    const queuedChips = buildDynamicSteerChips({
      ...baseTurn,
      status: 'queued',
      focusLine: '设备并发已满（运行中 1/1），完成后自动接力',
      thoughtSteps: [],
      toolCount: 0,
    });

    for (const set of [readingChips, commandChips, errorChips, queuedChips]) {
      expect(set.length).toBeGreaterThanOrEqual(2);
      expect(set.length).toBeLessThanOrEqual(3);
      expect(set).not.toEqual(['先停一下，按我说的方向来', '别绕远路，直接给结论和清单']);
    }
    expect(readingChips[0]).toContain('workbench-audit.ts');
    expect(commandChips[0]).not.toBe(readingChips[0]);
    expect(errorChips[0]).toContain('重试');
    expect(queuedChips[0]).toContain('接单后');
    expect(new Set([readingChips[0], commandChips[0], errorChips[0], queuedChips[0]]).size).toBe(4);

    // AgentChatCanvasList wires buildDynamicSteerChips for active turns
    const onSteer = vi.fn();
    render(
      <AgentChatCanvasList
        entries={[
          {
            ...baseTurn,
            focusLine: '正在读取 workbench-audit.ts',
            thoughtSteps: [
              { seq: 1, kind: 'tool', label: '读取本地文件', detail: 'workbench-audit.ts', at: '2026-12-10T06:37:02Z' },
            ],
          },
        ]}
        multiStep={false}
        mask={(s) => s}
        canSteer={true}
        onSteerChip={onSteer}
      />,
    );
    const renderedChips = screen.getAllByTestId('agent-steer-chip');
    expect(renderedChips.length).toBeGreaterThanOrEqual(2);
    expect(renderedChips[0]?.textContent).toBe(readingChips[0]);
    fireEvent.click(renderedChips[0]!);
    expect(onSteer).toHaveBeenCalledWith(readingChips[0]);
  });

  it('AgentCanvasTopBar keeps engine/model badge visible even when jobs.length > 1', () => {
    const job1 = makeJob({
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'task_understand',
      stepId: '',
      stepTitle: '',
      model: 'gemini-4-neon-xhigh',
    });
    const job2 = makeJob({
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'task_step',
      stepId: 's2',
      stepTitle: '起草大白话方案',
      model: 'gemini-4-neon-high',
    });

    const onSelectFilter = vi.fn();
    render(
      <AgentCanvasTopBar
        jobs={[job1, job2]}
        primaryJob={job1}
        filterJobId={null}
        onSelectFilter={onSelectFilter}
      />,
    );

    expect(screen.getByRole('tablist')).toBeTruthy();
    const badge = screen.getByTestId('agent-canvas-engine-badge');
    expect(badge.textContent).toContain('Antigravity');
    expect(badge.textContent).toContain('Gemini 4 Neon (XHigh)');
  });

  it('ChatPanel omits inline builtin fallback from progress bubble and renders ChatRuntimePicker inside SupplementComposer', () => {
    const onlineDevice: PublicBridgeDevice = {
      id: '22222222-2222-4222-8222-222222222222',
      name: '开发机-Mac',
      role: 'dev',
      platform: 'darwin',
      hostname: 'imac.local',
      tags: [],
      agents: [
        {
          id: 'agy-app',
          label: 'Antigravity App（可见会话）',
          kind: 'agent',
          available: true,
          detail: '',
          loginHint: '',
          version: '',
          supportsResume: true,
          models: [
            { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
            { id: 'gemini-4-hydrogen-tiered-high', label: 'Gemini 4 Hydrogen' },
            { id: 'gemini-2.5-flash', label: 'Gemini Flash' },
            { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
          ],
        },
      ],
      tokenLast4: '1234',
      installTokenExpiresAt: '',
      maxConcurrency: 2,
      maxLoadAvg: 0,
      minFreeMemMb: 0,
      defaultCwd: '',
      sidecarMode: true,
      recentDirs: [],
      sessionVersion: 1,
      createdAt: '',
      lastSeenAt: new Date().toISOString(),
      revokedAt: '',
      online: true,
      connectionStatus: 'online',
    };

    // Forbidden hydrogen / flash models are strictly filtered out
    const allowedModels = collectAllowedRuntimeModels(onlineDevice.agents[0]!.models);
    expect(allowedModels.some((m) => /hydrogen|flash/i.test(m.id))).toBe(false);
    expect(allowedModels.some((m) => m.id === 'gemini-4-neon-xhigh')).toBe(true);
    expect(allowedModels.some((m) => m.id === 'claude-opus-4-6')).toBe(true);

    const mockWb = {
      userId: 'owner-1',
      demoMode: false,
      mask: (s: string) => s,
      materials: [],
      playbooks: [],
      addFile: vi.fn(),
      primaryEngine: {
        ...DEFAULT_PRIMARY_ENGINE,
        mode: 'device' as const,
        deviceId: onlineDevice.id,
        deviceName: onlineDevice.name,
        agentId: 'agy-app',
        model: 'gemini-4-neon-xhigh',
      },
      kb: {
        bridge: {
          devices: [],
          jobs: [],
          primaryEngine: {
            ...DEFAULT_PRIMARY_ENGINE,
            mode: 'device' as const,
            deviceId: onlineDevice.id,
            deviceName: onlineDevice.name,
            agentId: 'agy-app',
            model: 'gemini-4-neon-xhigh',
          },
        },
      },
    } as unknown as Ctx;

    const onSend = vi.fn();
    const onRuntimeChange = vi.fn();

    render(
      <WorkbenchContext.Provider value={mockWb}>
        <ChatPanel
          title="和 AI 说这件事"
          hint="Antigravity · Gemini 4 Neon (XHigh) · 开发机-Mac"
          label="和 AI 说这件事"
          placeholder="输入消息…"
          testId="task-chat"
          empty="暂无消息"
          messages={[]}
          live={{
            status: 'Antigravity 正在思考并准备回复…',
            takeover: {
              conversationId: 'fe2b5d08-1111-4111-8111-111111111111',
              onCancel: vi.fn(),
            },
          }}
          draft={{ text: '', materialIds: [], images: [] }}
          onDraft={vi.fn()}
          onSend={onSend}
          onStop={vi.fn()}
          runtimeDevices={[onlineDevice]}
          onRuntimeChange={onRuntimeChange}
        />
      </WorkbenchContext.Provider>,
    );

    // Inline fallback button is GONE from progress bubble; cancel + session badge stay
    expect(screen.queryByTestId('chat-takeover-fallback')).toBeNull();
    expect(screen.queryByText(/等不及，改用内置 DeepSeek/)).toBeNull();
    expect(screen.getByTestId('chat-takeover-cancel')).toBeTruthy();
    expect(screen.getByText(/会话 fe2b5d08/)).toBeTruthy();

    // ChatRuntimePicker is rendered INSIDE supplement-composer
    const composer = screen.getByTestId('supplement-composer');
    const picker = within(composer).getByTestId('chat-runtime-picker');
    expect(picker.textContent).toContain('Antigravity · Neon XHigh');

    // Opening picker shows device runtime, allowed models, builtin option, and NO forbidden models
    fireEvent.click(picker);
    const popover = screen.getByTestId('chat-runtime-popover');
    expect(popover.textContent).toContain('开发机-Mac');
    expect(popover.textContent).toContain('内置 DeepSeek（仅本次）');
    expect(popover.textContent).toContain('Gemini 4 Neon (High)');
    expect(popover.textContent).not.toMatch(/hydrogen|flash/i);

    // Selecting builtin calls onRuntimeChange with { mode: 'builtin' }
    fireEvent.click(screen.getByTestId('runtime-option-builtin'));
    expect(onRuntimeChange).toHaveBeenCalledWith({ mode: 'builtin' });

    // Also verify uncontrolled ChatPanel attaches chosen runtime override to onSend payload
    cleanup();
    const onSendWithRuntime = vi.fn();
    render(
      <WorkbenchContext.Provider value={mockWb}>
        <ChatPanel
          title="和 AI 说任务"
          hint="AI 只提方案"
          label="和 AI 说任务"
          placeholder="输入消息…"
          testId="tasks-chat"
          empty="暂无消息"
          messages={[]}
          live={null}
          draft={{ text: '帮我重排今日优先级', materialIds: [], images: [] }}
          onDraft={vi.fn()}
          onSend={onSendWithRuntime}
          runtimeDevices={[onlineDevice]}
        />
      </WorkbenchContext.Provider>,
    );
    fireEvent.click(screen.getByTestId('chat-runtime-picker'));
    fireEvent.click(screen.getByTestId('runtime-model-gemini-4-neon-high'));
    expect(screen.getByTestId('chat-runtime-picker').textContent).toContain('Antigravity · Neon High');
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(onSendWithRuntime).toHaveBeenCalledWith({
      text: '帮我重排今日优先级',
      materialIds: [],
      images: [],
      runtime: {
        mode: 'device',
        deviceId: onlineDevice.id,
        agentId: 'agy-app',
        model: 'gemini-4-neon-high',
      },
    });
  });

  it('AgentCanvasTopBar renders right-session-exec-bar with live elapsed timer, cancel, and explicit fallback when running', () => {
    const runningJob = makeJob({
      status: 'running',
      stepTitle: '定商品去留与调整清单',
      conversationId: '6223582c-1111-4111-8111-aaaaaaaaaaaa',
      deviceName: '本机 Mac',
      model: 'gemini-4-neon-xhigh',
    });
    const onCancel = vi.fn();
    const onFallback = vi.fn();

    render(
      <AgentCanvasTopBar
        jobs={[runningJob]}
        primaryJob={runningJob}
        filterJobId={null}
        onSelectFilter={vi.fn()}
        elapsedSec={23}
        strictLock={true}
        onCancelActive={onCancel}
        onFallbackBuiltin={onFallback}
      />,
    );

    const execBar = screen.getByTestId('right-session-exec-bar');
    expect(execBar.textContent).toContain('正在执行 · 定商品去留与调整清单');
    expect(execBar.textContent).toContain('已运行 23s');
    expect(execBar.textContent).toContain('本机 Mac');
    expect(execBar.textContent).toContain('会话 6223582c');
    expect(screen.queryByTestId('right-session-error-bar')).toBeNull();

    // Never invoked automatically before click
    expect(onCancel).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('right-session-cancel-btn'));
    expect(onCancel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('right-session-fallback-btn'));
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('AgentCanvasTopBar renders right-session-error-bar with retry, fresh-session retry, and explicit fallback when failed', () => {
    const failedJob = makeJob({
      status: 'failed',
      stepTitle: '生成投放素材包',
      error: '桌面 Antigravity 连接超时',
      conversationId: '6223582c-1111-4111-8111-aaaaaaaaaaaa',
    });
    const onRetry = vi.fn();
    const onFallback = vi.fn();

    render(
      <AgentCanvasTopBar
        jobs={[failedJob]}
        primaryJob={failedJob}
        filterJobId={null}
        onSelectFilter={vi.fn()}
        onRetryActive={onRetry}
        onFallbackBuiltin={onFallback}
      />,
    );

    const errorBar = screen.getByTestId('right-session-error-bar');
    expect(errorBar.textContent).toContain('桌面 Antigravity 连接超时');
    expect(screen.queryByTestId('right-session-exec-bar')).toBeNull();

    fireEvent.click(screen.getByTestId('right-session-retry-btn'));
    expect(onRetry).toHaveBeenNthCalledWith(1, { forceFreshSession: false });

    fireEvent.click(screen.getByTestId('right-session-fresh-retry-btn'));
    expect(onRetry).toHaveBeenNthCalledWith(2, { forceFreshSession: true });

    fireEvent.click(screen.getByTestId('right-session-fallback-btn'));
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('TaskChatPanel shows primary execution session with 0 messages, wires right-session controls, and resets state across taskId switch', async () => {
    const taskA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const taskB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    const convA = '6223582c-1111-4111-8111-aaaaaaaaaaaa';
    const convB = '99887766-2222-4222-8222-bbbbbbbbbbbb';
    const startedRecently = new Date(Date.now() - 18_000).toISOString();

    const jobA1 = makeJob({
      id: '11111111-1111-4111-8111-111111111101',
      kind: 'task_step',
      taskId: taskA,
      taskTitle: '任务 A',
      stepId: 'step-a1',
      stepTitle: '任务A核对商品',
      conversationId: convA,
      status: 'running',
      startedAt: startedRecently,
      createdAt: startedRecently,
      finishedAt: '',
      agentTrace: [
        { seq: 1, kind: 'status', title: '进展', text: '任务A正在扫描在架商品', at: startedRecently },
      ],
    });
    const jobA2 = makeJob({
      id: '11111111-1111-4111-8111-111111111102',
      kind: 'task_understand',
      taskId: taskA,
      taskTitle: '任务 A',
      stepId: '',
      stepTitle: '',
      conversationId: convA,
      status: 'done',
      agentTrace: [
        { seq: 1, kind: 'reply', title: '理解结论', text: '任务A理解完成', at: startedRecently },
      ],
    });
    const jobB = makeJob({
      id: '22222222-2222-4222-8222-222222222201',
      kind: 'task_step',
      taskId: taskB,
      taskTitle: '任务 B',
      stepId: 'step-b1',
      stepTitle: '任务B撰写朋友圈',
      conversationId: convB,
      status: 'failed',
      error: '任务B本步连接中断',
      agentTrace: [
        { seq: 1, kind: 'status', title: '进展', text: '任务B草稿准备中', at: startedRecently },
      ],
    });

    const cancelMock = vi.fn().mockResolvedValue({ ok: true });
    const dispatchStepMock = vi.fn().mockResolvedValue({ job: { ...jobB, status: 'queued' } });
    const bridgeStatePayload = {
      supported: true,
      devices: [],
      jobs: [jobA1, jobA2, jobB],
      primaryEngine: {
        ...DEFAULT_PRIMARY_ENGINE,
        mode: 'device' as const,
        deviceId: jobA1.deviceId,
        deviceName: '本机 Mac',
        agentId: 'agy-app',
        model: 'gemini-4-neon-xhigh',
        strictNoFallback: true,
      },
    };
    serverFnHandlers.set(getBridgeStateFn, vi.fn().mockResolvedValue(bridgeStatePayload));
    serverFnHandlers.set(getTaskChat, vi.fn().mockResolvedValue({ messages: [] }));
    serverFnHandlers.set(getTaskRemarks, vi.fn().mockResolvedValue({ remarks: [] }));
    serverFnHandlers.set(cancelBridgeJobFn, cancelMock);
    serverFnHandlers.set(dispatchTaskStepFn, dispatchStepMock);

    // Ensure ChatSide portals inline into #chat-side-slot in jsdom
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const runStepNow = vi.fn().mockResolvedValue(undefined);
    const runUnderstandNow = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn().mockResolvedValue(undefined);

    const mockWb = {
      userId: 'owner-1',
      demoMode: false,
      busy: false,
      mask: (s: string) => s,
      materials: [],
      playbooks: [],
      memories: [],
      tasks: [
        { id: taskA, title: '任务 A', revision: 3 },
        { id: taskB, title: '任务 B', revision: 7 },
      ],
      task: initialTask('测试任务'),
      ai: { active: false, status: '', text: '', trace: [] },
      addFile: vi.fn(),
      refresh,
      runStepNow,
      runUnderstandNow,
      syncChatSessions: vi.fn(),
      act: vi.fn().mockResolvedValue(true),
      primaryEngine: bridgeStatePayload.primaryEngine,
      kb: {
        chatSessions: [],
        sessionAnchors: [],
        bridge: {
          devices: [],
          jobs: [jobA1, jobA2, jobB],
          primaryEngine: bridgeStatePayload.primaryEngine,
        },
      },
    } as unknown as Ctx;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const renderPanel = (tid: string, title: string, stepId: string) => (
      <QueryClientProvider client={queryClient}>
        <WorkbenchContext.Provider value={mockWb}>
          <div id={CHAT_SLOT_ID} />
          <TaskChatPanel
            taskId={tid}
            taskTitle={title}
            currentStepId={stepId}
            progress="第 1 步"
            steps={<div>steps</div>}
            open={true}
            onOpenChange={vi.fn()}
            attach={vi.fn().mockResolvedValue(true)}
            canChat={true}
          />
        </WorkbenchContext.Provider>
      </QueryClientProvider>
    );

    try {
      const { rerender } = render(renderPanel(taskA, '任务 A', 'step-a1'));

      // 1. Task A renders right-session-exec-bar with live elapsed timer and convA (never convB)
      await waitFor(() => {
        expect(screen.getByTestId('right-session-exec-bar')).toBeTruthy();
      });
      const execBarA = screen.getByTestId('right-session-exec-bar');
      expect(execBarA.textContent).toContain('正在执行 · 任务A核对商品');
      expect(execBarA.textContent).toMatch(/已运行 \d+s/);
      expect(execBarA.textContent).toContain('会话 6223582c');
      expect(execBarA.textContent).not.toContain('99887766');

      // 2. Session dropdown lists Task A's primary execution session with 「主执行」 badge even with 0 chat messages
      fireEvent.click(screen.getByTestId('chat-history-btn'));
      const sessionsPopA = screen.getByTestId('chat-sessions');
      expect(sessionsPopA.textContent).toContain('本任务执行会话 · 6223582c');
      expect(within(sessionsPopA).getByTestId('chat-session-exec-badge').textContent).toBe('主执行');

      // 3. Clicking 「中止」 calls cancelBridgeJobFn({ data: { id: jobA1.id } }) without fallback
      fireEvent.click(screen.getByTestId('right-session-cancel-btn'));
      await waitFor(() => {
        expect(cancelMock).toHaveBeenCalledWith({ data: { id: jobA1.id } });
      });
      expect(runStepNow).not.toHaveBeenCalled();

      // 4. Clicking 「仅这次改用内置 DeepSeek」 cancels with forFallback:true and calls runStepNow({ allowBuiltinFallback: true })
      fireEvent.click(screen.getByTestId('right-session-fallback-btn'));
      await waitFor(() => {
        expect(cancelMock).toHaveBeenCalledWith({ data: { id: jobA1.id, forFallback: true } });
        expect(runStepNow).toHaveBeenCalledWith({ allowBuiltinFallback: true });
      });

      // 5. Switch to clean new session on Task A -> hides execution canvas
      fireEvent.click(screen.getByTestId('chat-new-session'));
      expect(screen.queryByTestId('agent-canvas-bar')).toBeNull();

      // 6. Switch taskId from Task A -> Task B: sessionId & filter reset IMMEDIATELY, showing Task B's execution canvas & session
      rerender(renderPanel(taskB, '任务 B', 'step-b1'));

      await waitFor(() => {
        expect(screen.getByTestId('right-session-error-bar')).toBeTruthy();
      });
      const errorBarB = screen.getByTestId('right-session-error-bar');
      expect(errorBarB.textContent).toContain('任务B本步连接中断');
      expect(screen.getByTestId('agent-canvas-bar').textContent).toContain('99887766');
      expect(screen.getByTestId('agent-canvas-bar').textContent).not.toContain('6223582c');

      // Session dropdown on Task B lists Task B's primary execution session (zero Task A bleed)
      fireEvent.click(screen.getByTestId('chat-history-btn'));
      const sessionsPopB = screen.getByTestId('chat-sessions');
      expect(sessionsPopB.textContent).toContain('本任务执行会话 · 99887766');
      expect(sessionsPopB.textContent).not.toContain('6223582c');

      // Clicking 「新开会话重跑」 dispatches Task B with forceFreshSession: true and Task B's revision (7)
      fireEvent.click(screen.getByTestId('right-session-fresh-retry-btn'));
      await waitFor(() => {
        expect(dispatchStepMock).toHaveBeenCalledWith({
          data: expect.objectContaining({
            taskId: taskB,
            revision: 7,
            deviceId: jobB.deviceId,
            agentId: jobB.agentId,
            forceFreshSession: true,
          }),
        });
      });
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
