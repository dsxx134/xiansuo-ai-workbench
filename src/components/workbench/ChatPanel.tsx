// 各板块共用的右侧 AI 对话栏（机主 2026-12-08 下午定的统一规范）：
// 1. 宽屏贴在最右边、从顶到底（挂到 AppShell 的 #chat-side-slot）；窄屏从右边滑出。导航 + 内容 + 对话，最多三列。
// 2. 发送按钮嵌在输入框里；引用知识库和附件收在输入框左边的「+」。
// 3. 输入框上沿贴着一层可展开的吸附卡（步骤和 SOP、资料与已决定、意见与调优、预发消息…），支持级联层次，哪个板块都能放。
// 4. 轮到人工处理时，可在吸附层上方弹出与对话栏同宽的气泡页（bubble）。
// 5. AI 还在处理时可以继续发：先排队进入「预发消息」，空下来自动发出，也可以点「打断，先发这条」。
// 6. 可以新开一段会话，也能翻出以前的对话接着聊。
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from '@tanstack/react-router';
import { SYSTEM_SOP_DEFS, type SystemSopKey } from '@/lib/system-default-sops';
import { useServerFn } from '@tanstack/react-start';
import { ArrowUp, Check, ChevronDown, History, Loader2, MessageSquarePlus, PenLine, Play, Sparkles, Square, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { ChatRuntimePicker } from './ChatRuntimePicker';
import { SupplementComposer } from './SupplementComposer';
import {
  useChatTransport,
  type ChatLiveState,
  type ChatRuntimeOverride,
  type ChatSendPayload,
} from '@/hooks/use-chat-transport';
import { isPrimaryDeviceEngine, type PublicBridgeDevice } from '@/lib/device-bridge';
import type { ImageRef } from '@/lib/workbench-engine';
import { changePlaybook } from '@/lib/workbench.functions';
import { LEGACY_SESSION_ID, NEW_SESSION_ID, messagesForSession, sessionsForScope } from '@/lib/chat-sessions';
import { useWorkbench, type SopProposal, type Surface } from '@/lib/workbench-store';

export const CHAT_SLOT_ID = 'chat-side-slot';
const WIDE = '(min-width: 1280px)';

export function useWide() {
  const [wide, setWide] = useState<boolean | null>(null);
  useEffect(() => {
    const mq = window.matchMedia(WIDE);
    const on = () => setWide(mq.matches);
    on(); mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return wide;
}

// 把对话栏放到位：宽屏进最右边那一列（AppShell 留的位置，贴顶到底），窄屏用滑出层。
export function ChatSide({ open, onOpenChange, title, children }: { open: boolean; onOpenChange: (v: boolean) => void; title: string; children: ReactNode }) {
  const wide = useWide();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setSlot(document.getElementById(CHAT_SLOT_ID)); }, []);
  if (wide === null || !open) return null;
  if (wide && slot) {
    return createPortal(
      <aside className="flex h-full w-[360px] flex-col border-l border-border bg-card 2xl:w-[392px]" data-testid="chat-side">
        {children}
      </aside>,
      slot,
    );
  }
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex h-[100dvh] w-full max-w-full flex-col gap-0 p-0 sm:max-w-md [&>button]:hidden">
        <SheetTitle className="sr-only">{title}</SheetTitle>
        <SheetDescription className="sr-only">和 AI 对话。AI 只提方案，你点了才生效。</SheetDescription>
        {children}
      </SheetContent>
    </Sheet>
  );
}

// 默认开不开：宽屏按板块自己的默认，窄屏一律先收着（不然一进页面就被盖住）。
export function useChatOpen(wideDefault: boolean) {
  const [open, setOpen] = useState(false);
  const inited = useRef(false);
  useEffect(() => {
    if (inited.current) return;
    inited.current = true;
    if (wideDefault && window.matchMedia(WIDE).matches) setOpen(true);
  }, [wideDefault]);
  return [open, setOpen] as const;
}

// 统一右下角「线索 AI」悬浮小气泡：各板块右侧对话栏收起后，以轻量品牌气泡常驻视口右下角。
export function ChatBubbleTrigger({
  onClick,
  label = '和线索 AI 说',
  testId,
  busy = false,
}: {
  onClick: () => void;
  label?: string | undefined;
  testId?: string | undefined;
  busy?: boolean | undefined;
}) {
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-40 flex items-center gap-2.5 sm:bottom-6 sm:right-6">
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        title={label}
        data-testid={testId}
        className="group pointer-events-auto relative flex size-12 items-center justify-center rounded-full border border-primary/25 bg-card/95 shadow-lg ring-4 ring-primary/8 backdrop-blur-md transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-xl active:scale-95 sm:size-13"
      >
        <img src="/logo.png" alt="线索 AI" width={30} height={30} className="size-7.5 rounded-full object-contain" />
        <span
          aria-hidden
          className={`absolute -right-0.5 -top-0.5 flex size-3.5 items-center justify-center rounded-full border-2 border-card ${busy ? 'animate-pulse bg-attention' : 'bg-primary'}`}
        />
        <span className="pointer-events-none absolute right-15 hidden whitespace-nowrap rounded-full border border-border/80 bg-card/95 px-3 py-1 text-xs font-medium text-foreground shadow-md backdrop-blur-sm group-hover:inline-flex">
          {label}
        </span>
      </button>
    </div>
  );
}

export interface PanelMessage { id: string; role: 'user' | 'ai'; text: string; extra?: ReactNode }
export interface StackCard { key: string; label: string; summary: string; content: ReactNode; tone?: 'attention' | undefined; testId?: string | undefined; buttonTestId?: string | undefined }
export interface PanelSession {
  id: string;
  title: string;
  at: string;
  count: number;
  isExecutionSession?: boolean | undefined;
  conversationId?: string | undefined;
  status?: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | undefined;
}
export type Sending = ChatSendPayload;

const StackOpen = createContext<{ open: string | null; setOpen: (k: string | null) => void }>({ open: null, setOpen: () => undefined });
export function useStackOpen() { return useContext(StackOpen); }

export function SystemSopBanner({ surface }: { surface: SystemSopKey }) {
  const wb = useWorkbench();
  const def = SYSTEM_SOP_DEFS.find((d) => d.key === surface);
  const sysId = wb.kb.systemDefaultSops?.[surface];
  const pb = sysId ? wb.playbooks.find((p) => p.id === sysId) : null;
  if (!def) return null;
  const title = pb?.title || def.title;
  const version = pb?.current_version ?? 1;
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/35 px-3 py-1.5 text-[11px] text-muted-foreground" data-testid={`system-sop-banner-${surface}`}>
      <span className="min-w-0 truncate">
        整理参考：<span className="font-medium text-foreground">《{title}》</span>第 {version} 版
      </span>
      <Link
        to="/playbooks"
        search={pb ? { open: pb.id } : {}}
        className="shrink-0 font-medium text-primary hover:underline"
      >
        查看或修改
      </Link>
    </div>
  );
}

export function ChatPanel({
  title, hint, label, placeholder, testId, onClose, headerExtra, topBanner, topContent, customStream, streamCount, empty, messages, live, chips = [], onChip,
  stack = [], openCard, onOpenCard, bubble, draft, onDraft, onSend, onStop, canAttach = true, attachBlocked, disabled = false, sessions, footer,
  queuedMessages, onEnqueue, onRemoveQueued, runtimeOverride, onRuntimeChange, runtimeDevices, showRuntimePicker = true,
}: {
  title: string; hint: string; label: string; placeholder: string; testId: string; onClose?: (() => void) | undefined; headerExtra?: ReactNode; topBanner?: ReactNode; topContent?: ReactNode; customStream?: ReactNode; streamCount?: number | undefined;
  empty: string; messages: PanelMessage[];
  live: ChatLiveState | null;
  chips?: readonly string[]; onChip?: ((c: string) => void) | undefined;
  stack?: StackCard[]; openCard?: string | null | undefined; onOpenCard?: ((k: string | null) => void) | undefined;
  // bubble：轮到人工处理时，贴在输入框与吸附层上方、与对话框同宽的气泡页。
  bubble?: ReactNode;
  draft: Sending; onDraft: (d: Partial<Sending>) => void;
  onSend: (s: Sending) => void; onStop?: (() => void) | undefined;
  canAttach?: boolean; attachBlocked?: string | undefined; disabled?: boolean;
  sessions?: { current: string | null; list: PanelSession[]; onNew: () => void; onPick: (id: string | null) => void } | undefined;
  footer?: ReactNode;
  queuedMessages?: Sending[] | undefined;
  onEnqueue?: ((s: Sending) => void) | undefined;
  onRemoveQueued?: ((index: number) => void) | undefined;
  runtimeOverride?: ChatRuntimeOverride | null | undefined;
  onRuntimeChange?: ((next: ChatRuntimeOverride) => void) | undefined;
  runtimeDevices?: readonly PublicBridgeDevice[] | undefined;
  showRuntimePicker?: boolean | undefined;
}) {
  const wb = useWorkbench();
  const busy = !!live;
  const [localQueue, setLocalQueue] = useState<Sending[]>([]);
  const queue = queuedMessages ?? localQueue;
  const [ownRuntime, setOwnRuntime] = useState<ChatRuntimeOverride | null>(null);
  const selectedRuntime = runtimeOverride !== undefined ? runtimeOverride : ownRuntime;
  const handleSelectRuntime = (next: ChatRuntimeOverride) => {
    if (onRuntimeChange) onRuntimeChange(next);
    else setOwnRuntime(next);
  };
  const [own, setOwn] = useState<string | null>(null);
  const opened = openCard !== undefined ? openCard : own;
  const setOpened = (k: string | null) => { if (onOpenCard) onOpenCard(k); else setOwn(k); };
  const end = useRef<HTMLDivElement>(null);
  const [history, setHistory] = useState(false);

  useEffect(() => { end.current?.scrollIntoView?.({ block: 'nearest' }); }, [messages.length, streamCount, live?.partial, busy]);

  // 排着队的话：AI 一空下来就发下一句。
  const sendRef = useRef(onSend); sendRef.current = onSend;
  const removeQueuedRef = useRef(onRemoveQueued); removeQueuedRef.current = onRemoveQueued;
  useEffect(() => {
    if (busy || !queue.length) return;
    const next = queue[0];
    if (removeQueuedRef.current) {
      removeQueuedRef.current(0);
    } else {
      setLocalQueue((q) => q.slice(1));
    }
    if (next) sendRef.current(next);
  }, [busy, queue]);

  const hasAttach = draft.materialIds.length > 0 || draft.images.length > 0;
  const text = draft.text.trim();
  const blocked = hasAttach && !busy && !!attachBlocked;

  const submit = () => {
    if (disabled || (!text && !hasAttach) || blocked) return;
    const payload: Sending = {
      text,
      materialIds: draft.materialIds,
      images: draft.images,
      ...(selectedRuntime ? { runtime: selectedRuntime } : {}),
    };
    if (busy) {
      if (onEnqueue) onEnqueue(payload);
      else setLocalQueue((q) => [...q, payload].slice(0, 5));
      onDraft({ text: '', materialIds: [], images: [] });
      setOpened('__queue');
      return;
    }
    onSend(payload);
  };

  const handleRemoveQueue = (index: number) => {
    if (onRemoveQueued) onRemoveQueued(index);
    else setLocalQueue((x) => x.filter((_, j) => j !== index));
  };

  const interruptWithFirst = () => {
    if (!onStop) return;
    onStop();
  };

  const cards: StackCard[] = [
    ...(queue.length ? [{
      key: '__queue', label: '预发消息', summary: `${queue.length} 条排着队，AI 空下来就发`, tone: 'attention' as const,
      content: (
        <ul className="space-y-1.5" data-testid="chat-queue">
          {queue.map((q, i) => (
            <li key={`${i}-${q.text}`} className="flex items-start gap-2 text-xs">
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground">
                {wb.mask(q.text || '（仅附带资料/图片）')}
                {q.materialIds.length > 0 && <span className="ml-1 text-muted-foreground">· {q.materialIds.length} 份资料</span>}
                {q.images.length > 0 && <span className="ml-1 text-muted-foreground">· {q.images.length} 张图</span>}
              </span>
              {i === 0 && onStop && (
                <button type="button" onClick={interruptWithFirst} data-testid="chat-interrupt-btn" className="shrink-0 font-medium text-primary underline-offset-4 hover:underline">打断，先发这条</button>
              )}
              <button type="button" aria-label={`撤回第 ${i + 1} 条预发消息`} onClick={() => handleRemoveQueue(i)} className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive"><X className="size-3.5" /></button>
            </li>
          ))}
        </ul>
      ),
    }] : []),
    ...stack,
  ];
  const shown = queue.length && opened === null ? '__queue' : opened;

  return (
    <StackOpen.Provider value={{ open: opened, setOpen: setOpened }}>
      <section aria-label={label} data-testid={testId} className="flex h-full min-h-0 flex-col">
        <div className="flex items-center gap-1 border-b border-border px-3 py-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary"><Sparkles className="size-3.5" /></span>
          <div className="min-w-0 flex-1 pl-1">
            <p className="truncate text-sm font-semibold leading-tight">{title}</p>
            <p className="truncate text-xs text-muted-foreground">{hint}</p>
          </div>
          {sessions && (
            <>
              <button type="button" aria-label="新对话" title="新开一段对话（以前的还在，点旁边的记录图标能翻出来）" disabled={busy} onClick={() => { setHistory(false); sessions.onNew(); }} data-testid="chat-new-session" className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"><MessageSquarePlus className="size-4" /></button>
              <Popover open={history} onOpenChange={setHistory}>
                <PopoverTrigger asChild>
                  <button type="button" aria-label="以前的对话" title="以前的对话记录" data-testid="chat-history-btn" className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"><History className="size-4" /></button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-72 p-1" data-testid="chat-sessions">
                  {!sessions.list.length && <p className="px-3 py-2 text-xs text-muted-foreground">这里还没有以前的对话。</p>}
                  <ul className="max-h-72 overflow-y-auto">
                    {sessions.list.map((s) => (
                      <li key={s.id}>
                        <button type="button" disabled={busy} onClick={() => { sessions.onPick(s.id); setHistory(false); }} className={`flex w-full flex-col rounded-md px-3 py-2 text-left hover:bg-muted ${s.id === sessions.current ? 'bg-muted' : ''}`}>
                          <span className="flex w-full items-center gap-1.5">
                            {s.isExecutionSession && (
                              <span
                                aria-hidden
                                data-testid="chat-session-exec-dot"
                                className={`size-2 shrink-0 rounded-full ${
                                  s.status === 'running'
                                    ? 'animate-pulse bg-emerald-500'
                                    : s.status === 'queued'
                                      ? 'animate-pulse bg-amber-500'
                                      : s.status === 'failed'
                                        ? 'bg-destructive'
                                        : 'bg-emerald-600'
                                }`}
                              />
                            )}
                            <span className="min-w-0 flex-1 truncate text-sm">{wb.mask(s.title)}</span>
                            {s.isExecutionSession && (
                              <span
                                data-testid="chat-session-exec-badge"
                                className="shrink-0 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400"
                              >
                                主执行
                              </span>
                            )}
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            {new Date(s.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                            {s.isExecutionSession && s.count === 0 ? ' · 执行流' : ` · ${s.count} 句`}
                            {s.id === sessions.current ? ' · 当前会话' : ''}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  <div className="mt-1 border-t border-border/60 pt-1">
                    <button
                      type="button"
                      disabled={busy}
                      data-testid="chat-sessions-new-clean"
                      onClick={() => { sessions.onNew(); setHistory(false); }}
                      className="flex w-full items-center gap-1.5 rounded-md px-3 py-1.5 text-left text-xs font-medium text-primary hover:bg-muted disabled:opacity-50"
                    >
                      <MessageSquarePlus className="size-3.5 shrink-0" />
                      <span>＋ 新开干净会话</span>
                    </button>
                  </div>
                </PopoverContent>
              </Popover>
            </>
          )}
          {headerExtra}
          {onClose && <button type="button" aria-label="收起对话" title="收起" onClick={onClose} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-4" /></button>}
        </div>
        {topBanner}

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-3 text-sm" aria-live="polite" aria-label="对话记录">
          {customStream !== undefined ? (
            <>
              {customStream}
              {!streamCount && !busy && <p className="text-xs leading-relaxed text-muted-foreground">{empty}</p>}
            </>
          ) : (
            <>
              {topContent}
              {!messages.length && !busy && !topContent && <p className="text-xs leading-relaxed text-muted-foreground">{empty}</p>}
              {messages.map((m) => (
                <div key={m.id} className={m.role === 'user' ? 'ml-6 flex justify-end' : 'mr-4'}>
                  <div className={`inline-block max-w-full rounded-2xl px-3 py-2 leading-relaxed ${m.role === 'user' ? 'rounded-br-md bg-primary text-primary-foreground' : 'rounded-bl-md bg-muted'}`}>
                    <p className="whitespace-pre-wrap break-words">{wb.mask(m.text)}</p>
                    {m.extra}
                  </div>
                </div>
              ))}
            </>
          )}
          {live && (
            <>
              {live.pending && <div className="ml-6 flex justify-end"><p className="inline-block max-w-full whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-primary px-3 py-2 leading-relaxed text-primary-foreground">{wb.mask(live.pending)}</p></div>}
              <div className="mr-4 rounded-2xl rounded-bl-md bg-muted px-3 py-2 leading-relaxed" role="status">
                {live.partial ? <p className="whitespace-pre-wrap break-words">{wb.mask(live.partial)}</p> : <span className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" />{live.status || 'AI 正在想…'}</span>}
                {live.takeover && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border/50 pt-1.5 text-xs">
                    {live.takeover.conversationId && (
                      <span className="rounded bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        会话 {live.takeover.conversationId.slice(0, 8)}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={live.takeover.onCancel}
                      data-testid="chat-takeover-cancel"
                      className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    >
                      中止
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
          {footer}
          <div ref={end} />
        </div>

        <div className="border-t border-border/60 bg-card px-3 pb-3 pt-2">
          {/* 轮到人工处理时弹出的同宽气泡页：紧贴在吸附层和输入框上方 */}
          {bubble && <div className="mb-2" data-testid="chat-bubble">{bubble}</div>}
          {chips.length > 0 && !busy && !bubble && (
            <div className="mb-2 flex flex-wrap gap-1.5" aria-label="可以这样说">
              {chips.map((c) => (
                <button key={c} type="button" onClick={() => onChip?.(c)} className="rounded-full border border-border bg-background px-2.5 py-1 text-left text-xs text-foreground transition-colors hover:border-primary hover:text-primary">{c}</button>
              ))}
            </div>
          )}
          {/* 贴在输入框上沿的一层吸附卡：一次只展开一张，向上展开 */}
          {cards.length > 0 && (
            <div className="mb-1.5 overflow-hidden rounded-xl border border-border bg-background" data-testid="chat-stack">
              {cards.map((c, i) => {
                const on = shown === c.key;
                return (
                  <div key={c.key} className={i ? 'border-t border-border' : ''} data-testid={c.testId ?? `stack-${c.key}`}>
                    <button type="button" aria-expanded={on} data-testid={c.buttonTestId} onClick={() => setOpened(on ? null : c.key)} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground">
                      <ChevronDown className={`size-3.5 shrink-0 transition-transform ${on ? '' : 'rotate-180'}`} />
                      <span className={`shrink-0 font-medium ${c.tone === 'attention' ? 'text-attention-foreground' : 'text-foreground'}`}>{c.label}</span>
                      <span className="min-w-0 flex-1 truncate">{c.summary}</span>
                    </button>
                    {on && <div className="max-h-[40vh] overflow-y-auto border-t border-border px-3 py-2.5">{c.content}</div>}
                  </div>
                );
              })}
            </div>
          )}
          <div className="[&_[data-testid=supplement-composer]]:rounded-2xl [&_[data-testid=supplement-composer]]:py-1.5 [&_textarea]:min-h-8">
            <SupplementComposer
              inline
              label={label}
              placeholder={busy ? '还在处理，可以直接写下一句排着队…' : placeholder}
              value={draft.text}
              onChange={(v) => onDraft({ text: v })}
              materialIds={draft.materialIds}
              onMaterialIds={(v) => onDraft({ materialIds: v })}
              images={draft.images}
              onImages={(v) => onDraft({ images: v })}
              disabled={disabled}
              attach={canAttach}
              onSubmit={submit}
              toolbarLeft={
                showRuntimePicker ? (
                  <ChatRuntimePicker
                    value={selectedRuntime}
                    onSelectRuntime={handleSelectRuntime}
                    devices={runtimeDevices}
                    primaryEngine={wb.kb?.bridge?.primaryEngine ?? wb.primaryEngine}
                    disabled={disabled}
                  />
                ) : undefined
              }
              actions={
                <>
                  {busy && onStop && (
                    <Button type="button" size="icon" variant="outline" aria-label="打断当前回复" title="打断 AI 正在回答的这一句" data-testid="chat-stop-btn" className="size-8 rounded-full" onClick={onStop}>
                      <Square className="size-3" />
                    </Button>
                  )}
                  <Button type="button" size="icon" aria-label="发送" title={busy ? '加入预发队列：AI 空下来就发' : '发送'} disabled={disabled || (!text && !hasAttach) || blocked} className="size-8 rounded-full" onClick={submit}>
                    <ArrowUp className="size-4" />
                  </Button>
                </>
              }
            />
          </div>
          {blocked && <p className="mt-1 px-1 text-[11px] text-muted-foreground">{attachBlocked}</p>}
        </div>
      </section>
    </StackOpen.Provider>
  );
}

// 任何板块的对话起草/修改了 SOP 后，共用同一张确认卡：确认创建、去业务 SOP 展开细调、或不采用。
export function SopProposalCard({ onCreated }: { onCreated?: (title: string) => void }) {
  const wb = useWorkbench();
  const navigate = useNavigate();
  const save = useServerFn(changePlaybook);
  const [saving, setSaving] = useState(false);
  const [justCreated, setJustCreated] = useState<string | null>(null);
  const sp = wb.sopProposal;

  const applySop = async () => {
    if (!sp) return;
    setSaving(true);
    try {
      if (sp.mode === 'create') {
        await save({ data: { title: sp.title, purpose: sp.purpose, steps: sp.steps, note: sp.note } });
        await wb.refresh(); wb.setSopProposal(null); setJustCreated(sp.title); onCreated?.(sp.title);
        toast.success(`已创建 SOP「${sp.title}」（试跑中），现在可以直接去试跑`);
      } else {
        const p = wb.playbooks.find((x) => x.id === sp.playbookId);
        if (!p) { wb.setSopProposal(null); return; }
        await save({ data: { id: p.id, revision: p.revision, title: p.title, purpose: sp.purpose || p.purpose, steps: sp.steps, note: sp.note } });
        await wb.refresh(); wb.setSopProposal(null); toast.success('已存为新的一版，回到“试跑中”');
      }
    } catch (e) { toast.error(e instanceof Error ? e.message : '没有保存成功'); }
    finally { setSaving(false); }
  };

  const openInEditor = () => {
    if (!sp) return;
    wb.setSopDraft({ title: sp.title, purpose: sp.purpose, note: sp.note, steps: sp.steps });
    wb.setSopProposal(null);
    void navigate({ to: '/playbooks' });
  };

  if (sp && !wb.assistant.busy) {
    return (
      <div className="rounded-2xl border border-attention/50 bg-attention-soft p-3 text-attention-foreground" data-testid="sop-proposal">
        <p className="font-medium">{sp.mode === 'create' ? `新建 SOP 方案：「${sp.title}」` : `「${sp.title}」的改动方案`}</p>
        {sp.purpose && <p className="mt-1 text-xs opacity-90">适用：{sp.purpose}</p>}
        <p className="mt-0.5 text-xs">{sp.note}</p>
        <ol className="mt-2 space-y-1 text-xs">
          {sp.steps.map((s, i) => (
            <li key={s.id} className="rounded-lg bg-card px-2 py-1 text-foreground">
              {i + 1}. {s.title}
              {s.ask.trim() && <span className="text-attention-foreground"> · 先等你补充</span>}
              {s.kind !== 'work' && <span className="text-attention-foreground"> · 人工确认</span>}
            </li>
          ))}
        </ol>
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          <Button size="sm" disabled={saving} onClick={() => void applySop()}><Check className="size-3.5" />{saving ? '正在保存…' : sp.mode === 'create' ? '确认创建并开始试跑' : '存为新的一版'}</Button>
          {sp.mode === 'create' && <Button size="sm" variant="outline" className="bg-card" disabled={saving} onClick={openInEditor}><PenLine className="size-3.5" />展开细调</Button>}
          <Button size="sm" variant="outline" className="bg-card" disabled={saving} onClick={() => wb.setSopProposal(null)}><X className="size-3.5" />不采用</Button>
        </div>
        <p className="mt-2 text-[11px]">{sp.mode === 'create' ? '创建后为“试跑中”，用真实业务跑顺后再固化。' : '存下后回到“试跑中”，要再跑顺一次才能固化。'}</p>
      </div>
    );
  }
  if (justCreated && !wb.assistant.busy) {
    return (
      <div className="rounded-2xl border border-success/40 bg-success-soft p-3 text-xs text-success" data-testid="sop-created-banner">
        <p className="font-medium">「{justCreated}」已保存为试跑版</p>
        <Button size="sm" className="mt-2" onClick={() => { wb.setComposer(`用「${justCreated}」这套 SOP：`); setJustCreated(null); void navigate({ to: '/' }); }}><Play className="size-3.5" />马上去试跑</Button>
      </div>
    );
  }
  return null;
}

// 知识库 / 任务清单 / 业务 SOP 共用的会话与跨板块流转钩子：管理当前会话、历史会话列表、接住从任务页流转过来的专门会话。
export function useBoardChat(surface: Exclude<Surface, 'home'>, onOpen?: () => void) {
  const wb = useWorkbench();
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionTitle, setSessionTitle] = useState('');
  const [draft, setDraftState] = useState<Sending>({ text: '', materialIds: [], images: [] });
  const setDraft = (patch: Partial<Sending>) => setDraftState((d) => ({ ...d, ...patch }));

  // 接住从别的板块流转过来的任务：自动新开一段专门会话并预填上下文。
  useEffect(() => {
    const h = wb.chatHandoff;
    if (!h || h.target !== surface) return;
    setSessionId(NEW_SESSION_ID);
    setSessionTitle(h.title);
    setDraftState({ text: h.prompt, materialIds: [], images: [] });
    wb.setChatHandoff(null);
    onOpen?.();
  }, [wb.chatHandoff, surface]);

  const scoped = wb.chat.filter((m) => m.surface === surface);
  const sessionList = sessionsForScope(wb.kb.chatSessions, scoped, surface);
  const { resolvedId, messages: rawMsgs } = messagesForSession(wb.kb.chatSessions, scoped, surface, sessionId);
  const realSessionId = resolvedId && resolvedId !== NEW_SESSION_ID && resolvedId !== LEGACY_SESSION_ID ? resolvedId : undefined;
  const messages: PanelMessage[] = rawMsgs.map((m) => ({ id: m.id, role: m.role === 'user' ? 'user' : 'ai', text: m.content }));
  const last = rawMsgs[rawMsgs.length - 1];

  const transport = useChatTransport({
    scope: surface,
    userId: wb.userId,
    sessionId: realSessionId,
    ignoreActiveBridge: resolvedId === NEW_SESSION_ID,
    primaryTakeover: isPrimaryDeviceEngine(wb.primaryEngine),
    externalSse: {
      busy: wb.assistant.busy,
      pending: wb.assistant.pending,
      partial: wb.assistant.partial,
      status: wb.assistant.status,
      onStop: wb.stopAsk,
    },
    onBridgeComplete: (j) => {
      if (j.replyPayload) {
        if (j.replyPayload.layout?.length) wb.setLayoutProposal(j.replyPayload.layout);
        if (j.replyPayload.taskPlan && (j.replyPayload.taskPlan.create.length || j.replyPayload.taskPlan.remove.length)) {
          wb.setTaskPlan(j.replyPayload.taskPlan);
        }
        if (j.replyPayload.sop) wb.setSopProposal(j.replyPayload.sop as SopProposal);
      }
      void wb.refresh();
    },
    onBridgeError: (j) => {
      toast.error(j.error || 'Antigravity 对话失败，可在输入框左下角切换运行环境重试');
    },
  });

  const send = async (payload: Sending, focus?: { taskId?: string | null; playbookId?: string | null }) => {
    const targetSessionId = realSessionId;
    const titleForNew = sessionTitle || undefined;
    setDraftState({ text: '', materialIds: [], images: [] });
    const rt = payload.runtime;
    if (rt?.mode === 'device') {
      transport.setSsePending(payload.text);
      transport.setSseStatus('正在转交 Antigravity…');
      try {
        const res = await transport.takeover.dispatchChat({
          surface,
          scope: surface,
          message: payload.text,
          taskId: focus?.taskId ?? null,
          playbookId: focus?.playbookId ?? null,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          ...(titleForNew && !targetSessionId ? { sessionTitle: titleForNew } : {}),
          ...(payload.materialIds.length ? { materialIds: payload.materialIds } : {}),
          ...(payload.images.length ? { images: payload.images } : {}),
          ...(rt.deviceId ? { deviceId: rt.deviceId } : {}),
          ...(rt.agentId ? { agentId: rt.agentId } : {}),
          ...(rt.model ? { model: rt.model } : {}),
        });
        wb.syncChatSessions(res.chatSessions);
        setSessionId(res.sessionId);
        setSessionTitle('');
        await wb.refresh();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '转交 Antigravity 失败');
        setDraftState({ text: payload.text, materialIds: payload.materialIds, images: payload.images });
      } finally {
        transport.setSseStatus('');
        transport.setSsePending('');
      }
      return;
    }
    const nextId = await wb.ask(surface, payload.text, {
      ...focus,
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      ...(titleForNew && !targetSessionId ? { sessionTitle: titleForNew } : {}),
      materialIds: payload.materialIds,
      images: payload.images,
      ...(rt?.mode === 'builtin' ? { forceBuiltin: true } : {}),
    });
    if (nextId) {
      setSessionId(nextId);
      setSessionTitle('');
    }
  };

  return {
    draft, setDraft, messages, last, busy: transport.busy,
    live: transport.live,
    queuedMessages: transport.queuedMessages,
    enqueueMessage: transport.enqueueMessage,
    removeQueuedMessage: transport.removeQueuedMessage,
    send,
    stop: transport.stop,
    sessions: {
      current: resolvedId,
      list: sessionList,
      onNew: () => { setSessionId(NEW_SESSION_ID); setSessionTitle(''); },
      onPick: (id: string | null) => { setSessionId(id); setSessionTitle(''); },
    },
  };
}
