// 统一的对话传输层 Hook：收口 SSE 流式请求、AbortController 打断、跨设备 Bridge 对话接管、预发消息队列（queuedMessages）与提案落地。
// 被 ChatPanel（useBoardChat）与 TaskChatPanel 共用。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { aiStream, isAbortError } from '@/lib/ai-stream';
import type { BridgeJob } from '@/lib/device-bridge';
import type { ImageRef } from '@/lib/workbench-engine';
import { useBridgeTakeover, type UseBridgeTakeoverResult } from './use-bridge-takeover';

export interface ChatRuntimeOverride {
  mode: 'device' | 'builtin';
  deviceId?: string | undefined;
  agentId?: string | undefined;
  model?: string | undefined;
}

export interface ChatSendPayload {
  text: string;
  materialIds: string[];
  images: ImageRef[];
  runtime?: ChatRuntimeOverride | undefined;
}

export interface ChatLiveState {
  pending?: string | undefined;
  partial?: string | undefined;
  status?: string | undefined;
  takeover?:
    | {
        conversationId?: string | undefined;
        onCancel: () => void;
      }
    | undefined;
}

export interface UseChatTransportOptions {
  scope: string;
  userId?: string | null | undefined;
  sessionId?: string | undefined;
  ignoreActiveBridge?: boolean | undefined;
  primaryTakeover: boolean;
  /** Optional external SSE state (e.g. workbench-store assistant state) */
  externalSse?: {
    busy: boolean;
    pending?: string | undefined;
    partial?: string | undefined;
    status?: string | undefined;
    onStop: () => void;
  } | undefined;
  /** Bridge job labels */
  bridgeWaitingLabel?: string | undefined;
  bridgeRunningLabel?: string | undefined;
  onBridgeComplete?: ((job: BridgeJob) => void | Promise<void>) | undefined;
  onBridgeError?: ((job: BridgeJob) => void | Promise<void>) | undefined;
  /** Explicit user-clicked fallback handler (never auto-invoked) */
  onFallbackBuiltin?: ((activeJob: BridgeJob | null) => void | Promise<void>) | undefined;
}

export interface UseChatTransportResult {
  takeover: UseBridgeTakeoverResult;
  busy: boolean;
  sseBusy: boolean;
  sseStatus: string;
  ssePending: string;
  setSsePending: (v: string) => void;
  setSseStatus: (v: string) => void;
  queuedMessages: ChatSendPayload[];
  enqueueMessage: (payload: ChatSendPayload) => void;
  removeQueuedMessage: (index: number) => void;
  clearQueuedMessages: () => void;
  runSse: <T = unknown>(
    path: string,
    body: unknown,
    opts?: { pendingLabel?: string; initialStatus?: string; onDelta?: (text: string) => void },
  ) => Promise<{ ok: true; data: T } | { ok: false; aborted: boolean; error?: unknown }>;
  stop: () => void;
  live: ChatLiveState | null;
}

export function useChatTransport({
  scope,
  userId,
  sessionId,
  ignoreActiveBridge = false,
  primaryTakeover,
  externalSse,
  bridgeWaitingLabel = '正在排队等 Antigravity 接单…',
  bridgeRunningLabel = 'Antigravity 正在思考并准备回复…',
  onBridgeComplete,
  onBridgeError,
  onFallbackBuiltin,
}: UseChatTransportOptions): UseChatTransportResult {
  const [sseStatus, setSseStatus] = useState('');
  const [ssePending, setSsePending] = useState('');
  const [ssePartial, setSsePartial] = useState('');
  const [queuedMessages, setQueuedMessages] = useState<ChatSendPayload[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  const takeover = useBridgeTakeover({
    kind: 'chat_turn',
    targetKey: scope,
    userId,
    sessionId,
    ignoreActive: ignoreActiveBridge,
    fast: primaryTakeover,
    onComplete: onBridgeComplete,
    onError: onBridgeError,
    onFallbackBuiltin,
  });

  const enqueueMessage = useCallback((payload: ChatSendPayload) => {
    setQueuedMessages((q) => [...q, payload].slice(0, 5));
  }, []);

  const removeQueuedMessage = useCallback((index: number) => {
    setQueuedMessages((q) => q.filter((_, i) => i !== index));
  }, []);

  const clearQueuedMessages = useCallback(() => {
    setQueuedMessages([]);
  }, []);

  const runSse = useCallback(
    async <T = unknown,>(
      path: string,
      body: unknown,
      opts?: { pendingLabel?: string; initialStatus?: string; onDelta?: (text: string) => void },
    ): Promise<{ ok: true; data: T } | { ok: false; aborted: boolean; error?: unknown }> => {
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setSsePending(opts?.pendingLabel ?? '');
      setSsePartial('');
      setSseStatus(opts?.initialStatus ?? '正在想…');
      try {
        const data = (await aiStream(path, body, {
          status: setSseStatus,
          delta: (text) => {
            setSsePartial(text);
            opts?.onDelta?.(text);
          },
          signal: ctrl.signal,
        })) as T;
        return { ok: true, data };
      } catch (error) {
        return { ok: false, aborted: isAbortError(error), error };
      } finally {
        if (abortRef.current === ctrl) abortRef.current = null;
        setSseStatus('');
        setSsePending('');
        setSsePartial('');
      }
    },
    [],
  );

  const internalSseBusy = Boolean(sseStatus);
  const effectiveSseBusy = Boolean(externalSse?.busy) || internalSseBusy;
  const busy = effectiveSseBusy || !!takeover.activeJob;

  const stop = useCallback(() => {
    if (takeover.activeJob) {
      void takeover.cancel();
      return;
    }
    if (externalSse) {
      externalSse.onStop();
      return;
    }
    abortRef.current?.abort();
    abortRef.current = null;
  }, [takeover, externalSse]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const live: ChatLiveState | null = useMemo(() => {
    if (externalSse?.busy) {
      return {
        pending: externalSse.pending,
        partial: externalSse.partial,
        status: externalSse.status,
      };
    }
    if (sseStatus) {
      return {
        pending: ssePending,
        ...(ssePartial ? { partial: ssePartial } : {}),
        status: sseStatus,
      };
    }
    if (takeover.activeJob) {
      const j = takeover.activeJob;
      return {
        status: j.progress || j.queueReason || (j.status === 'queued' ? bridgeWaitingLabel : bridgeRunningLabel),
        takeover: {
          ...(j.conversationId ? { conversationId: j.conversationId } : {}),
          onCancel: () => void takeover.cancel(),
        },
      };
    }
    return null;
  }, [
    externalSse,
    sseStatus,
    ssePending,
    ssePartial,
    takeover,
    bridgeWaitingLabel,
    bridgeRunningLabel,
  ]);

  return {
    takeover,
    busy,
    sseBusy: effectiveSseBusy,
    sseStatus: externalSse ? externalSse.status ?? '' : sseStatus,
    ssePending: externalSse ? externalSse.pending ?? '' : ssePending,
    setSsePending,
    setSseStatus,
    queuedMessages,
    enqueueMessage,
    removeQueuedMessage,
    clearQueuedMessages,
    runSse,
    stop,
    live,
  };
}
