// AG-UI 对齐的客户端 SSE 增量订阅 Hook：
// - 监听 GET /api/bridge/stream?taskId=<uuid> 推送的 STATE_SNAPSHOT / TURN_UPDATE / RUN_FINISHED；
// - 毫秒级合并进 React Query ['bridge-state', userId] 缓存，消除 2.5s 轮询抖动；
// - 若当前运行环境不支持长连接 SSE 或连接断开，自动静默退回 useBridgeState 轮询兜底。
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AgUiSseEvent } from '@/lib/agent-stream';
import type { BridgeJob, PublicBridgeState } from '@/lib/device-bridge';

function mergeStreamedJobs(existing: readonly BridgeJob[], incoming: readonly BridgeJob[], taskId: string): BridgeJob[] {
  const incomingById = new Map(incoming.map((j) => [j.id, j]));
  const seen = new Set<string>();
  const out: BridgeJob[] = [];

  for (const job of incoming) {
    seen.add(job.id);
    out.push(job);
  }
  for (const old of existing) {
    if (seen.has(old.id)) continue;
    // 如果该任务作业仍在旧缓存中且服务端快照已不再返回它（且不属于 l3_json/probe），以服务端为准
    if (taskId && old.taskId === taskId && old.kind !== 'l3_json' && old.kind !== 'probe' && !incomingById.has(old.id)) {
      continue;
    }
    out.push(old);
  }
  return out;
}

export function useBridgeStream({
  taskId,
  userId,
  enabled = true,
  onRunFinished,
}: {
  taskId: string;
  userId?: string | null | undefined;
  enabled?: boolean | undefined;
  onRunFinished?: (() => void | Promise<void>) | undefined;
}) {
  const qc = useQueryClient();
  const onFinishedRef = useRef(onRunFinished);
  onFinishedRef.current = onRunFinished;

  useEffect(() => {
    if (!enabled || !userId || !taskId || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return;
    }

    const url = `/api/bridge/stream?taskId=${encodeURIComponent(taskId)}`;
    const es = new EventSource(url);

    const applyPayload = (raw: string, finished: boolean) => {
      try {
        const evt = JSON.parse(raw) as AgUiSseEvent;
        if (!Array.isArray(evt.jobs)) return;
        qc.setQueryData<PublicBridgeState>(['bridge-state', userId], (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            jobs: mergeStreamedJobs(prev.jobs, evt.jobs, taskId),
          };
        });
        if (finished) {
          void onFinishedRef.current?.();
        }
      } catch {
        // 忽略格式异常帧
      }
    };

    const onSnapshot = (e: MessageEvent) => applyPayload(String(e.data ?? ''), false);
    const onUpdate = (e: MessageEvent) => applyPayload(String(e.data ?? ''), false);
    const onDone = (e: MessageEvent) => applyPayload(String(e.data ?? ''), true);

    es.addEventListener('STATE_SNAPSHOT', onSnapshot as EventListener);
    es.addEventListener('TURN_UPDATE', onUpdate as EventListener);
    es.addEventListener('RUN_FINISHED', onDone as EventListener);

    return () => {
      es.removeEventListener('STATE_SNAPSHOT', onSnapshot as EventListener);
      es.removeEventListener('TURN_UPDATE', onUpdate as EventListener);
      es.removeEventListener('RUN_FINISHED', onDone as EventListener);
      es.close();
    };
  }, [enabled, userId, taskId, qc]);
}
