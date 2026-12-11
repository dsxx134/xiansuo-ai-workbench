// 任务页与对齐理解页共用的右侧 AI 对话栏：
// - 统一使用 ChatPanel + ChatSide（宽屏贴顶到底，窄屏右侧滑出 + 底部唤起条）
// - 输入框上沿采用「级联逻辑层次」吸附卡：步骤和 SOP → 资料和已决定 → 意见与调优（补充意见上游 → 调优建议下游）+ 预发消息
// - 轮到人工处理时，在吸附层上方弹出与对话栏同宽的气泡页（bubble）
// - AI 回复可附带页面操作提案（回到上一步 / 重做当前步 / 带进后续步骤 / 修改步骤要求）或跨板块专门会话流转提案（去 SOP / 知识库 / 任务清单），均需机主点击确认才生效
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { ArrowDown, ArrowRight, Check, ChevronDown, ChevronLeft, Loader2, MessageSquareText, RotateCcw, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { AgentCanvasTopBar, AgentChatCanvasList } from './AgentChatCanvas';
import { ChatPanel, ChatSide, type PanelMessage, type Sending, type StackCard } from './ChatPanel';
import { shortRuntimeAgentName } from './ChatRuntimePicker';
import { TuningCard } from './TuningCard';
import { useBridgeStream } from '@/hooks/use-bridge-stream';
import { useChatTransport, type ChatRuntimeOverride } from '@/hooks/use-chat-transport';
import { buildUnifiedChatCanvas, stepLabelForBridgeJob } from '@/lib/agent-stream';
import { cancelBridgeJobFn, dispatchTaskStepFn, dispatchTaskUnderstandFn } from '@/lib/bridge.functions';
import {
  EXECUTION_SESSION_ID,
  LEGACY_SESSION_ID,
  NEW_SESSION_ID,
  messagesForTaskScope,
  sessionsForTaskScope,
  taskScope,
  type ChatSessionRecord,
  type TaskExecutionSessionMeta,
} from '@/lib/chat-sessions';
import {
  formatEngineModelLabel,
  isPrimaryDeviceEngine,
  isStrictAntigravityLock,
  mappedAgentJobsForTask,
  primaryEngineBadgeLabel,
  resolveTaskExecutionConversation,
} from '@/lib/device-bridge';
import { draftId } from '@/lib/drafts';
import { KIND_LABEL as REMARK_KIND_LABEL } from '@/lib/remark-graph';
import { getTaskChat, getTaskRemarks } from '@/lib/tuning.functions';
import { tuningOfTask } from '@/lib/tuning';
import { useDraft } from '@/hooks/use-draft';
import type { ImageRef } from '@/lib/workbench-engine';
import { useWorkbench } from '@/lib/workbench-store';

export interface TaskChatProposal {
  type: 'back' | 'redo' | 'attach' | 'edit_step' | 'handoff_sop' | 'handoff_knowledge' | 'handoff_tasks';
  summary: string;
  note: string;
  stepTitle: string;
}

interface LocalMsg {
  id: string;
  taskId?: string;
  role: 'me' | 'ai';
  text: string;
  created_at: string;
  opinion?: boolean;
  proposal?: TaskChatProposal;
}

const STARTERS = ['回到上一步重新来', '把这条要求带进后面步骤', '帮我去改一下这套 SOP'];

export function TaskChatPanel({
  taskId, taskTitle, currentStepId, progress, steps, contextCard, contextSummary, openCard, onOpenCard,
  bubble, open, onOpenChange, attach, attachOnly = false, follow = false, canChat,
}: {
  taskId: string; taskTitle: string; currentStepId?: string | undefined; progress: string; steps: ReactNode;
  contextCard?: ReactNode; contextSummary?: string;
  openCard?: string | null; onOpenCard?: (k: string | null) => void;
  bubble?: ReactNode;
  open: boolean; onOpenChange: (v: boolean) => void;
  attach: (text: string, ids: string[], images: ImageRef[]) => Promise<boolean>;
  attachOnly?: boolean; follow?: boolean; canChat: boolean;
}) {
  const wb = useWorkbench();
  const navigate = useNavigate();
  const t = wb.task;
  const scope = taskScope(taskId);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [filterJobId, setFilterJobId] = useState<string | null>(null);
  const [fresh, setFresh] = useState<LocalMsg[]>([]);
  const [dismissedProposals, setDismissedProposals] = useState<Set<string>>(new Set());
  const [executingId, setExecutingId] = useState('');
  const qc = useQueryClient();
  const primaryEngine = wb.kb?.bridge?.primaryEngine ?? wb.primaryEngine;
  const primaryTakeover = isPrimaryDeviceEngine(primaryEngine);
  const [runtimeOverride, setRuntimeOverride] = useState<ChatRuntimeOverride | null>(null);
  const [remoteProposals, setRemoteProposals] = useState<Record<string, TaskChatProposal>>({});
  const [cancellingStep, setCancellingStep] = useState(false);
  const [retryingStep, setRetryingStep] = useState(false);

  // 切换任务时立刻清空全部局部会话/筛选/暂态，严格杜绝跨任务上下文残留
  useEffect(() => {
    setSessionId(null);
    setFilterJobId(null);
    setFresh([]);
    setDismissedProposals(new Set());
    setRemoteProposals({});
    setRuntimeOverride(null);
    setCancellingStep(false);
    setRetryingStep(false);
  }, [taskId]);

  const [draft, setDraftState] = useDraft(draftId(taskId, 'chat'), { text: '', materialIds: [] as string[], images: [] as ImageRef[] });
  const setDraft = (patch: Partial<Sending>) => setDraftState({ ...patch });

  const loadChat = useServerFn(getTaskChat);
  const loadRemarks = useServerFn(getTaskRemarks);
  const cancelJobFn = useServerFn(cancelBridgeJobFn);
  const dispatchUnderstandFn = useServerFn(dispatchTaskUnderstandFn);
  const dispatchStepFn = useServerFn(dispatchTaskStepFn);
  const past = useQuery({
    queryKey: ['task-chat', taskId],
    queryFn: () => loadChat({ data: { taskId } }),
    enabled: canChat,
    staleTime: 15_000,
  });
  const remarksQ = useQuery({
    queryKey: ['task-remarks', taskId, t.seq, (wb.memories ?? []).length],
    queryFn: () => loadRemarks({ data: { taskId } }),
    enabled: canChat,
    staleTime: 15_000,
  });

  // 合并服务端历史消息和本次新发消息（按 id 去重，严格限定当前 taskId）
  const pastMsgs: LocalMsg[] = (past.data?.messages ?? []).map((m) => ({
    id: m.id,
    taskId,
    role: m.role,
    text: m.text,
    created_at: m.created_at ?? '',
    ...(remoteProposals[m.id] ? { proposal: remoteProposals[m.id] } : {}),
  }));
  const seenIds = new Set(pastMsgs.map((m) => m.id));
  const allMsgs = [...pastMsgs, ...fresh.filter((m) => (!m.taskId || m.taskId === taskId) && !seenIds.has(m.id))];

  const chatSessions = wb.kb?.chatSessions ?? [];
  const sessionAnchors = wb.kb?.sessionAnchors ?? [];
  const prelimSessionId =
    sessionId &&
    sessionId !== NEW_SESSION_ID &&
    sessionId !== LEGACY_SESSION_ID &&
    sessionId !== EXECUTION_SESSION_ID
      ? sessionId
      : undefined;

  const transport = useChatTransport({
    scope,
    userId: wb.userId,
    sessionId: prelimSessionId,
    ignoreActiveBridge: sessionId === NEW_SESSION_ID,
    primaryTakeover,
    bridgeRunningLabel: 'Antigravity 正在处理这件事…',
    onBridgeComplete: (j) => {
      const msgId = j.replyPayload?.messageIds?.[0];
      const tp = j.replyPayload?.taskProposal;
      if (msgId && tp) {
        setRemoteProposals((prev) => ({ ...prev, [msgId]: tp as TaskChatProposal }));
      }
      void qc.invalidateQueries({ queryKey: ['task-chat', taskId] });
      void qc.invalidateQueries({ queryKey: ['task-remarks', taskId] });
      void wb.refresh();
    },
    onBridgeError: (j) => {
      toast.error(j.error || 'Antigravity 对话失败，可在输入框左下角切换运行环境重试');
    },
  });

  const liveJobs =
    transport.takeover.bridge && Array.isArray(transport.takeover.bridge.jobs)
      ? transport.takeover.jobs
      : transport.takeover.jobs.length > 0
        ? transport.takeover.jobs
        : (wb.kb?.bridge?.jobs ?? []);

  const mappedAgent = useMemo(
    () => mappedAgentJobsForTask(liveJobs, taskId, currentStepId),
    [liveJobs, taskId, currentStepId],
  );

  const resolvedExec = useMemo(
    () =>
      resolveTaskExecutionConversation(liveJobs, chatSessions, taskId, {
        anchors: sessionAnchors,
      }),
    [liveJobs, chatSessions, taskId, sessionAnchors],
  );

  const executionMeta: TaskExecutionSessionMeta | null = useMemo(() => {
    const primary = mappedAgent.primary;
    if (!primary && !resolvedExec.conversationId) return null;
    const primaryConv =
      primary?.conversationId &&
      primary.conversationId !== taskId &&
      primary.conversationId !== primary.id
        ? primary.conversationId.trim()
        : '';
    const conversationId = primaryConv || resolvedExec.conversationId;
    const deviceId = primary?.deviceId?.trim() || resolvedExec.deviceId || undefined;
    const at =
      primary?.finishedAt ||
      primary?.startedAt ||
      primary?.createdAt ||
      new Date().toISOString();
    return {
      ...(conversationId ? { conversationId } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(primary ? { status: primary.status } : {}),
      at,
      ...(primary ? { stepTitle: stepLabelForBridgeJob(primary) } : {}),
      turnCount: mappedAgent.jobs.length,
    };
  }, [mappedAgent.primary, mappedAgent.jobs.length, resolvedExec.conversationId, resolvedExec.deviceId, taskId]);

  const sessionList = sessionsForTaskScope(chatSessions, allMsgs, scope, executionMeta);
  const {
    resolvedId,
    messages: sessionMsgs,
    isExecutionView,
  } = messagesForTaskScope(chatSessions, allMsgs, scope, sessionId, executionMeta);
  const realSessionId =
    resolvedId &&
    resolvedId !== NEW_SESSION_ID &&
    resolvedId !== LEGACY_SESSION_ID &&
    resolvedId !== EXECUTION_SESSION_ID
      ? resolvedId
      : undefined;

  const runProposal = async (msgId: string, p: TaskChatProposal) => {
    setExecutingId(msgId);
    try {
      if (p.type === 'back') {
        const ok = await wb.act({ type: 'back' });
        if (ok) { toast.success('已回到上一步'); setDismissedProposals((s) => new Set(s).add(msgId)); }
      } else if (p.type === 'redo') {
        const doing = t.steps.find((s) => s.status === 'doing');
        if (!doing) { toast.error('当前没有可重做的步骤'); return; }
        const ok = await wb.act({ type: 'redo', stepId: doing.id, note: p.note });
        if (ok) { toast.success(`已按要求重做「${doing.title}」`); setDismissedProposals((s) => new Set(s).add(msgId)); }
      } else if (p.type === 'attach') {
        const ok = await wb.act({ type: 'attach', ids: [], note: p.note });
        if (ok) { toast.success('已带进这件事后面的步骤'); setDismissedProposals((s) => new Set(s).add(msgId)); }
      } else if (p.type === 'edit_step') {
        const target = t.steps.find((s) => p.stepTitle && (s.title === p.stepTitle || s.title.includes(p.stepTitle) || p.stepTitle.includes(s.title))) ?? t.steps[0];
        if (!target || t.status !== 'confirming') { toast.error('目前只能在「对齐理解」阶段直接改步骤要求，或者去业务 SOP 页调整'); return; }
        const ok = await wb.act({ type: 'step', stepId: target.id, patch: { detail: `${target.detail ? `${target.detail}\n` : ''}${p.note}`.slice(0, 2000) } });
        if (ok) { toast.success(`已更新「${target.title}」的要求`); setDismissedProposals((s) => new Set(s).add(msgId)); }
      } else if (p.type === 'handoff_sop') {
        wb.setReturnTo({ taskId, label: taskTitle || '这件事', confirm: t.status === 'confirming' });
        wb.setChatHandoff({
          target: 'sop',
          title: `改进 SOP：${taskTitle || '任务流转'}`,
          prompt: `从任务「${taskTitle}」流转过来，想优化${t.playbookTitle ? `「${t.playbookTitle}」` : ''}这套 SOP：${p.note}`,
          taskId,
          playbookId: t.playbookId,
        });
        setDismissedProposals((s) => new Set(s).add(msgId));
        void navigate({ to: '/playbooks' });
      } else if (p.type === 'handoff_knowledge') {
        wb.setReturnTo({ taskId, label: taskTitle || '这件事', confirm: t.status === 'confirming' });
        wb.setChatHandoff({
          target: 'knowledge',
          title: `整理资料：${taskTitle || '任务流转'}`,
          prompt: `从任务「${taskTitle}」流转过来，想处理知识库资料：${p.note}`,
          taskId,
        });
        setDismissedProposals((s) => new Set(s).add(msgId));
        void navigate({ to: '/materials', search: { tab: 'files' } });
      } else if (p.type === 'handoff_tasks') {
        wb.setReturnTo({ taskId, label: taskTitle || '这件事', confirm: t.status === 'confirming' });
        wb.setChatHandoff({
          target: 'tasks',
          title: `任务安排：${taskTitle || '任务流转'}`,
          prompt: `从任务「${taskTitle}」流转过来：${p.note}`,
          taskId,
        });
        setDismissedProposals((s) => new Set(s).add(msgId));
        void navigate({ to: '/tasks' });
      }
    } finally {
      setExecutingId('');
    }
  };

  const proposalLabel = (p: TaskChatProposal) => {
    switch (p.type) {
      case 'back': return '确认：回到上一步';
      case 'redo': return '确认：按要求重做当前步';
      case 'attach': return '确认：带进后续步骤';
      case 'edit_step': return `确认：修改「${p.stepTitle || '这一步'}」要求`;
      case 'handoff_sop': return '去业务 SOP 专门会话继续';
      case 'handoff_knowledge': return '去知识库专门会话继续';
      case 'handoff_tasks': return '去任务清单专门会话继续';
    }
  };

  const send = async (payload: Sending, opts?: { forceBuiltin?: boolean }) => {
    const text = payload.text.trim();
    const hasAttach = payload.materialIds.length > 0 || payload.images.length > 0;
    const effectiveRuntime = payload.runtime ?? runtimeOverride;
    const useBuiltin =
      Boolean(opts?.forceBuiltin) ||
      effectiveRuntime?.mode === 'builtin' ||
      (!effectiveRuntime && !primaryTakeover);
    if ((!text && !hasAttach) || transport.sseBusy || (!useBuiltin && !!transport.takeover.activeJob) || !canChat) return;

    const targetSessionId = realSessionId;
    const nowIso = new Date().toISOString();

    if (hasAttach && attachOnly) {
      setDraftState({ text: '', materialIds: [], images: [] });
      const ok = await attach(text, payload.materialIds, payload.images);
      if (ok) {
        setFresh((x) => [
          ...x,
          { id: `u-${Date.now()}`, taskId, role: 'me', text: [text, payload.materialIds.length ? `（引用了 ${payload.materialIds.length} 份资料）` : '', payload.images.length ? `（附了 ${payload.images.length} 张图）` : ''].filter(Boolean).join(' '), created_at: nowIso },
          { id: `a-${Date.now() + 1}`, taskId, role: 'ai', text: '收到，正在按你补充的重新理解。', created_at: nowIso },
        ]);
      }
      return;
    }

    if (hasAttach && !text) {
      setDraftState({ text: '', materialIds: [], images: [] });
      const ok = await attach('', payload.materialIds, payload.images);
      if (ok) {
        setFresh((x) => [
          ...x,
          { id: `u-${Date.now()}`, taskId, role: 'me', text: [payload.materialIds.length ? `（引用了 ${payload.materialIds.length} 份资料）` : '', payload.images.length ? `（附了 ${payload.images.length} 张图）` : ''].filter(Boolean).join(' '), created_at: nowIso },
          { id: `a-${Date.now() + 1}`, taskId, role: 'ai', text: '收到，已经带进这件事，后面的步骤会用上。', created_at: nowIso },
        ]);
      }
      return;
    }

    const displayUser = [text, payload.materialIds.length ? `（引用了 ${payload.materialIds.length} 份资料）` : '', payload.images.length ? `（附了 ${payload.images.length} 张图）` : ''].filter(Boolean).join(' ');
    setDraftState({ text: '', materialIds: [], images: [] });

    if (!useBuiltin) {
      transport.setSsePending(displayUser);
      transport.setSseStatus('正在转交 Antigravity…');
      try {
        const res = await transport.takeover.dispatchChat({
          surface: 'tasks',
          scope,
          message: text,
          taskId,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          isExplicitNewChat: resolvedId === NEW_SESSION_ID,
          ...(payload.materialIds.length ? { materialIds: payload.materialIds } : {}),
          ...(payload.images.length ? { images: payload.images } : {}),
          ...(effectiveRuntime?.mode === 'device' && effectiveRuntime.deviceId ? { deviceId: effectiveRuntime.deviceId } : {}),
          ...(effectiveRuntime?.mode === 'device' && effectiveRuntime.agentId ? { agentId: effectiveRuntime.agentId } : {}),
          ...(effectiveRuntime?.mode === 'device' && effectiveRuntime.model ? { model: effectiveRuntime.model } : {}),
        });
        wb.syncChatSessions(res.chatSessions);
        setSessionId(res.sessionId);
        setFresh((x) => [...x, { id: res.userMessage.id, taskId, role: 'me', text: res.userMessage.content, created_at: res.userMessage.created_at }]);
        await qc.invalidateQueries({ queryKey: ['task-chat', taskId] });
      } catch (e) {
        const msg = e instanceof Error ? e.message : '转交 Antigravity 失败';
        toast.error(msg);
        setDraftState({ text, materialIds: payload.materialIds, images: payload.images });
      } finally {
        transport.setSseStatus('');
        transport.setSsePending('');
      }
      return;
    }

    const res = await transport.runSse<{
      reply?: string; kind?: string; created?: unknown[]; proposal?: TaskChatProposal;
      sessionId?: string; chatSessions?: ChatSessionRecord[]; savedMessages?: LocalMsg[];
    }>(
      '/api/tune',
      {
        mode: 'say',
        taskId,
        message: text,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        ...(payload.materialIds.length ? { materialIds: payload.materialIds } : {}),
        ...(payload.images.length ? { images: payload.images } : {}),
        ...(opts?.forceBuiltin || effectiveRuntime?.mode === 'builtin' ? { allowBuiltinFallback: true } : {}),
      },
      { pendingLabel: displayUser, initialStatus: '正在想…' },
    );

    if (!res.ok) {
      if (!res.aborted) {
        const msg = res.error instanceof Error ? res.error.message : 'AI 这次没有完成';
        toast.error(msg);
        setDraftState({ text, materialIds: payload.materialIds, images: payload.images });
      }
      return;
    }

    const r = res.data;
    if (r.chatSessions) wb.syncChatSessions(r.chatSessions);
    if (r.sessionId) setSessionId(r.sessionId);

    const aiText = r.reply || (r.proposal ? `我准备好了方案：${r.proposal.summary}，点下面按钮确认后执行。` : r.created?.length ? '记下了，在下方「意见与调优」里等你确认。' : '这句和已经记下的规则是一个意思，没有重复记。');
    const uMsg: LocalMsg = {
      ...(r.savedMessages?.[0] ?? { id: `u-${Date.now()}`, role: 'me' as const, text: displayUser, created_at: nowIso }),
      taskId,
    };
    const aMsg: LocalMsg = {
      ...(r.savedMessages?.[1] ?? { id: `a-${Date.now() + 1}`, role: 'ai' as const, text: aiText, created_at: nowIso }),
      taskId,
      opinion: r.kind !== 'question' && !r.proposal,
      ...(r.proposal ? { proposal: r.proposal } : {}),
    };
    setFresh((x) => [...x, uMsg, aMsg]);
    await wb.refresh();
  };

  // 组织成 ChatPanel 需要的消息数组，附带「提案确认卡」和「带进后续步骤」快捷操作
  const panelMessages: PanelMessage[] = sessionMsgs.map((m, idx) => {
    const prevUser = idx > 0 && sessionMsgs[idx - 1]?.role === 'me' ? sessionMsgs[idx - 1]?.text : '';
    const showProposal = m.role === 'ai' && m.proposal && !dismissedProposals.has(m.id);
    return {
      id: m.id,
      role: m.role === 'me' ? 'user' : 'ai',
      text: m.text,
      extra: (
        <>
          {showProposal && m.proposal && (
            <div className="mt-2 rounded-xl border border-attention/50 bg-card p-2.5 text-xs text-foreground" data-testid="task-chat-proposal">
              <p className="font-medium text-attention-foreground">{m.proposal.summary}</p>
              {m.proposal.note && m.proposal.note !== m.proposal.summary && <p className="mt-1 line-clamp-3 text-muted-foreground">{wb.mask(m.proposal.note)}</p>}
              <div className="mt-2 flex flex-wrap gap-1.5">
                <Button size="sm" className="h-7 text-xs" disabled={wb.busy || executingId === m.id} onClick={() => void runProposal(m.id, m.proposal!)}>
                  {m.proposal.type === 'back' ? <ChevronLeft className="size-3.5" />
                    : m.proposal.type === 'redo' ? <RotateCcw className="size-3.5" />
                    : m.proposal.type.startsWith('handoff_') ? <ArrowRight className="size-3.5" />
                    : <Check className="size-3.5" />}
                  {proposalLabel(m.proposal)}
                </Button>
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setDismissedProposals((s) => new Set(s).add(m.id))}><X className="size-3" />不用了</Button>
              </div>
            </div>
          )}
          {m.role === 'ai' && m.opinion && follow && prevUser && (
            <button type="button" disabled={wb.busy || wb.ai.active} onClick={() => void wb.act({ type: 'attach', ids: [], note: prevUser }).then((ok) => { if (ok) toast.success('已带进这件事后面的步骤'); })} className="mt-1.5 block text-xs font-medium text-primary underline-offset-4 hover:underline disabled:opacity-50">这件事后面的步骤也照这句做</button>
          )}
        </>
      ),
    };
  });

  // 吸附层（级联逻辑层次，非平铺）：
  // 1. 步骤和 SOP（主锚点，最贴近流程骨架）
  // 2. 资料和已决定（支撑本步执行的事实与历史拍板）
  // 3. 意见与调优（上游：机主补充意见 → 下游：由此提炼的调优建议）
  const taskTunings = tuningOfTask(wb.memories ?? [], taskId);
  const pendingTunings = taskTunings.filter((m) => m.status === 'pending').length;
  const remarks = remarksQ.data?.remarks ?? [];

  const stack: StackCard[] = [
    {
      key: 'steps',
      label: '步骤和 SOP',
      summary: progress,
      buttonTestId: 'steps-toggle',
      content: steps,
    },
    ...(contextCard ? [{
      key: 'context',
      label: '资料和已决定',
      summary: contextSummary || '挂载资料与已确认记录',
      buttonTestId: 'context-toggle',
      content: contextCard,
    }] : []),
    ...(canChat ? [{
      key: 'tuning',
      label: '意见与调优',
      summary: pendingTunings > 0
        ? `${pendingTunings} 条调优待确认 · ${remarks.length} 条原话`
        : remarks.length > 0
          ? `${remarks.length} 条补充原话 · 可沉淀成规则`
          : '记录补充意见并沉淀成规则',
      tone: pendingTunings > 0 ? 'attention' as const : undefined,
      buttonTestId: 'tuning-toggle',
      content: (
        <div className="space-y-3" data-testid="stack-tuning-hierarchy">
          {/* 上游：机主说过的话（补充意见） */}
          <div className="rounded-xl border border-border/70 bg-muted/40 p-2.5">
            <p className="text-[11px] font-medium text-muted-foreground">① 我在这件事里说过的话（{remarks.length} 条）</p>
            {!remarks.length ? (
              <p className="mt-1 text-xs text-muted-foreground">回答问题、重做意见或补充说明都会自动留在这里。</p>
            ) : (
              <ul className="mt-1.5 max-h-32 space-y-1.5 overflow-y-auto text-xs">
                {remarks.slice(0, 12).map((r) => (
                  <li key={r.id} className="rounded-lg bg-card px-2 py-1.5">
                    <span className="text-[10px] text-muted-foreground">{r.stepTitle || '整件事'} · {REMARK_KIND_LABEL[r.kind as keyof typeof REMARK_KIND_LABEL] ?? r.kind}</span>
                    {r.asked && <p className="truncate text-[11px] text-muted-foreground">问：{wb.mask(r.asked)}</p>}
                    <p className="mt-0.5 whitespace-pre-wrap text-foreground">{wb.mask(r.said)}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {/* 下游：从上面原话里提炼出的调优建议 */}
          <div>
            <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">② 沉淀成长期规则（确认后生效）</p>
            <TuningCard taskId={taskId} taskLabel={taskTitle || '这件事'} compact />
          </div>
        </div>
      ),
    }] : []),
  ];

  useBridgeStream({
    taskId,
    userId: wb.userId,
    enabled: canChat && (primaryTakeover || runtimeOverride?.mode === 'device' || mappedAgent.jobs.length > 0),
    onRunFinished: () => {
      void qc.invalidateQueries({ queryKey: ['task-chat', taskId] });
      void qc.invalidateQueries({ queryKey: ['task-remarks', taskId] });
      void wb.refresh();
    },
  });

  const engineHint = useMemo(() => {
    if (runtimeOverride?.mode === 'builtin') {
      return '内置 DeepSeek（本轮）';
    }
    if (runtimeOverride?.mode === 'device') {
      const matchedDev = transport.takeover.devices.find((d) => d.id === runtimeOverride.deviceId);
      const runtimeLabel = shortRuntimeAgentName(runtimeOverride.agentId);
      const modelLabel = formatEngineModelLabel(runtimeOverride.model || primaryEngine.model);
      const devName = matchedDev?.name || primaryEngine.deviceName;
      return `${runtimeLabel} · ${modelLabel}${devName ? ` · ${devName}` : ''}`;
    }
    if (mappedAgent.primary) {
      const pj = mappedAgent.primary;
      const runtimeLabel = shortRuntimeAgentName(pj.agentId, pj.agentLabel);
      const modelLabel = formatEngineModelLabel(pj.model || primaryEngine.model);
      const devName = pj.deviceName || primaryEngine.deviceName;
      return `${runtimeLabel} · ${modelLabel}${devName ? ` · ${devName}` : ''}`;
    }
    const baseBadge = primaryEngineBadgeLabel(primaryEngine);
    return primaryEngine.mode === 'device' && primaryEngine.deviceName
      ? `${baseBadge} · ${primaryEngine.deviceName}`
      : baseBadge;
  }, [runtimeOverride, transport.takeover.devices, mappedAgent.primary, primaryEngine]);

  useEffect(() => {
    if (filterJobId && !mappedAgent.jobs.some((j) => j.id === filterJobId)) {
      setFilterJobId(null);
    }
  }, [filterJobId, mappedAgent.jobs]);

  const activeExecJob =
    (filterJobId ? mappedAgent.jobs.find((j) => j.id === filterJobId) : null) ?? mappedAgent.primary;

  // 轻量 1 秒计时器：仅在当前步骤作业处于 queued / running 时按 startedAt || createdAt 计时，空闲或卸载立即清理
  const execAnchorMs = useMemo(() => {
    if (!activeExecJob || (activeExecJob.status !== 'queued' && activeExecJob.status !== 'running')) {
      return null;
    }
    const raw = activeExecJob.startedAt || activeExecJob.createdAt;
    const parsed = raw ? Date.parse(raw) : NaN;
    return Number.isFinite(parsed) ? parsed : Date.now();
  }, [activeExecJob?.id, activeExecJob?.status, activeExecJob?.startedAt, activeExecJob?.createdAt]);

  const [execElapsedSec, setExecElapsedSec] = useState<number>(() =>
    execAnchorMs === null ? 0 : Math.max(0, Math.floor((Date.now() - execAnchorMs) / 1000)),
  );

  useEffect(() => {
    if (execAnchorMs === null) {
      setExecElapsedSec(0);
      return;
    }
    const update = () => {
      setExecElapsedSec(Math.max(0, Math.floor((Date.now() - execAnchorMs) / 1000)));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [execAnchorMs]);

  const handleCancelActiveStep = async () => {
    if (!activeExecJob || cancellingStep) return;
    if (activeExecJob.status !== 'queued' && activeExecJob.status !== 'running') return;
    setCancellingStep(true);
    try {
      await cancelJobFn({ data: { id: activeExecJob.id } });
      await qc.invalidateQueries({ queryKey: ['bridge-state'] });
      await transport.takeover.refetch();
      await wb.refresh();
      toast.success('已中止当前步骤执行');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '中止当前步骤失败');
    } finally {
      setCancellingStep(false);
    }
  };

  // 仅在机主显式点击右侧控制栏「仅这次改用内置 DeepSeek」时放行单次内置回退，绝不自动降级
  const handleFallbackBuiltinStep = async () => {
    if (!activeExecJob || cancellingStep || retryingStep) return;
    if (activeExecJob.kind !== 'task_understand' && activeExecJob.kind !== 'task_step') return;
    setCancellingStep(true);
    try {
      if (activeExecJob.status === 'queued' || activeExecJob.status === 'running') {
        await cancelJobFn({ data: { id: activeExecJob.id, forFallback: true } });
        await qc.invalidateQueries({ queryKey: ['bridge-state'] });
        await transport.takeover.refetch();
        await wb.refresh();
        await new Promise((r) => setTimeout(r, 0));
      }
      if (activeExecJob.kind === 'task_understand') {
        await wb.runUnderstandNow({ allowBuiltinFallback: true });
      } else {
        await wb.runStepNow({ allowBuiltinFallback: true });
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '切换内置 DeepSeek 执行失败');
    } finally {
      setCancellingStep(false);
    }
  };

  const handleRetryActiveStep = async (opts?: { forceFreshSession?: boolean }) => {
    if (!activeExecJob || retryingStep || cancellingStep) return;
    if (activeExecJob.kind !== 'task_understand' && activeExecJob.kind !== 'task_step') return;
    const taskRev = (wb.tasks ?? []).find((x) => x.id === taskId)?.revision ?? 0;
    const forceFresh = Boolean(opts?.forceFreshSession);
    const targetDeviceId =
      activeExecJob.deviceId ||
      primaryEngine.deviceId ||
      transport.takeover.devices.find((d) => d.online)?.id ||
      transport.takeover.devices[0]?.id ||
      '';
    const targetAgentId = activeExecJob.agentId || primaryEngine.agentId || 'agy-app';
    const targetModel = activeExecJob.model || primaryEngine.model || undefined;
    setRetryingStep(true);
    try {
      if (activeExecJob.kind === 'task_understand') {
        await dispatchUnderstandFn({
          data: {
            taskId,
            revision: taskRev,
            ...(targetDeviceId ? { deviceId: targetDeviceId } : {}),
            ...(targetAgentId ? { agentId: targetAgentId } : {}),
            ...(targetModel ? { model: targetModel } : {}),
            ...(forceFresh ? { forceFreshSession: true } : {}),
          },
        });
      } else {
        if (!targetDeviceId) {
          toast.error('尚未接入可用执行设备，请先去设置接入');
          return;
        }
        const validPrevConv =
          !forceFresh &&
          activeExecJob.conversationId &&
          activeExecJob.conversationId !== taskId &&
          activeExecJob.conversationId !== activeExecJob.id
            ? activeExecJob.conversationId
            : '';
        await dispatchStepFn({
          data: {
            taskId,
            revision: taskRev,
            deviceId: targetDeviceId,
            agentId: targetAgentId,
            ...(activeExecJob.agentLabel ? { agentLabel: activeExecJob.agentLabel } : {}),
            ...(targetModel ? { model: targetModel } : {}),
            ...(activeExecJob.cwd ? { cwd: activeExecJob.cwd } : {}),
            cwdMode: activeExecJob.cwdMode || 'direct',
            ...(validPrevConv ? { resumeConversationId: validPrevConv } : {}),
            ...(forceFresh ? { forceFreshSession: true } : {}),
            allowOfflineQueue: true,
            ...(activeExecJob.prompt ? { prompt: activeExecJob.prompt } : {}),
            ...(activeExecJob.recordSeconds ? { recordSeconds: activeExecJob.recordSeconds } : {}),
          },
        });
      }
      await qc.invalidateQueries({ queryKey: ['bridge-state'] });
      await transport.takeover.refetch();
      await wb.refresh();
      toast.success(forceFresh ? '已新开会话重跑本步' : '已重新派发本步');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '重新派发失败');
    } finally {
      setRetryingStep(false);
    }
  };

  const panelExtraById = useMemo(
    () => new Map(panelMessages.map((pm) => [pm.id, pm.extra])),
    [panelMessages],
  );

  const hasAgentCanvas = mappedAgent.jobs.length > 0 && isExecutionView;
  const canvasEntries = useMemo(
    () => (hasAgentCanvas ? buildUnifiedChatCanvas(mappedAgent.jobs, sessionMsgs, { filterJobId }) : []),
    [hasAgentCanvas, mappedAgent.jobs, sessionMsgs, filterJobId],
  );

  const activeConvShort = (() => {
    if (!isExecutionView) return '';
    const cid = executionMeta?.conversationId?.trim() || mappedAgent.primary?.conversationId?.trim() || '';
    return cid && cid !== taskId && cid !== mappedAgent.primary?.id ? cid.slice(0, 8) : '';
  })();

  const isStepOrUnderstandJob =
    activeExecJob?.kind === 'task_understand' || activeExecJob?.kind === 'task_step';
  const strictLock = isStrictAntigravityLock(primaryEngine);

  const canvasTopBar =
    hasAgentCanvas && mappedAgent.primary ? (
      <AgentCanvasTopBar
        jobs={mappedAgent.jobs}
        primaryJob={mappedAgent.primary}
        filterJobId={filterJobId}
        onSelectFilter={setFilterJobId}
        elapsedSec={execElapsedSec}
        cancelling={cancellingStep}
        retrying={retryingStep}
        strictLock={strictLock}
        onCancelActive={canChat && activeExecJob ? () => void handleCancelActiveStep() : undefined}
        onFallbackBuiltin={
          canChat && isStepOrUnderstandJob ? () => void handleFallbackBuiltinStep() : undefined
        }
        onRetryActive={
          canChat && isStepOrUnderstandJob ? (opts) => void handleRetryActiveStep(opts) : undefined
        }
      />
    ) : undefined;

  const hasTaskQuestions = Boolean(
    t.understanding.question || t.outputs.some((o) => Boolean(o.questions?.length)),
  );

  const canvasStreamNode = hasAgentCanvas ? (
    <AgentChatCanvasList
      entries={canvasEntries}
      multiStep={mappedAgent.jobs.length > 1 && filterJobId === null}
      mask={wb.mask}
      canSteer={canChat && (primaryTakeover || runtimeOverride?.mode === 'device')}
      hasQuestions={hasTaskQuestions}
      onSteerChip={(text) => void send({ text, materialIds: [], images: [] })}
      renderChatReplyExtra={(msgId) => panelExtraById.get(msgId)}
    />
  ) : undefined;

  return (
    <>
      <ChatSide open={open} onOpenChange={onOpenChange} title="和 AI 说这件事">
        <ChatPanel
          title="和 AI 说这件事"
          hint={engineHint}
          label="和 AI 说这件事"
          placeholder={
            canChat
              ? activeConvShort
                ? `发消息给会话 ${activeConvShort} 实时纠偏，或调整步骤…`
                : resolvedId === NEW_SESSION_ID
                  ? '在新会话里说你的想法，不影响主执行流…'
                  : '说哪里想调、回到上一步、或改 SOP…'
              : '示例演示不支持对话，登录后可用'
          }
          testId="task-chat"
          onClose={() => onOpenChange(false)}
          topBanner={canvasTopBar}
          customStream={canvasStreamNode}
          streamCount={
            hasAgentCanvas
              ? canvasEntries.reduce(
                  (n, e) => n + 1 + (e.type === 'agent_turn' ? e.thoughtSteps.length + (e.replyText ? 1 : 0) : 0),
                  0,
                )
              : undefined
          }
          empty={canChat ? '可以在这里让 AI 帮你回退步骤、重做当前步、调整要求，或者把想法带去「业务 SOP / 知识库」开专门会话继续。' : '这是示例任务，上方可以随时查看步骤和 SOP 进度。'}
          messages={panelMessages}
          live={transport.live}
          chips={canChat ? STARTERS : []}
          onChip={(text) => void send({ text, materialIds: [], images: [] })}
          stack={stack}
          openCard={openCard}
          onOpenCard={onOpenCard}
          bubble={bubble}
          draft={draft}
          onDraft={setDraft}
          onSend={(s) => void send(s)}
          onStop={transport.stop}
          queuedMessages={transport.queuedMessages}
          onEnqueue={transport.enqueueMessage}
          onRemoveQueued={transport.removeQueuedMessage}
          runtimeOverride={runtimeOverride}
          onRuntimeChange={setRuntimeOverride}
          runtimeDevices={transport.takeover.devices}
          canAttach={canChat}
          attachBlocked={wb.ai.active ? 'AI 正在写，附的资料等它停下来再发' : undefined}
          disabled={!canChat || wb.busy}
          sessions={canChat ? {
            current: resolvedId,
            list: sessionList,
            onNew: () => setSessionId(NEW_SESSION_ID),
            onPick: (id) => setSessionId(id),
          } : undefined}
        />
      </ChatSide>

      {/* 窄屏（或侧边栏收起时）底部留一个轻量入口：显示步骤进度 + 一键打开右侧对话与步骤面板 */}
      {!open && (
        <div className="pointer-events-none sticky bottom-0 z-10 pb-3" data-testid="task-mobile-bar">
          <div className="mx-auto flex w-full max-w-4xl items-center justify-between gap-2 px-4 md:px-8 [&>*]:pointer-events-auto">
            <button
              type="button"
              onClick={() => { onOpenCard?.('steps'); onOpenChange(true); }}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-full border border-border bg-card/95 px-4 py-2 text-left text-xs shadow-md backdrop-blur hover:border-primary"
            >
              <Sparkles className="size-3.5 shrink-0 text-primary" />
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">{progress}</span>
              <span className="inline-flex shrink-0 items-center gap-1 text-primary"><MessageSquareText className="size-3.5" />步骤与 AI 对话</span>
            </button>
          </div>
        </div>
      )}
    </>
  );
}

// 任务页正文区一键到底按钮（评论 #5）：不在底部时右下角浮现，点击平滑滚到最底。
export function ScrollToBottomButton() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const check = () => {
      const gap = document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
      setShow(gap > 220);
    };
    check();
    window.addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
    const obs = new MutationObserver(check);
    obs.observe(document.body, { childList: true, subtree: true });
    return () => { window.removeEventListener('scroll', check); window.removeEventListener('resize', check); obs.disconnect(); };
  }, []);
  if (!show) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      data-testid="scroll-bottom-btn"
      aria-label="滚到最底部"
      onClick={() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' })}
      className="fixed bottom-16 right-4 z-20 rounded-full bg-card/95 shadow-lg backdrop-blur xl:bottom-5 xl:right-[384px] 2xl:right-[416px]"
    >
      <ArrowDown className="size-3.5" />到底部
    </Button>
  );
}

// AI 正在处理卡片（评论 #6）：可展开看具体处理进展（读取了哪些资料、载入哪些偏好、做到哪一小步）。
export function AiProgressCard({ status, text, trace, mask }: { status: string; text: string; trace: { text: string; at: string }[]; mask: (s: string) => string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="rounded-xl border border-primary/40 bg-card p-5" role="status" data-testid="ai-progress-card">
      <div className="flex items-center justify-between gap-3">
        <p className="flex min-w-0 items-center gap-2 text-sm font-medium text-primary">
          <Loader2 className="size-4 shrink-0 animate-spin" />
          <span className="truncate">{status}</span>
        </p>
        <button
          type="button"
          aria-expanded={expanded}
          data-testid="ai-progress-toggle"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:border-primary hover:text-primary"
        >
          <ChevronDown className={`size-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} />
          {expanded ? '收起进展' : `展开进展${trace.length > 1 ? ` (${trace.length})` : ''}`}
        </button>
      </div>
      {expanded && (
        <div className="mt-3 space-y-2 border-t border-border/70 pt-3" data-testid="ai-progress-detail">
          {trace.length > 0 && (
            <ol className="space-y-1.5 text-xs text-muted-foreground">
              {trace.map((item, i) => (
                <li key={`${i}-${item.text}`} className="flex items-start gap-2">
                  <span className="mt-1 size-1.5 shrink-0 rounded-full bg-primary/70" />
                  <span className="min-w-0 flex-1">{mask(item.text)}</span>
                  <span className="shrink-0 tabular-nums opacity-70">{item.at}</span>
                </li>
              ))}
            </ol>
          )}
          {text && (
            <div className="rounded-lg bg-muted/60 p-3 text-xs leading-relaxed text-muted-foreground">
              <p className="mb-1 font-medium text-foreground/80">正在生成的内容预览：</p>
              <p className="whitespace-pre-wrap">{mask(text)}</p>
            </div>
          )}
        </div>
      )}
      {!expanded && text && <p className="mt-3 line-clamp-3 whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">{mask(text)}</p>}
    </div>
  );
}
