// 统一的跨设备桥接接管 Hook：收敛任务理解、步骤执行、卡片改写与对话轮次的派发、轮询/唤醒、进度流、中止与显式单次兜底。
// 严格遵循 Antigravity 防静默降级策略：永不自动回退内置模型或 hydrogen/flash，仅在用户显式点击单次兜底按钮时调用 onFallbackBuiltin。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useServerFn } from '@tanstack/react-start';
import { toast } from 'sonner';
import {
  cancelBridgeJobFn,
  dispatchChatTurnFn,
  dispatchTaskReviseFn,
  dispatchTaskStepFn,
  dispatchTaskUnderstandFn,
} from '@/lib/bridge.functions';
import {
  activeJobForChat,
  activeJobForRevise,
  activeJobForStep,
  activeJobForUnderstand,
  latestJobForRevise,
  latestJobForStep,
  type BridgeJob,
  type PublicBridgeDevice,
  type PublicBridgeState,
} from '@/lib/device-bridge';
import { useBridgeState } from './use-bridge-state';

export type BridgeTakeoverKind = 'task_understand' | 'task_step' | 'task_revise' | 'chat_turn';

export interface UseBridgeTakeoverOptions {
  kind: BridgeTakeoverKind;
  /** taskId for task_* kinds; chatScope for chat_turn */
  targetKey: string;
  /** Optional explicit userId when running outside QueryClient workspace cache */
  userId?: string | null | undefined;
  stepId?: string | undefined;
  itemIndex?: number | undefined;
  sessionId?: string | undefined;
  /** True when fast polling is desired */
  fast?: boolean | undefined;
  /** Preferred deviceId (caller context) */
  deviceId?: string | undefined;
  /** Preferred agentId (caller context) */
  agent?: string | undefined;
  /** Ignore currently active jobs (e.g. when user started a brand new unsaved chat session) */
  ignoreActive?: boolean | undefined;
  /** True when the local task/step UI hasn't reflected completion yet (e.g. !understanding.ready or !hasOutput) */
  isTargetStale?: boolean | undefined;
  onComplete?: ((job: BridgeJob) => void | Promise<void>) | undefined;
  onError?: ((job: BridgeJob) => void | Promise<void>) | undefined;
  /** Explicit user-clicked fallback action; never triggered automatically */
  onFallbackBuiltin?: ((activeJob: BridgeJob | null) => void | Promise<void>) | undefined;
}

type DispatchStepInput = NonNullable<Parameters<typeof dispatchTaskStepFn>[0]>['data'];
type DispatchUnderstandInput = NonNullable<Parameters<typeof dispatchTaskUnderstandFn>[0]>['data'];
type DispatchReviseInput = NonNullable<Parameters<typeof dispatchTaskReviseFn>[0]>['data'];
type DispatchChatInput = NonNullable<Parameters<typeof dispatchChatTurnFn>[0]>['data'];

export interface UseBridgeTakeoverResult {
  bridge: PublicBridgeState | undefined;
  isLoading: boolean;
  readyForAutoDispatch: boolean;
  hasAutoDispatched: (dispatchKey: string) => boolean;
  markAutoDispatched: (dispatchKey: string) => void;
  refetch: () => Promise<unknown>;
  devices: PublicBridgeDevice[];
  jobs: BridgeJob[];
  activeJob: BridgeJob | null;
  latestJob: BridgeJob | null;
  deviceId: string | undefined;
  agent: string | undefined;
  forcedBuiltin: boolean;
  setForcedBuiltin: (v: boolean) => void;
  dispatching: boolean;
  cancelling: boolean;
  slowWaiting: boolean;
  elapsedSec: number;
  progressText: string;
  trackJob: (jobId: string) => void;
  dispatchStep: (input: DispatchStepInput) => Promise<{ job: BridgeJob }>;
  dispatchUnderstand: (input: DispatchUnderstandInput) => Promise<{ job: BridgeJob }>;
  dispatchRevise: (input: DispatchReviseInput) => Promise<{ job: BridgeJob }>;
  dispatchChat: (
    input: DispatchChatInput,
  ) => ReturnType<ReturnType<typeof useServerFn<typeof dispatchChatTurnFn>>>;
  cancel: (opts?: { silent?: boolean; onAfterCancel?: () => void | Promise<void> }) => Promise<boolean>;
  retry: <T>(action: () => Promise<T>) => Promise<T>;
  fallbackBuiltin: () => Promise<void>;
}

const MAX_PERSISTED_SCOPES = 120;
const MAX_AUTO_DISPATCHED_KEYS = 200;
// 跨页面切换（卸载再挂载）记住本标签页已经追踪过的作业 ID，避免退出任务页再回来丢掉完成回调
const persistedTrackedJobsByScope = new Map<string, Set<string>>();
// 跨页面卸载/重挂载记住已自动派发过的 (scopeKey + revision)，彻底消灭退页重进二次自动派发
const autoDispatchedScopeKeys = new Set<string>();

function composeAutoDispatchKey(scopeKey: string, dispatchKey: string): string {
  const clean = dispatchKey.trim();
  return clean ? `${scopeKey}:${clean}` : scopeKey;
}

function rememberAutoDispatched(fullKey: string) {
  if (!fullKey || autoDispatchedScopeKeys.has(fullKey)) return;
  if (autoDispatchedScopeKeys.size >= MAX_AUTO_DISPATCHED_KEYS) {
    const oldest = autoDispatchedScopeKeys.values().next().value;
    if (oldest !== undefined) autoDispatchedScopeKeys.delete(oldest);
  }
  autoDispatchedScopeKeys.add(fullKey);
}

function clearAutoDispatchedForScope(scopeKey: string) {
  if (!scopeKey) return;
  const prefix = `${scopeKey}:`;
  for (const k of autoDispatchedScopeKeys) {
    if (k === scopeKey || k.startsWith(prefix)) {
      autoDispatchedScopeKeys.delete(k);
    }
  }
}

function rememberTrackedJob(scopeKey: string, jobId: string) {
  if (!scopeKey || !jobId) return;
  let set = persistedTrackedJobsByScope.get(scopeKey);
  if (!set) {
    if (persistedTrackedJobsByScope.size >= MAX_PERSISTED_SCOPES) {
      const oldest = persistedTrackedJobsByScope.keys().next().value;
      if (oldest !== undefined) persistedTrackedJobsByScope.delete(oldest);
    }
    set = new Set<string>();
    persistedTrackedJobsByScope.set(scopeKey, set);
  }
  set.add(jobId);
  if (set.size > 30) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
}

function hasPersistedTrackedJob(scopeKey: string, jobId: string): boolean {
  return Boolean(scopeKey && jobId && persistedTrackedJobsByScope.get(scopeKey)?.has(jobId));
}

export function clearTrackedTakeoverJobsForTests(): void {
  persistedTrackedJobsByScope.clear();
  autoDispatchedScopeKeys.clear();
}

function scopeStorageKey(
  kind: BridgeTakeoverKind,
  targetKey: string,
  stepId?: string,
  itemIndex?: number,
  sessionId?: string,
): string {
  return `${kind}:${targetKey}:${stepId ?? ''}:${itemIndex ?? ''}:${sessionId ?? ''}`;
}

function matchesTarget(
  j: BridgeJob,
  kind: BridgeTakeoverKind,
  targetKey: string,
  stepId?: string,
  itemIndex?: number,
  sessionId?: string,
): boolean {
  if (j.kind !== kind) return false;
  if (kind === 'chat_turn') {
    return j.chatScope === targetKey && (!sessionId || j.chatSessionId === sessionId);
  }
  if (j.taskId !== targetKey) return false;
  if (kind === 'task_step') return j.stepId === (stepId ?? '');
  if (kind === 'task_revise') return j.stepId === (stepId ?? '') && j.itemIndex === itemIndex;
  return true;
}

export function useBridgeTakeover({
  kind,
  targetKey,
  userId,
  stepId,
  itemIndex,
  sessionId,
  fast = false,
  deviceId,
  agent,
  ignoreActive = false,
  isTargetStale = false,
  onComplete,
  onError,
  onFallbackBuiltin,
}: UseBridgeTakeoverOptions): UseBridgeTakeoverResult {
  const qc = useQueryClient();
  const { data: bridge, isLoading, refetch, isFetching, dataUpdatedAt } = useBridgeState(fast, userId);
  const scopeKey = scopeStorageKey(kind, targetKey, stepId, itemIndex, sessionId);

  const [settledScopeKey, setSettledScopeKey] = useState<string | null>(null);
  const scopeMountRef = useRef<{
    key: string;
    at: number;
    sawFetching: boolean;
    needsExplicitFetch: boolean;
  }>({
    key: scopeKey,
    at: Date.now(),
    sawFetching: false,
    needsExplicitFetch: false,
  });
  if (scopeMountRef.current.key !== scopeKey) {
    scopeMountRef.current = {
      key: scopeKey,
      at: Date.now(),
      sawFetching: false,
      needsExplicitFetch: true,
    };
  }
  if (isFetching) {
    scopeMountRef.current.sawFetching = true;
  }

  // 当同一挂载实例上切换 scopeKey（如切任务/切步骤）时，主动刷新一次服务端桥接状态，防止拿旧缓存误派发
  const lastEffectScopeRef = useRef<string>(scopeKey);
  useEffect(() => {
    if (lastEffectScopeRef.current === scopeKey) return;
    lastEffectScopeRef.current = scopeKey;
    if (isFetching === undefined || typeof refetch !== 'function') return;
    let cancelled = false;
    void Promise.resolve(refetch()).finally(() => {
      if (!cancelled && scopeMountRef.current.key === scopeKey) {
        setSettledScopeKey(scopeKey);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, refetch, isFetching]);

  // 监听本挂载周期首次拉取落定（isFetching true -> false 或 dataUpdatedAt 更新至挂载后）
  useEffect(() => {
    if (isFetching === undefined) return;
    if (isFetching || isLoading || !bridge) return;
    if (settledScopeKey === scopeKey) return;
    const updatedAfterMount =
      typeof dataUpdatedAt === 'number' && dataUpdatedAt > 0 && dataUpdatedAt >= scopeMountRef.current.at;
    if (
      scopeMountRef.current.sawFetching ||
      (!scopeMountRef.current.needsExplicitFetch && (dataUpdatedAt === undefined || updatedAfterMount))
    ) {
      setSettledScopeKey(scopeKey);
    }
  }, [isFetching, isLoading, bridge, dataUpdatedAt, scopeKey, settledScopeKey]);

  const readyForAutoDispatch = useMemo(() => {
    // 兼容单测中局部 mock useBridgeState（仅返回 { data, isLoading, refetch }，无 isFetching / dataUpdatedAt）
    if (isFetching === undefined) {
      return !isLoading;
    }
    if (isLoading || isFetching || !bridge) return false;
    if (settledScopeKey === scopeKey) return true;
    if (scopeMountRef.current.needsExplicitFetch) {
      return scopeMountRef.current.sawFetching;
    }
    if (dataUpdatedAt === undefined) {
      return true;
    }
    return scopeMountRef.current.sawFetching || (dataUpdatedAt > 0 && dataUpdatedAt >= scopeMountRef.current.at);
  }, [isFetching, isLoading, bridge, settledScopeKey, scopeKey, dataUpdatedAt]);

  const hasAutoDispatched = useCallback(
    (dispatchKey: string) => autoDispatchedScopeKeys.has(composeAutoDispatchKey(scopeKey, dispatchKey)),
    [scopeKey],
  );

  const markAutoDispatched = useCallback(
    (dispatchKey: string) => {
      rememberAutoDispatched(composeAutoDispatchKey(scopeKey, dispatchKey));
    },
    [scopeKey],
  );

  const dispatchStepFn = useServerFn(dispatchTaskStepFn);
  const dispatchUnderstandFn = useServerFn(dispatchTaskUnderstandFn);
  const dispatchReviseFn = useServerFn(dispatchTaskReviseFn);
  const dispatchChatFn = useServerFn(dispatchChatTurnFn);
  const cancelJobFn = useServerFn(cancelBridgeJobFn);

  const [forcedBuiltin, setForcedBuiltin] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [slowWaiting, setSlowWaiting] = useState(false);

  useEffect(() => {
    setForcedBuiltin(false);
  }, [kind, targetKey, stepId, itemIndex, sessionId]);

  const mountedAtRef = useRef(Date.now());
  const trackedJobIdsRef = useRef<Set<string>>(new Set());
  const hydratedJobIdsRef = useRef<Set<string>>(new Set());
  const prevActiveIdRef = useRef<string | null>(null);

  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onFallbackRef = useRef(onFallbackBuiltin);
  onFallbackRef.current = onFallbackBuiltin;

  const devices = bridge?.devices ?? [];
  const jobs = bridge?.jobs ?? [];

  const activeJob = useMemo(() => {
    if (ignoreActive) return null;
    if (kind === 'task_understand') return activeJobForUnderstand(jobs, targetKey);
    if (kind === 'task_step') return activeJobForStep(jobs, targetKey, stepId ?? '');
    if (kind === 'task_revise') {
      return itemIndex !== undefined ? activeJobForRevise(jobs, targetKey, stepId ?? '', itemIndex) : null;
    }
    return activeJobForChat(jobs, targetKey, sessionId);
  }, [ignoreActive, kind, jobs, targetKey, stepId, itemIndex, sessionId]);

  const latestJob = useMemo(() => {
    if (kind === 'task_step') return latestJobForStep(jobs, targetKey, stepId ?? '');
    if (kind === 'task_revise' && itemIndex !== undefined) {
      return latestJobForRevise(jobs, targetKey, stepId ?? '', itemIndex);
    }
    return jobs.find((j) => matchesTarget(j, kind, targetKey, stepId, itemIndex, sessionId)) ?? null;
  }, [kind, jobs, targetKey, stepId, itemIndex, sessionId]);

  if (activeJob) {
    trackedJobIdsRef.current.add(activeJob.id);
    rememberTrackedJob(scopeKey, activeJob.id);
  }

  const trackJob = useCallback(
    (jobId: string) => {
      if (jobId) {
        trackedJobIdsRef.current.add(jobId);
        rememberTrackedJob(scopeKey, jobId);
      }
    },
    [scopeKey],
  );

  // 排队态立即显示慢等提示，运行态满 20 秒后柔和提示（不自动回退）
  useEffect(() => {
    if (!activeJob) {
      setSlowWaiting(false);
      return;
    }
    if (activeJob.status === 'queued') {
      setSlowWaiting(true);
      return;
    }
    setSlowWaiting(false);
    const timer = setTimeout(() => setSlowWaiting(true), 20_000);
    return () => clearTimeout(timer);
  }, [activeJob?.id, activeJob?.status]);

  // 轻量 1 秒计时器：仅在 queued / running 时按 startedAt || createdAt 计算已等待/已运行秒数，空闲或卸载立即清理，零泄漏
  const activeJobAnchorMs = useMemo(() => {
    if (!activeJob || (activeJob.status !== 'queued' && activeJob.status !== 'running')) return null;
    const raw = activeJob.startedAt || activeJob.createdAt;
    const parsed = raw ? Date.parse(raw) : NaN;
    return Number.isFinite(parsed) ? parsed : Date.now();
  }, [activeJob?.id, activeJob?.status, activeJob?.startedAt, activeJob?.createdAt]);

  const [elapsedSec, setElapsedSec] = useState<number>(() =>
    activeJobAnchorMs === null ? 0 : Math.max(0, Math.floor((Date.now() - activeJobAnchorMs) / 1000)),
  );

  useEffect(() => {
    if (activeJobAnchorMs === null) {
      setElapsedSec(0);
      return;
    }
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - activeJobAnchorMs) / 1000)));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [activeJobAnchorMs]);

  // 检测已接管任务刚完结（done / failed），只触发一次回调：
  // 覆盖 3 类同步场景：1) 本页/切页前追踪过的作业；2) 刚在挂载前后 5 秒内完结的作业；
  // 3) 退出回来或新开页时，服务端最新作业已 done 但页面本地任务状态仍落后（isTargetStale === true）。
  useEffect(() => {
    const prevId = prevActiveIdRef.current;
    prevActiveIdRef.current = activeJob?.id ?? null;

    const settledList: BridgeJob[] = [];
    for (const j of jobs) {
      if (hydratedJobIdsRef.current.has(j.id)) continue;
      if (!matchesTarget(j, kind, targetKey, stepId, itemIndex, sessionId)) continue;
      const isTracked =
        trackedJobIdsRef.current.has(j.id) ||
        hasPersistedTrackedJob(scopeKey, j.id) ||
        prevId === j.id;
      const isRecent = !!j.finishedAt && Date.parse(j.finishedAt) >= mountedAtRef.current - 5_000;
      const isStaleDone = isTargetStale && j.status === 'done' && j.id === latestJob?.id;
      if (!isTracked && !isRecent && !isStaleDone) continue;
      if (j.status === 'done' || j.status === 'failed' || j.status === 'cancelled') {
        hydratedJobIdsRef.current.add(j.id);
        persistedTrackedJobsByScope.get(scopeKey)?.delete(j.id);
        if (j.status === 'done' || j.status === 'failed') {
          settledList.push(j);
        }
      }
    }

    for (const settled of settledList) {
      if (settled.status === 'done') {
        void onCompleteRef.current?.(settled);
      } else if (settled.status === 'failed') {
        void onErrorRef.current?.(settled);
      }
    }
  }, [jobs, activeJob?.id, latestJob?.id, isTargetStale, scopeKey, kind, targetKey, stepId, itemIndex, sessionId]);

  const dispatchStep = useCallback(
    async (input: DispatchStepInput) => {
      setDispatching(true);
      try {
        const res = await dispatchStepFn({ data: input });
        if (res?.job?.id) {
          trackedJobIdsRef.current.add(res.job.id);
          rememberTrackedJob(scopeKey, res.job.id);
        }
        await qc.invalidateQueries({ queryKey: ['bridge-state'] });
        return res;
      } finally {
        setDispatching(false);
      }
    },
    [dispatchStepFn, qc, scopeKey],
  );

  const dispatchUnderstand = useCallback(
    async (input: DispatchUnderstandInput) => {
      setDispatching(true);
      try {
        const res = await dispatchUnderstandFn({ data: input });
        if (res?.job?.id) {
          trackedJobIdsRef.current.add(res.job.id);
          rememberTrackedJob(scopeKey, res.job.id);
        }
        await qc.invalidateQueries({ queryKey: ['bridge-state'] });
        return res;
      } finally {
        setDispatching(false);
      }
    },
    [dispatchUnderstandFn, qc, scopeKey],
  );

  const dispatchRevise = useCallback(
    async (input: DispatchReviseInput) => {
      setDispatching(true);
      try {
        const res = await dispatchReviseFn({ data: input });
        if (res?.job?.id) {
          trackedJobIdsRef.current.add(res.job.id);
          rememberTrackedJob(scopeKey, res.job.id);
        }
        await qc.invalidateQueries({ queryKey: ['bridge-state'] });
        return res;
      } finally {
        setDispatching(false);
      }
    },
    [dispatchReviseFn, qc, scopeKey],
  );

  const dispatchChat = useCallback(
    async (input: DispatchChatInput) => {
      setDispatching(true);
      try {
        const res = await dispatchChatFn({ data: input });
        if (res?.job?.id) {
          trackedJobIdsRef.current.add(res.job.id);
          rememberTrackedJob(scopeKey, res.job.id);
        }
        await qc.invalidateQueries({ queryKey: ['bridge-state'] });
        return res;
      } finally {
        setDispatching(false);
      }
    },
    [dispatchChatFn, qc, scopeKey],
  );

  const cancel = useCallback(
    async (opts?: { silent?: boolean; onAfterCancel?: () => void | Promise<void> }) => {
      if (!activeJob) return false;
      setCancelling(true);
      try {
        await cancelJobFn({ data: { id: activeJob.id } });
        hydratedJobIdsRef.current.add(activeJob.id);
        await qc.invalidateQueries({ queryKey: ['bridge-state'] });
        await opts?.onAfterCancel?.();
        return true;
      } catch (e) {
        if (!opts?.silent) {
          toast.error(e instanceof Error ? e.message : '中止失败');
        }
        return false;
      } finally {
        setCancelling(false);
      }
    },
    [activeJob, cancelJobFn, qc],
  );

  const retry = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T> => {
      setForcedBuiltin(false);
      clearAutoDispatchedForScope(scopeKey);
      return action();
    },
    [scopeKey],
  );

  const fallbackBuiltin = useCallback(async () => {
    const cur = activeJob;
    setForcedBuiltin(true);
    if (cur) {
      setCancelling(true);
      hydratedJobIdsRef.current.add(cur.id);
      try {
        await cancelJobFn({ data: { id: cur.id, forFallback: true } }).catch(() => undefined);
        await qc.invalidateQueries({ queryKey: ['bridge-state'] });
      } finally {
        setCancelling(false);
      }
    }
    await onFallbackRef.current?.(cur);
  }, [activeJob, cancelJobFn, qc]);

  const progressText = useMemo(() => {
    if (!activeJob) return '';
    if (activeJob.status === 'queued') {
      return activeJob.queueReason || activeJob.progress || `正在排队等 ${activeJob.deviceName} 接单…`;
    }
    return activeJob.progress || `${activeJob.deviceName} 正在执行…`;
  }, [activeJob]);

  return {
    bridge,
    isLoading,
    readyForAutoDispatch,
    hasAutoDispatched,
    markAutoDispatched,
    refetch,
    devices,
    jobs,
    activeJob,
    latestJob,
    deviceId,
    agent,
    forcedBuiltin,
    setForcedBuiltin,
    dispatching,
    cancelling,
    slowWaiting,
    elapsedSec,
    progressText,
    trackJob,
    dispatchStep,
    dispatchUnderstand,
    dispatchRevise,
    dispatchChat,
    cancel,
    retry,
    fallbackBuiltin,
  };
}
