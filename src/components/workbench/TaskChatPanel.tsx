// 任务页与对齐理解页共用的右侧 AI 对话栏：
// - 统一使用 ChatPanel + ChatSide（宽屏贴顶到底，窄屏右侧滑出 + 底部唤起条）
// - 输入框上沿采用「级联逻辑层次」吸附卡：步骤和 SOP → 资料和已决定 → 意见与调优（补充意见上游 → 调优建议下游）+ 预发消息
// - 轮到人工处理时，在吸附层上方弹出与对话栏同宽的气泡页（bubble）
// - AI 回复可附带页面操作提案（回到上一步 / 重做当前步 / 带进后续步骤 / 修改步骤要求）或跨板块专门会话流转提案（去 SOP / 知识库 / 任务清单），均需机主点击确认才生效
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { ArrowDown, ArrowRight, Check, ChevronDown, ChevronLeft, Loader2, MessageSquareText, RotateCcw, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ChatPanel, ChatSide, type PanelMessage, type Sending, type StackCard } from './ChatPanel';
import { useBridgeState } from './DeviceBridgeCard';
import { TuningCard } from './TuningCard';
import { aiStream, isAbortError } from '@/lib/ai-stream';
import { cancelBridgeJobFn, dispatchChatTurnFn } from '@/lib/bridge.functions';
import { LEGACY_SESSION_ID, NEW_SESSION_ID, messagesForSession, sessionsForScope, taskScope, type ChatSessionRecord } from '@/lib/chat-sessions';
import { activeJobForChat, isPrimaryDeviceEngine } from '@/lib/device-bridge';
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
  role: 'me' | 'ai';
  text: string;
  created_at: string;
  opinion?: boolean;
  proposal?: TaskChatProposal;
}

const STARTERS = ['回到上一步重新来', '把这条要求带进后面步骤', '帮我去改一下这套 SOP'];

export function TaskChatPanel({
  taskId, taskTitle, progress, steps, contextCard, contextSummary, openCard, onOpenCard,
  bubble, open, onOpenChange, attach, attachOnly = false, follow = false, canChat,
}: {
  taskId: string; taskTitle: string; progress: string; steps: ReactNode;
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
  const [saying, setSaying] = useState('');
  const [pendingText, setPendingText] = useState('');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [fresh, setFresh] = useState<LocalMsg[]>([]);
  const [dismissedProposals, setDismissedProposals] = useState<Set<string>>(new Set());
  const [executingId, setExecutingId] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const qc = useQueryClient();
  const dispatchChat = useServerFn(dispatchChatTurnFn);
  const cancelJob = useServerFn(cancelBridgeJobFn);
  const primaryTakeover = isPrimaryDeviceEngine(wb.primaryEngine);
  const bridgeQ = useBridgeState(primaryTakeover);
  const [remoteProposals, setRemoteProposals] = useState<Record<string, TaskChatProposal>>({});
  const lastSentRef = useRef<Sending | null>(null);
  const mountedAtRef = useRef(Date.now());
  const trackedJobIdsRef = useRef<Set<string>>(new Set());
  const hydratedJobIdsRef = useRef<Set<string>>(new Set());

  const [draft, setDraftState] = useDraft(draftId(taskId, 'chat'), { text: '', materialIds: [] as string[], images: [] as ImageRef[] });
  const setDraft = (patch: Partial<Sending>) => setDraftState({ ...patch });

  const loadChat = useServerFn(getTaskChat);
  const loadRemarks = useServerFn(getTaskRemarks);
  const past = useQuery({
    queryKey: ['task-chat', taskId],
    queryFn: () => loadChat({ data: { taskId } }),
    enabled: canChat,
    staleTime: 15_000,
  });
  const remarksQ = useQuery({
    queryKey: ['task-remarks', taskId, t.seq, wb.memories.length],
    queryFn: () => loadRemarks({ data: { taskId } }),
    enabled: canChat,
    staleTime: 15_000,
  });

  // 合并服务端历史消息和本次新发消息（按 id 去重）
  const pastMsgs: LocalMsg[] = (past.data?.messages ?? []).map((m) => ({
    id: m.id,
    role: m.role,
    text: m.text,
    created_at: m.created_at ?? '',
    ...(remoteProposals[m.id] ? { proposal: remoteProposals[m.id] } : {}),
  }));
  const seenIds = new Set(pastMsgs.map((m) => m.id));
  const allMsgs = [...pastMsgs, ...fresh.filter((m) => !seenIds.has(m.id))];

  const sessionList = sessionsForScope(wb.kb.chatSessions, allMsgs, scope);
  const { resolvedId, messages: sessionMsgs } = messagesForSession(wb.kb.chatSessions, allMsgs, scope, sessionId);
  const realSessionId = resolvedId && resolvedId !== NEW_SESSION_ID && resolvedId !== LEGACY_SESSION_ID ? resolvedId : undefined;
  const bridgeJobs = bridgeQ.data?.jobs ?? [];
  const activeJob = resolvedId === NEW_SESSION_ID ? null : activeJobForChat(bridgeJobs, scope, realSessionId);
  if (activeJob) trackedJobIdsRef.current.add(activeJob.id);

  useEffect(() => {
    let anyDone = false;
    for (const j of bridgeJobs) {
      if (j.kind !== 'chat_turn' || j.chatScope !== scope || hydratedJobIdsRef.current.has(j.id)) continue;
      const isRecent = trackedJobIdsRef.current.has(j.id) || (!!j.finishedAt && Date.parse(j.finishedAt) >= mountedAtRef.current - 5_000);
      if (!isRecent) continue;
      if (j.status === 'done') {
        hydratedJobIdsRef.current.add(j.id);
        anyDone = true;
        const msgId = j.replyPayload?.messageIds?.[0];
        const tp = j.replyPayload?.taskProposal;
        if (msgId && tp) {
          setRemoteProposals((prev) => ({ ...prev, [msgId]: tp as TaskChatProposal }));
        }
      } else if (j.status === 'failed') {
        hydratedJobIdsRef.current.add(j.id);
        toast.error(j.error || 'Antigravity 对话失败，可改用内置 DeepSeek');
      }
    }
    if (anyDone) {
      void qc.invalidateQueries({ queryKey: ['task-chat', taskId] });
      void qc.invalidateQueries({ queryKey: ['task-remarks', taskId] });
      void wb.refresh();
    }
  }, [bridgeJobs, qc, scope, taskId, wb.refresh]);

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
    if ((!text && !hasAttach) || saying || (!opts?.forceBuiltin && !!activeJob) || !canChat) return;

    const targetSessionId = realSessionId;
    const nowIso = new Date().toISOString();

    if (hasAttach && attachOnly) {
      setDraftState({ text: '', materialIds: [], images: [] });
      const ok = await attach(text, payload.materialIds, payload.images);
      if (ok) {
        setFresh((x) => [
          ...x,
          { id: `u-${Date.now()}`, role: 'me', text: [text, payload.materialIds.length ? `（引用了 ${payload.materialIds.length} 份资料）` : '', payload.images.length ? `（附了 ${payload.images.length} 张图）` : ''].filter(Boolean).join(' '), created_at: nowIso },
          { id: `a-${Date.now() + 1}`, role: 'ai', text: '收到，正在按你补充的重新理解。', created_at: nowIso },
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
          { id: `u-${Date.now()}`, role: 'me', text: [payload.materialIds.length ? `（引用了 ${payload.materialIds.length} 份资料）` : '', payload.images.length ? `（附了 ${payload.images.length} 张图）` : ''].filter(Boolean).join(' '), created_at: nowIso },
          { id: `a-${Date.now() + 1}`, role: 'ai', text: '收到，已经带进这件事，后面的步骤会用上。', created_at: nowIso },
        ]);
      }
      return;
    }

    lastSentRef.current = payload;
    const displayUser = [text, payload.materialIds.length ? `（引用了 ${payload.materialIds.length} 份资料）` : '', payload.images.length ? `（附了 ${payload.images.length} 张图）` : ''].filter(Boolean).join(' ');
    setDraftState({ text: '', materialIds: [], images: [] });
    setPendingText(displayUser);

    if (primaryTakeover && !opts?.forceBuiltin) {
      setSaying('正在转交 Antigravity…');
      try {
        const res = await dispatchChat({
          data: {
            surface: 'tasks',
            scope,
            message: text,
            taskId,
            ...(targetSessionId ? { sessionId: targetSessionId } : {}),
            ...(payload.materialIds.length ? { materialIds: payload.materialIds } : {}),
            ...(payload.images.length ? { images: payload.images } : {}),
          },
        });
        trackedJobIdsRef.current.add(res.job.id);
        wb.syncChatSessions(res.chatSessions);
        setSessionId(res.sessionId);
        setFresh((x) => [...x, { id: res.userMessage.id, role: 'me', text: res.userMessage.content, created_at: res.userMessage.created_at }]);
        await qc.invalidateQueries({ queryKey: ['bridge-state'] });
        await qc.invalidateQueries({ queryKey: ['task-chat', taskId] });
      } catch (e) {
        const msg = e instanceof Error ? e.message : '转交 Antigravity 失败';
        toast.error(msg);
        setDraftState({ text, materialIds: payload.materialIds, images: payload.images });
      } finally {
        setSaying('');
        setPendingText('');
      }
      return;
    }

    setSaying('正在想…');
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      const r = await aiStream('/api/tune', {
        mode: 'say',
        taskId,
        message: text,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        ...(payload.materialIds.length ? { materialIds: payload.materialIds } : {}),
        ...(payload.images.length ? { images: payload.images } : {}),
      }, { status: setSaying, signal: ctrl.signal }) as {
        reply?: string; kind?: string; created?: unknown[]; proposal?: TaskChatProposal;
        sessionId?: string; chatSessions?: ChatSessionRecord[]; savedMessages?: LocalMsg[];
      };

      if (r.chatSessions) wb.syncChatSessions(r.chatSessions);
      if (r.sessionId) setSessionId(r.sessionId);

      const aiText = r.reply || (r.proposal ? `我准备好了方案：${r.proposal.summary}，点下面按钮确认后执行。` : r.created?.length ? '记下了，在下方「意见与调优」里等你确认。' : '这句和已经记下的规则是一个意思，没有重复记。');
      const uMsg: LocalMsg = r.savedMessages?.[0] ?? { id: `u-${Date.now()}`, role: 'me', text: displayUser, created_at: nowIso };
      const aMsg: LocalMsg = {
        ...(r.savedMessages?.[1] ?? { id: `a-${Date.now() + 1}`, role: 'ai' as const, text: aiText, created_at: nowIso }),
        opinion: r.kind !== 'question' && !r.proposal,
        ...(r.proposal ? { proposal: r.proposal } : {}),
      };
      setFresh((x) => [...x, uMsg, aMsg]);
      await wb.refresh();
    } catch (e) {
      if (!isAbortError(e)) {
        const msg = e instanceof Error ? e.message : 'AI 这次没有完成';
        toast.error(msg);
        setDraftState({ text, materialIds: payload.materialIds, images: payload.images });
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setSaying('');
      setPendingText('');
    }
  };

  const cancelActiveJob = async () => {
    if (!activeJob) return;
    try {
      await cancelJob({ data: { jobId: activeJob.id } });
      await qc.invalidateQueries({ queryKey: ['bridge-state'] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '没有中止成功');
    }
  };

  const fallbackToBuiltin = async () => {
    if (!activeJob) return;
    try {
      await cancelJob({ data: { jobId: activeJob.id } });
      await qc.invalidateQueries({ queryKey: ['bridge-state'] });
    } catch {
      // ignore cancel error so user can still fall back immediately
    }
    const lastSent = lastSentRef.current;
    await send(lastSent ?? { text: activeJob.prompt, materialIds: [], images: [] }, { forceBuiltin: true });
  };

  const stop = () => {
    if (activeJob) void cancelActiveJob();
    else { abortRef.current?.abort(); abortRef.current = null; }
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
  const taskTunings = tuningOfTask(wb.memories, taskId);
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

  return (
    <>
      <ChatSide open={open} onOpenChange={onOpenChange} title="和 AI 说这件事">
        <ChatPanel
          title="和 AI 说这件事"
          hint="可控制本页步骤、沉淀调优或流转到其他板块"
          label="和 AI 说这件事"
          placeholder={canChat ? '说哪里想调、回到上一步、或改 SOP…' : '示例演示不支持对话，登录后可用'}
          testId="task-chat"
          onClose={() => onOpenChange(false)}
          empty={canChat ? '可以在这里让 AI 帮你回退步骤、重做当前步、调整要求，或者把想法带去「业务 SOP / 知识库」开专门会话继续。' : '这是示例任务，上方可以随时查看步骤和 SOP 进度。'}
          messages={panelMessages}
          live={
            saying
              ? { pending: pendingText, status: saying }
              : activeJob
                ? {
                    status: activeJob.progress || activeJob.queueReason || (activeJob.status === 'queued' ? '正在排队等 Antigravity 接单…' : 'Antigravity 正在处理这件事…'),
                    takeover: {
                      ...(activeJob.conversationId ? { conversationId: activeJob.conversationId } : {}),
                      onCancel: () => void cancelActiveJob(),
                      onFallbackBuiltin: () => void fallbackToBuiltin(),
                    },
                  }
                : null
          }
          chips={canChat ? STARTERS : []}
          onChip={(text) => void send({ text, materialIds: [], images: [] })}
          stack={stack}
          openCard={openCard}
          onOpenCard={onOpenCard}
          bubble={bubble}
          draft={draft}
          onDraft={setDraft}
          onSend={(s) => void send(s)}
          onStop={stop}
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
