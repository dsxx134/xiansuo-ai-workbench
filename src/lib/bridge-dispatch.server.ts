// 跨设备 CLI 桥接任务派发、认领、进度上报、完成/失败回传与超时回收：
// - 以可辨识联合类型 DispatchJobSpec 统一描述 6 类外部执行意图，再序列化为向后兼容的 BridgeJob 落盘。
// - 所有状态读写均经 mutateBridge（SELECT ... FOR UPDATE）执行；外部副作用（唤醒、通知、任务状态同步）严格置于事务提交之后。
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { z } from 'zod';
import type { Json } from '@/integrations/supabase/types';
import { AgentError, validUuid } from './agent-errors';
import {
  agentClaimStep,
  agentClaimUnderstanding,
  agentFailTaskWork,
  agentSubmitStepOutput,
  agentSubmitUnderstanding,
  agentUpdateDraftItem,
} from './agent-task-exec.server';
import { formatCapabilitiesForPrompt, resolveAvailableCapabilities } from './atomic-capabilities';
import { noStore, resolveBridgeCaller, type BridgeAuthContext } from './bridge-auth.server';
import {
  bridgeSupported,
  consumeL3JobContext,
  consumePendingJobImages,
  emitBridgeUpdate,
  mergePresenceIntoDevices,
  normalizeBridgeState,
  notifyJobFinished,
  pickTargetEngineDevice,
  readBridge,
  storeL3JobContext,
  storeL3JobResult,
  storePendingJobImages,
  subscribeBridgeUpdates,
  touchLivePresence,
  waitForDeviceWake,
  wakeDevice,
} from './bridge-store.server';
import {
  AUTO_ACTIVATION_RUN_LIMIT,
  AUTO_ACTIVATION_SCAN_INTERVAL_MS,
  evaluateDueTaskActivation,
  pruneActivationRuns,
  type AutoActivationRun,
  type TaskAutoActivate,
} from './auto-activation';
import { resolveCaller, type Caller, type Db } from './caller.server';
import { makeSessionTitle, recordSessionMessages, type ChatSessionRecord } from './chat-sessions';
import { postWorkbenchReply, postWorkbenchReplySchema } from './chat-proposals.server';
import {
  BRIDGE_DEVICE_LIMIT,
  BRIDGE_JOB_LIMIT,
  BRIDGE_LOG_LIMIT,
  BRIDGE_POLL_WAIT_MAX_SEC,
  BRIDGE_RECORD_SEC_MAX,
  BRIDGE_RECORD_SEC_MIN,
  BRIDGE_TRACE_LIMIT,
  DEFAULT_PRIMARY_ENGINE,
  DEFAULT_PRIMARY_ENGINE_MODEL,
  activeJobForStep,
  activeJobForUnderstand,
  assertAllowedBridgeModel,
  bridgeAgentTraceItemSchema,
  bridgeArtifactSchema,
  computeJobQueueReason,
  isBridgeJobStale,
  isDeviceOnline,
  normalizeDirKey,
  pruneBridgeJobs,
  runtimeStatusOf,
  toPublicBridgeDevices,
  type BridgeAgentTraceItem,
  type BridgeArtifact,
  type BridgeCwdMode,
  type BridgeDevice,
  type BridgeJob,
  type BridgeState,
  type PublicBridgeState,
} from './device-bridge';
import { PUBLIC_ORIGIN, serverAuthMode } from './hosting';
import { mutateKb, readKb } from './kb-settings.server';
import { log } from './log.server';
import {
  OWNER_NOTIFY_LOG_LIMIT,
  OWNER_NOTIFY_PENDING_LIMIT,
  buildOwnerNotification,
  isPrivateOrReservedIp,
  ownerNotificationEventSchema,
  pruneOwnerNotifyLogs,
  sanitizeNotifyText,
  shouldEmitOwnerNotification,
  validateWebhookUrl,
  type OwnerNotificationEvent,
  type OwnerNotifyLog,
  type OwnerNotifyPending,
  type OwnerNotifySettings,
} from './owner-notify';
import {
  PayloadTooLargeError,
  checkRateLimit,
  clientIpFromRequest,
  drainResponse,
  isRateLimited,
  rateLimitResponse,
  readBoundedJson,
} from './rate-limit.server';
import { isDraining } from './runtime-drain.server';
import {
  SESSION_ANCHOR_LIMIT,
  chatAnchorKey,
  isUsableConversationId,
  markSessionAnchorStatus,
  resolveSessionCascade,
  taskAnchorKey,
  upsertSessionAnchor,
  type SessionAnchor,
  type SessionAnchorKind,
} from './session-cascade';
import type { KbSettings } from './settings-shape';
import {
  ITEM_IMAGE_MAX_URL,
  RISKY_KINDS,
  applyAction,
  imageRefSchema,
  needsUnderstanding,
  pendingWork,
  upgradeState,
  type ImageRef,
} from './workbench-engine';

const asJson = (v: unknown): NonNullable<Json> => JSON.parse(JSON.stringify(v));

export async function mutateBridge<T>(
  db: Db,
  userId: string,
  fn: (
    bridge: BridgeState,
    settings: KbSettings,
  ) =>
    | {
        bridge?: Partial<BridgeState>;
        chatSessions?: ChatSessionRecord[];
        sessionAnchors?: SessionAnchor[];
        result: T;
      }
    | Promise<{
        bridge?: Partial<BridgeState>;
        chatSessions?: ChatSessionRecord[];
        sessionAnchors?: SessionAnchor[];
        result: T;
      }>,
): Promise<T> {
  let emittedJobs: BridgeJob[] | null = null;
  const outResult = await mutateKb(
    db,
    userId,
    async (kb) => {
      const currentBridge = normalizeBridgeState(kb.bridge);
      const out = await fn(currentBridge, kb);
      const hasBridgePatch = out.bridge !== undefined;
      if (!hasBridgePatch && out.chatSessions === undefined && out.sessionAnchors === undefined) {
        return { result: out.result };
      }
      const patch: Partial<KbSettings> = {};
      if (hasBridgePatch) {
        const nextJobs = pruneBridgeJobs(out.bridge!.jobs ?? currentBridge.jobs, BRIDGE_JOB_LIMIT);
        emittedJobs = nextJobs;
        patch.bridge = {
          devices: (out.bridge!.devices ?? currentBridge.devices).slice(0, BRIDGE_DEVICE_LIMIT),
          jobs: nextJobs,
          primaryEngine: out.bridge!.primaryEngine ?? currentBridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE,
        };
      }
      if (out.chatSessions !== undefined) {
        patch.chatSessions = out.chatSessions;
      }
      if (out.sessionAnchors !== undefined) {
        patch.sessionAnchors = out.sessionAnchors.slice(0, SESSION_ANCHOR_LIMIT);
      }
      return { patch, result: out.result };
    },
    { errorMessage: '保存跨设备状态失败' },
  );
  if (emittedJobs) emitBridgeUpdate(userId, emittedJobs);
  return outResult;
}

function resolveAnchorMetaForJob(
  job: BridgeJob,
  anchors: readonly SessionAnchor[],
): { key: string; kind: SessionAnchorKind } | null {
  if (job.kind === 'l3_json' || job.kind === 'probe') return null;
  const explicitKey = job.sessionAnchorKey?.trim() || '';
  const key =
    explicitKey ||
    (job.kind === 'chat_turn'
      ? chatAnchorKey(
          job.chatScope || (job.taskId ? `task:${job.taskId}` : job.chatSurface || 'home'),
          job.chatSessionId || 'default',
          job.deviceId,
          job.agentId,
        )
      : job.taskId
        ? taskAnchorKey(job.taskId, job.deviceId, job.agentId)
        : '');
  if (!key) return null;

  if (key.startsWith('chat:')) {
    const isTaskScope = job.chatScope.startsWith('task:') || Boolean(job.taskId);
    return { key, kind: isTaskScope ? 'task_side_chat' : 'board_chat' };
  }

  if (job.sessionMode === 'fork_runtime') {
    return { key, kind: 'task_runtime_fork' };
  }
  const otherPrimary = job.taskId
    ? anchors.find(
        (a) =>
          a.taskId === job.taskId &&
          a.kind === 'task_primary' &&
          a.status === 'active' &&
          a.key !== key,
      )
    : undefined;
  return { key, kind: otherPrimary ? 'task_runtime_fork' : 'task_primary' };
}

function recordJobSessionAnchor(
  anchors: readonly SessionAnchor[],
  job: BridgeJob,
  rawConversationId: string | null | undefined,
  kb: Pick<KbSettings, 'taskMeta'>,
  opts?: { rotatedFromConversationId?: string | undefined; nowIso?: string | undefined },
): { anchors: SessionAnchor[]; changed: boolean; rotatedFrom: string; safeConvId: string } {
  if (job.kind === 'l3_json' || job.kind === 'probe') {
    return { anchors: [...anchors], changed: false, rotatedFrom: '', safeConvId: '' };
  }
  const safeConvId = isUsableConversationId(rawConversationId, [job.taskId, job.id])
    ? rawConversationId!.trim().slice(0, 120)
    : '';
  const rotatedFrom = isUsableConversationId(opts?.rotatedFromConversationId, [job.taskId, job.id, safeConvId])
    ? opts!.rotatedFromConversationId!.trim().slice(0, 120)
    : '';

  let next = [...anchors];
  let changed = false;

  if (rotatedFrom) {
    next = markSessionAnchorStatus(next, rotatedFrom, 'broken', '原会话已失效或被删除');
    changed = true;
  }

  if (safeConvId) {
    const meta = resolveAnchorMetaForJob(job, next);
    if (meta) {
      next = upsertSessionAnchor(next, {
        key: meta.key,
        kind: meta.kind,
        taskId: job.taskId,
        scope: job.chatScope,
        chatSessionId: job.chatSessionId,
        deviceId: job.deviceId,
        agentId: job.agentId,
        conversationId: safeConvId,
        parentConversationId: rotatedFrom || job.parentConversationId,
        parentTaskId: job.taskId ? (kb.taskMeta[job.taskId]?.parentId ?? '') : '',
        reason: rotatedFrom ? '原会话已失效，已自动轮换新会话' : job.sessionReason,
        nowIso: opts?.nowIso,
      });
      changed = true;
    }
  }

  return { anchors: next, changed, rotatedFrom, safeConvId };
}

export type DispatchJobSpec =
  | {
      kind: 'step_exec';
      taskId: string;
      taskTitle: string;
      stepId: string;
      stepTitle: string;
      cwd?: string | undefined;
      cwdMode?: BridgeCwdMode | undefined;
      prompt?: string | undefined;
      recordSeconds?: number | undefined;
      allowOfflineQueue?: boolean | undefined;
      resumeConversationId?: string | undefined;
      parentConversationId?: string | undefined;
      sessionMode?: string | undefined;
      sessionReason?: string | undefined;
      sessionAnchorKey?: string | undefined;
      origin?: 'manual' | 'auto_schedule' | undefined;
    }
  | {
      kind: 'understand';
      taskId: string;
      taskTitle: string;
      prompt?: string | undefined;
      resumeConversationId?: string | undefined;
      parentConversationId?: string | undefined;
      sessionMode?: string | undefined;
      sessionReason?: string | undefined;
      sessionAnchorKey?: string | undefined;
      origin?: 'manual' | 'auto_schedule' | undefined;
    }
  | {
      kind: 'card_revise';
      taskId: string;
      taskTitle: string;
      stepId: string;
      stepTitle: string;
      itemIndex: number;
      prompt: string;
      citedMaterialIds?: string[] | undefined;
      resumeConversationId?: string | undefined;
      parentConversationId?: string | undefined;
      sessionMode?: string | undefined;
      sessionReason?: string | undefined;
      sessionAnchorKey?: string | undefined;
    }
  | {
      kind: 'chat_reply';
      surface: 'home' | 'tasks' | 'sop' | 'knowledge';
      scope: string;
      sessionId: string;
      taskId?: string | undefined;
      playbookId?: string | undefined;
      citedMaterialIds?: string[] | undefined;
      prompt: string;
      resumeConversationId?: string | undefined;
      parentConversationId?: string | undefined;
      sessionMode?: string | undefined;
      sessionReason?: string | undefined;
      sessionAnchorKey?: string | undefined;
    }
  | {
      kind: 'probe';
      cwd?: string | undefined;
      prompt: string;
      recordSeconds?: number | undefined;
    }
  | {
      kind: 'l3_json';
      callName: string;
      payloadText: string;
    };

export function buildBridgeJobFromSpec(
  spec: DispatchJobSpec,
  meta: {
    id?: string | undefined;
    device: BridgeDevice;
    agentId: string;
    agentLabel: string;
    model: string;
    deliveryMode: 'bridge_complete' | 'mcp_async';
    queueReason: string;
    progress: string;
    logs: string[];
    nowIso: string;
  },
): BridgeJob {
  const base = {
    id: meta.id ?? randomUUID(),
    deviceId: meta.device.id,
    deviceName: meta.device.name,
    agentId: meta.agentId,
    agentLabel: meta.agentLabel.slice(0, 120),
    model: meta.model,
    deliveryMode: meta.deliveryMode,
    parentConversationId: '',
    sessionMode: '',
    sessionReason: '',
    sessionAnchorKey: '',
    queueReason: meta.queueReason,
    status: 'queued' as const,
    createdAt: meta.nowIso,
    startedAt: '',
    finishedAt: '',
    progress: meta.progress,
    logs: meta.logs.slice(-BRIDGE_LOG_LIMIT),
    resultSummary: '',
    error: '',
    artifacts: [] as BridgeArtifact[],
  };

  switch (spec.kind) {
    case 'step_exec': {
      const resumeConv = (spec.resumeConversationId ?? '').trim().slice(0, 120);
      return {
        ...base,
        kind: 'task_step',
        cwd: (spec.cwd ?? '').trim().slice(0, 300),
        cwdMode: spec.cwdMode ?? 'direct',
        conversationId: resumeConv,
        resumeConversationId: resumeConv,
        parentConversationId: (spec.parentConversationId ?? '').trim().slice(0, 120),
        sessionMode: (spec.sessionMode ?? '').trim().slice(0, 40),
        sessionReason: (spec.sessionReason ?? '').trim().slice(0, 120),
        sessionAnchorKey: (spec.sessionAnchorKey ?? '').trim().slice(0, 240),
        triggeredBy:
          spec.origin === 'auto_schedule'
            ? '到点自动激活'
            : spec.allowOfflineQueue
              ? '主 AI 引擎接管'
              : '机主手动派发',
        ...(spec.origin ? { origin: spec.origin } : {}),
        taskId: spec.taskId,
        taskTitle: spec.taskTitle.slice(0, 120),
        stepId: spec.stepId,
        stepTitle: spec.stepTitle.slice(0, 120),
        chatScope: '',
        chatSessionId: '',
        chatSurface: '',
        playbookId: '',
        citedMaterialIds: [],
        prompt: (spec.prompt ?? '').trim().slice(0, 8000),
        ...(spec.recordSeconds !== undefined ? { recordSeconds: spec.recordSeconds } : {}),
      };
    }
    case 'understand': {
      const resumeConv = (spec.resumeConversationId ?? '').trim().slice(0, 120);
      return {
        ...base,
        kind: 'task_understand',
        cwd: '',
        cwdMode: 'direct',
        conversationId: resumeConv,
        resumeConversationId: resumeConv,
        parentConversationId: (spec.parentConversationId ?? '').trim().slice(0, 120),
        sessionMode: (spec.sessionMode ?? '').trim().slice(0, 40),
        sessionReason: (spec.sessionReason ?? '').trim().slice(0, 120),
        sessionAnchorKey: (spec.sessionAnchorKey ?? '').trim().slice(0, 240),
        triggeredBy: spec.origin === 'auto_schedule' ? '到点自动激活' : '主 AI 引擎接管',
        ...(spec.origin ? { origin: spec.origin } : {}),
        taskId: spec.taskId,
        taskTitle: spec.taskTitle.slice(0, 120),
        stepId: 'understand',
        stepTitle: '对齐理解与挑选 SOP',
        chatScope: '',
        chatSessionId: '',
        chatSurface: '',
        playbookId: '',
        citedMaterialIds: [],
        prompt: (spec.prompt ?? `任务「${spec.taskTitle}」需要梳理目标、列出已知信息和拟定/匹配 SOP。`).slice(0, 8000),
      };
    }
    case 'card_revise': {
      const resumeConv = (spec.resumeConversationId ?? '').trim().slice(0, 120);
      return {
        ...base,
        kind: 'task_revise',
        cwd: '',
        cwdMode: 'direct',
        conversationId: resumeConv,
        resumeConversationId: resumeConv,
        parentConversationId: (spec.parentConversationId ?? '').trim().slice(0, 120),
        sessionMode: (spec.sessionMode ?? '').trim().slice(0, 40),
        sessionReason: (spec.sessionReason ?? '').trim().slice(0, 120),
        sessionAnchorKey: (spec.sessionAnchorKey ?? '').trim().slice(0, 240),
        triggeredBy: '主 AI 引擎接管',
        taskId: spec.taskId,
        taskTitle: spec.taskTitle.slice(0, 120),
        stepId: spec.stepId.slice(0, 80),
        stepTitle: spec.stepTitle.slice(0, 120),
        itemIndex: spec.itemIndex,
        chatScope: '',
        chatSessionId: '',
        chatSurface: '',
        playbookId: '',
        citedMaterialIds: (spec.citedMaterialIds ?? []).slice(0, 20),
        prompt: spec.prompt.slice(0, 8000),
      };
    }
    case 'chat_reply': {
      const resumeConv = (spec.resumeConversationId ?? '').trim().slice(0, 120);
      return {
        ...base,
        kind: 'chat_turn',
        cwd: '',
        cwdMode: 'direct',
        conversationId: resumeConv,
        resumeConversationId: resumeConv,
        parentConversationId: (spec.parentConversationId ?? '').trim().slice(0, 120),
        sessionMode: (spec.sessionMode ?? '').trim().slice(0, 40),
        sessionReason: (spec.sessionReason ?? '').trim().slice(0, 120),
        sessionAnchorKey: (spec.sessionAnchorKey ?? '').trim().slice(0, 240),
        triggeredBy: '主 AI 引擎接管',
        taskId: spec.taskId ?? '',
        taskTitle: spec.playbookId ? `SOP:${spec.playbookId}` : '',
        stepId: '',
        stepTitle: spec.surface,
        chatScope: spec.scope.slice(0, 80),
        chatSessionId: spec.sessionId,
        chatSurface: spec.surface,
        playbookId: spec.playbookId ?? '',
        citedMaterialIds: (spec.citedMaterialIds ?? []).slice(0, 20),
        prompt: spec.prompt.slice(0, 8000),
      };
    }
    case 'probe': {
      return {
        ...base,
        kind: 'probe',
        cwd: (spec.cwd ?? '').trim().slice(0, 300),
        cwdMode: 'direct',
        conversationId: '',
        resumeConversationId: '',
        triggeredBy: '机主测试唤醒',
        taskId: '',
        taskTitle: '测试唤醒',
        stepId: '',
        stepTitle: meta.agentLabel.slice(0, 120),
        chatScope: '',
        chatSessionId: '',
        chatSurface: '',
        playbookId: '',
        citedMaterialIds: [],
        prompt: spec.prompt.slice(0, 8000),
        ...(spec.recordSeconds !== undefined ? { recordSeconds: spec.recordSeconds } : {}),
      };
    }
    case 'l3_json': {
      return {
        ...base,
        kind: 'l3_json',
        cwd: '',
        cwdMode: 'direct',
        conversationId: '',
        resumeConversationId: '',
        triggeredBy: 'L3 治理路由',
        taskId: '',
        taskTitle: `L3:${spec.callName}`.slice(0, 120),
        stepId: spec.callName.slice(0, 80),
        stepTitle: spec.callName.slice(0, 120),
        chatScope: '',
        chatSessionId: '',
        chatSurface: '',
        playbookId: '',
        citedMaterialIds: [],
        prompt: spec.payloadText.slice(0, 16000),
      };
    }
  }
}

function runnableQueuedJob(
  device: BridgeDevice,
  jobsForDevice: readonly BridgeJob[],
  nowMs = Date.now(),
): { runnable: BridgeJob | null; updatedJobs: BridgeJob[] } {
  const runningLocal = jobsForDevice.filter((j) => j.status === 'running' && j.deliveryMode !== 'mcp_async');
  const queuedOldestFirst = [...jobsForDevice].reverse().filter((j) => j.status === 'queued');
  let runnable: BridgeJob | null = null;
  const reasons = new Map<string, string>();

  const loadBlocked = device.maxLoadAvg > 0 && device.loadAvg !== undefined && device.loadAvg > device.maxLoadAvg;
  const memBlocked = device.minFreeMemMb > 0 && device.freeMemMb !== undefined && device.freeMemMb < device.minFreeMemMb;
  const slotsFull = runningLocal.length >= device.maxConcurrency;

  for (let i = 0; i < queuedOldestFirst.length; i += 1) {
    const q = queuedOldestFirst[i]!;
    if (!runnable && !loadBlocked && !memBlocked && !slotsFull) {
      const dirKey = q.cwdMode === 'direct' ? normalizeDirKey(q.cwd) : '';
      const dirBusy = !!dirKey && runningLocal.some((r) => r.cwdMode === 'direct' && normalizeDirKey(r.cwd) === dirKey);
      if (!dirBusy) {
        runnable = q;
        continue;
      }
    }
    reasons.set(q.id, computeJobQueueReason(device, runningLocal, i, q, nowMs));
  }

  const updatedJobs = jobsForDevice.map((j) => {
    const reason = reasons.get(j.id);
    if (reason === undefined || reason === j.queueReason) return j;
    return { ...j, queueReason: reason, progress: reason };
  });
  return { runnable, updatedJobs };
}

export async function reapStaleBridgeJobs({ db, userId }: Caller, nowMs = Date.now()): Promise<number> {
  if (!bridgeSupported()) return 0;
  const nowIso = new Date(nowMs).toISOString();
  const reaped = await mutateBridge(db, userId, (bridge) => {
    const stale = bridge.jobs.filter((j) => isBridgeJobStale(j, nowMs));
    if (!stale.length) return { result: [] as BridgeJob[] };
    const staleIds = new Set(stale.map((j) => j.id));
    const failedToNotify: BridgeJob[] = [];
    const jobs = bridge.jobs.map((j) => {
      if (!staleIds.has(j.id)) return j;
      const failed: BridgeJob = {
        ...j,
        status: 'failed',
        finishedAt: nowIso,
        queueReason: '',
        progress: '等待外部会话回传超时',
        error:
          j.deliveryMode === 'mcp_async'
            ? '等待 Antigravity 回传超时（超过 30 分钟），已释放工作台等待锁；桌面会话记录已保留，可重试或改用内置 DeepSeek'
            : '外部设备执行超时（超过 30 分钟），已释放等待锁，可重新派发',
        logs: [...j.logs, `${nowIso.slice(11, 19)} 超时自动释放等待锁（桌面会话保留）`].slice(-BRIDGE_LOG_LIMIT),
      };
      failedToNotify.push(failed);
      return failed;
    });
    return { bridge: { jobs }, result: failedToNotify };
  });
  if (!reaped.length) return 0;
  for (const f of reaped) notifyJobFinished(f);
  for (const sj of reaped) {
    if (sj.origin === 'auto_schedule') {
      await markAutoActivationRunFailed(db, userId, sj.id, sj.error || '执行超时', nowIso);
    }
    if ((sj.kind === 'task_understand' || sj.kind === 'task_step') && sj.taskId) {
      const expectedWork = sj.kind === 'task_understand' ? 'understand' : sj.stepId;
      const row = await db.from('workbench_tasks').select('revision,state').eq('id', sj.taskId).maybeSingle();
      const st = row.data ? upgradeState(row.data.state) : null;
      if (row.data && expectedWork && st?.working === expectedWork) {
        await agentFailTaskWork(
          { db, userId },
          { taskId: sj.taskId, revision: row.data.revision, message: '等待外部会话回传超时，已释放等待锁，可重试或手动改用内置模型' },
        ).catch(() => undefined);
      }
      await enqueueOwnerNotification(db, userId, {
        kind: 'step_failed',
        taskId: sj.taskId,
        taskTitle: sj.taskTitle,
        stepId: expectedWork,
        stepTitle: sj.stepTitle,
        error: sj.error || '等待外部会话回传超时，已释放等待锁',
        ...(sj.origin ? { origin: sj.origin } : {}),
      });
    }
  }
  return reaped.length;
}

/**
 * 对齐“任务其实已入库、但 bridge.jobs 仍显示 running/queued”的脱节状态：
 * 典型场景：MCP / 本地直连已提交理解或步骤成果，或任务已被删除，但跨设备任务行未及时落终态，
 * 导致切页返回时仍一直转圈。
 */
export async function reconcileSettledBridgeJobs({ db, userId }: Caller, nowMs = Date.now()): Promise<number> {
  if (!bridgeSupported()) return 0;
  const snap = await readBridge(db);
  const candidates = snap.jobs.filter(
    (j) =>
      (j.status === 'running' || j.status === 'queued') &&
      (j.kind === 'task_understand' || j.kind === 'task_step') &&
      Boolean(j.taskId),
  );
  if (!candidates.length) return 0;

  const taskIds = [...new Set(candidates.map((j) => j.taskId))];
  const taskRes = await db.from('workbench_tasks').select('id,state').in('id', taskIds);
  if (taskRes.error) return 0;
  const byId = new Map((taskRes.data ?? []).map((r) => [r.id, upgradeState(r.state)]));

  const settlements = new Map<string, { status: 'done' | 'cancelled'; progress: string; summary: string }>();
  for (const j of candidates) {
    const st = byId.get(j.taskId);
    if (!st) {
      settlements.set(j.id, { status: 'cancelled', progress: '对应任务已不存在', summary: '' });
      continue;
    }
    if (j.kind === 'task_understand') {
      if (st.understanding.ready || st.status !== 'confirming') {
        settlements.set(j.id, {
          status: 'done',
          progress: '已完成理解，状态已自动对齐',
          summary: st.understanding.goal || j.taskTitle || '已完成理解',
        });
      }
    } else if (j.kind === 'task_step') {
      const hasOut = st.outputs.some((o) => o.stepId === j.stepId);
      const stepDone = st.steps.find((s) => s.id === j.stepId)?.status === 'done';
      if (hasOut || stepDone || st.status === 'done') {
        const out = st.outputs.find((o) => o.stepId === j.stepId);
        settlements.set(j.id, {
          status: 'done',
          progress: '步骤成果已入库，状态已自动对齐',
          summary: out?.summary || out?.title || j.stepTitle || '已完成步骤',
        });
      }
    }
  }
  if (!settlements.size) return 0;

  const nowIso = new Date(nowMs).toISOString();
  const updated = await mutateBridge(db, userId, (bridge, kb) => {
    const settledList: BridgeJob[] = [];
    let nextAnchors = kb.sessionAnchors;
    let anchorsChanged = false;
    const jobs = bridge.jobs.map((j) => {
      const patch = settlements.get(j.id);
      if (!patch || (j.status !== 'running' && j.status !== 'queued')) return j;
      const next: BridgeJob = {
        ...j,
        status: patch.status,
        finishedAt: nowIso,
        queueReason: '',
        progress: patch.progress,
        ...(patch.status === 'done' && patch.summary ? { resultSummary: patch.summary.slice(0, 2000) } : {}),
        logs: [...j.logs, `${nowIso.slice(11, 19)} ${patch.progress}`].slice(-BRIDGE_LOG_LIMIT),
      };
      if (patch.status === 'done' && next.conversationId) {
        const anc = recordJobSessionAnchor(nextAnchors, next, next.conversationId, kb, { nowIso });
        if (anc.changed) {
          nextAnchors = anc.anchors;
          anchorsChanged = true;
        }
      }
      settledList.push(next);
      return next;
    });
    return settledList.length
      ? { bridge: { jobs }, ...(anchorsChanged ? { sessionAnchors: nextAnchors } : {}), result: settledList }
      : { result: [] as BridgeJob[] };
  });
  for (const job of updated) notifyJobFinished(job);
  return updated.length;
}

export async function getPublicBridgeState({ db, userId }: Caller, nowMs = Date.now()): Promise<PublicBridgeState> {
  if (!bridgeSupported()) return { supported: false, devices: [], jobs: [], primaryEngine: DEFAULT_PRIMARY_ENGINE };
  await reapStaleBridgeJobs({ db, userId }, nowMs);
  await reconcileSettledBridgeJobs({ db, userId }, nowMs);
  const bridge = await readBridge(db);
  const merged = mergePresenceIntoDevices(userId, bridge.devices);
  return {
    supported: true,
    devices: toPublicBridgeDevices(merged, nowMs),
    jobs: bridge.jobs,
    primaryEngine: bridge.primaryEngine ?? DEFAULT_PRIMARY_ENGINE,
  };
}

export async function dispatchTaskStepToDevice(
  caller: Caller,
  input: {
    taskId: string;
    revision: number;
    deviceId: string;
    agentId: string;
    agentLabel?: string | undefined;
    model?: string | undefined;
    cwd?: string | undefined;
    cwdMode?: BridgeCwdMode | undefined;
    resumeConversationId?: string | undefined;
    forceFreshSession?: boolean | undefined;
    allowOfflineQueue?: boolean | undefined;
    prompt?: string | undefined;
    recordSeconds?: number | undefined;
  },
): Promise<{ job: BridgeJob }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持跨设备派发');
  const taskId = validUuid(input.taskId);
  const deviceId = validUuid(input.deviceId);

  const taskRes = await caller.db.from('workbench_tasks').select('id,title,revision,state').eq('id', taskId).maybeSingle();
  if (taskRes.error) throw new Error(taskRes.error.message);
  if (!taskRes.data) throw new Error('没找到这件任务');
  if (taskRes.data.revision !== input.revision) throw new Error('任务状态刚有更新，请刷新后再派发');

  let state = upgradeState(taskRes.data.state);
  if (state.sample) throw new Error('示例任务仅用于演示，不能派发给真实设备');
  if (state.status !== 'running') throw new Error('请先确认理解和 SOP 并开始任务，再派发给设备');
  if (state.paused) throw new Error('任务当前暂停中，请先点击继续');
  if (state.working !== null) {
    const snapBridge = await readBridge(caller.db);
    const existingActive = activeJobForStep(snapBridge.jobs, taskId, state.working);
    if (existingActive) {
      return { job: existingActive };
    }
    const unlocked = applyAction(state, { type: 'resume' });
    const rpcRes = await caller.db.rpc('apply_workbench_task', {
      p_id: taskId,
      p_revision: taskRes.data.revision,
      p_state: asJson(unlocked),
      p_action: 'resume',
      p_results: asJson([]),
    });
    if (rpcRes.error) throw new Error(`步骤「${state.working}」正在处理中，请刷新后再试`);
    state = unlocked;
  }
  if (state.decisions.some((d) => !d.resolved)) throw new Error('当前有待你确认的事项，请先在工作台处理后再继续');

  const step = pendingWork(state) ?? state.steps.find((x) => x.status !== 'done') ?? null;
  if (!step) throw new Error('当前没有可派发给设备的步骤');
  if ((RISKY_KINDS as readonly string[]).includes(step.kind)) {
    throw new Error('涉及对外发布、联系客户或花钱的步骤只能由你本人确认，不能派发给远程设备');
  }
  if (step.status === 'todo' && step.ask.trim()) {
    throw new Error('这一步开始前需要你先补充信息，请先填好补充后再派发');
  }
  if (state.outputs.some((o) => o.stepId === step.id)) {
    throw new Error('这一步已经生成了产出，请先确认或重做后再派发');
  }

  const { job: createdJob, createdNew } = await mutateBridge(caller.db, caller.userId, (bridge, kb) => {
    const merged = mergePresenceIntoDevices(caller.userId, bridge.devices);
    const device = merged.find((d) => d.id === deviceId && !d.revokedAt);
    if (!device) throw new Error('没找到目标设备，请先到「设置 → 跨设备连接」重新登记');

    const agentId = input.agentId.trim().slice(0, 80);
    const parentTaskId = kb.taskMeta[taskId]?.parentId ?? '';
    const decision = resolveSessionCascade({
      intent: 'task_step',
      taskId,
      stepId: step.id,
      deviceId,
      agentId,
      forceFreshSession: input.forceFreshSession,
      explicitResumeConversationId: input.resumeConversationId,
      parentTaskId,
      anchors: kb.sessionAnchors,
      jobs: bridge.jobs,
    });

    if (decision.existingActiveJob) {
      return { result: { job: decision.existingActiveJob, createdNew: false } };
    }
    if (decision.waitForPendingConvJob) {
      if (
        decision.waitForPendingConvJob.kind === 'task_step' &&
        decision.waitForPendingConvJob.stepId === step.id
      ) {
        return { result: { job: decision.waitForPendingConvJob, createdNew: false } };
      }
      throw new Error('同任务的首条会话正在启动中，请稍等几秒再执行下一步');
    }

    const online = isDeviceOnline(device);
    if (!online && !input.allowOfflineQueue) {
      throw new Error(`设备「${device.name}」当前离线，请确认对方电脑已启动桥接命令行（或勾选离线先排队）`);
    }

    const matchedAgent = device.agents.find((a) => a.id === input.agentId);
    if (online && matchedAgent && !matchedAgent.available) {
      const rtStatus = runtimeStatusOf(matchedAgent);
      const hint = matchedAgent.loginHint || matchedAgent.detail || '请先检查本机配置';
      if (rtStatus === 'unauthenticated') {
        throw new Error(`设备「${device.name}」上的「${matchedAgent.label}」尚未登录授权：${hint}`);
      }
      if (rtStatus === 'offline' && input.agentId === 'agy-app') {
        throw new Error(`设备「${device.name}」未以官方 Sidecar 模式启动，无法拉起可见会话：${hint}`);
      }
      throw new Error(`设备「${device.name}」尚未检测到「${matchedAgent.label}」（${hint}）`);
    }

    const isAgyAgent = agentId === 'agy-app' || agentId === 'agy';
    const agyFallbackModel = bridge.primaryEngine?.model || DEFAULT_PRIMARY_ENGINE_MODEL;
    const model = assertAllowedBridgeModel(
      input.model !== undefined ? input.model : isAgyAgent ? agyFallbackModel : '',
      isAgyAgent ? agyFallbackModel : '',
    );
    const cwd = (input.cwd ?? step.executor?.cwd ?? '').trim().slice(0, 300);
    const cwdMode: BridgeCwdMode = input.cwdMode ?? step.executor?.cwdMode ?? 'direct';
    const deliveryMode = agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
    const now = new Date().toISOString();
    const recordSeconds =
      agentId === 'screen-record'
        ? Math.min(BRIDGE_RECORD_SEC_MAX, Math.max(BRIDGE_RECORD_SEC_MIN, Math.round(input.recordSeconds ?? 15)))
        : undefined;

    const runningOnDevice = bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
    const queuedAhead = bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
    const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd, cwdMode });

    const job = buildBridgeJobFromSpec(
      {
        kind: 'step_exec',
        taskId,
        taskTitle: taskRes.data!.title,
        stepId: step.id,
        stepTitle: step.title,
        cwd,
        cwdMode,
        prompt: input.prompt,
        recordSeconds,
        allowOfflineQueue: input.allowOfflineQueue,
        resumeConversationId: decision.resumeConversationId,
        parentConversationId: decision.parentConversationId,
        sessionMode: decision.mode,
        sessionReason: decision.reasonLabel,
        sessionAnchorKey: decision.anchorKey,
      },
      {
        device,
        agentId,
        agentLabel: input.agentLabel?.trim() || matchedAgent?.label || agentId,
        model,
        deliveryMode,
        queueReason,
        progress: queueReason,
        logs: [`${now.slice(11, 19)} ${online ? `已下发指令，正在唤醒「${device.name}」` : `设备离线，已入队列等「${device.name}」上线`}`],
        nowIso: now,
      },
    );

    const nextAnchors =
      decision.mode === 'rotate_explicit' && decision.parentConversationId
        ? markSessionAnchorStatus(kb.sessionAnchors, decision.parentConversationId, 'superseded', '机主手动换新会话')
        : undefined;

    const jobs = pruneBridgeJobs([job, ...bridge.jobs], BRIDGE_JOB_LIMIT);
    return {
      bridge: { jobs },
      ...(nextAnchors ? { sessionAnchors: nextAnchors } : {}),
      result: { job, createdNew: true },
    };
  });

  if (createdNew) {
    wakeDevice(caller.userId, deviceId);
    log('info', 'bridge.job_dispatched', { kind: 'task_step', agentId: createdJob.agentId });
  }
  return { job: createdJob };
}

export async function dispatchProbeJob(
  caller: Caller,
  input: { deviceId: string; agentId: string; agentLabel?: string | undefined; cwd?: string | undefined; prompt: string; recordSeconds?: number | undefined },
): Promise<{ job: BridgeJob }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持跨设备派发');
  const deviceId = validUuid(input.deviceId);
  const prompt = input.prompt.trim().slice(0, 8000);
  if (!prompt && input.agentId !== 'screen-record') throw new Error('请输入要执行的测试指令');

  const createdJob = await mutateBridge(caller.db, caller.userId, (bridge) => {
    const merged = mergePresenceIntoDevices(caller.userId, bridge.devices);
    const device = merged.find((d) => d.id === deviceId && !d.revokedAt);
    if (!device) throw new Error('没找到目标设备');
    if (!isDeviceOnline(device)) throw new Error(`设备「${device.name}」当前离线`);

    const matchedAgent = device.agents.find((a) => a.id === input.agentId);
    const now = new Date().toISOString();
    const recordSeconds =
      input.agentId === 'screen-record'
        ? Math.min(BRIDGE_RECORD_SEC_MAX, Math.max(BRIDGE_RECORD_SEC_MIN, Math.round(input.recordSeconds ?? 10)))
        : undefined;

    const probeAgentId = input.agentId.trim().slice(0, 80);
    const probeModel =
      probeAgentId === 'agy-app' || probeAgentId === 'agy'
        ? assertAllowedBridgeModel(bridge.primaryEngine?.model, DEFAULT_PRIMARY_ENGINE_MODEL)
        : '';

    const job = buildBridgeJobFromSpec(
      {
        kind: 'probe',
        cwd: input.cwd,
        prompt: prompt || '录制当前桌面操作演示视频并返回关键帧预览',
        recordSeconds,
      },
      {
        device,
        agentId: probeAgentId,
        agentLabel: input.agentLabel?.trim() || matchedAgent?.label || input.agentId,
        model: probeModel,
        deliveryMode: 'bridge_complete',
        queueReason: '等待设备领取…',
        progress: `已派发给 ${device.name}，等待领取…`,
        logs: [`${now.slice(11, 19)} 已下发测试指令`],
        nowIso: now,
      },
    );
    const jobs = pruneBridgeJobs([job, ...bridge.jobs], BRIDGE_JOB_LIMIT);
    return { bridge: { jobs }, result: job };
  });

  wakeDevice(caller.userId, deviceId);
  log('info', 'bridge.job_dispatched', { kind: 'probe', agentId: createdJob.agentId });
  return { job: createdJob };
}

export async function dispatchTaskUnderstandToDevice(
  caller: Caller,
  input: {
    taskId: string;
    revision: number;
    deviceId?: string | undefined;
    agentId?: string | undefined;
    model?: string | undefined;
    forceFreshSession?: boolean | undefined;
  },
): Promise<{ job: BridgeJob }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持外部接管');
  const taskId = validUuid(input.taskId);
  const taskRes = await caller.db.from('workbench_tasks').select('id,title,revision,state').eq('id', taskId).maybeSingle();
  if (taskRes.error) throw new Error(taskRes.error.message);
  if (!taskRes.data) throw new Error('没找到这件任务');
  let state = upgradeState(taskRes.data.state);
  if (state.sample) throw new Error('示例任务仅用于演示，不由外部设备接管');
  if (state.status !== 'confirming') throw new Error('任务不在等待理解阶段');
  if (!needsUnderstanding(state)) {
    if (!state.understanding.ready && state.working === 'understand') {
      const snapBridge = await readBridge(caller.db);
      const existingActive = activeJobForUnderstand(snapBridge.jobs, taskId);
      if (existingActive) {
        return { job: existingActive };
      }
      const unlocked = applyAction(state, { type: 'reunderstand' });
      const rpcRes = await caller.db.rpc('apply_workbench_task', {
        p_id: taskId,
        p_revision: taskRes.data.revision,
        p_state: asJson(unlocked),
        p_action: 'reunderstand',
        p_results: asJson([]),
      });
      if (rpcRes.error) throw new Error('任务理解锁释放失败，请刷新页面后重试');
      state = unlocked;
    } else {
      throw new Error('任务已完成理解或无需重新理解');
    }
  }

  const { job: createdJob, deviceId: targetDeviceId, createdNew } = await mutateBridge(caller.db, caller.userId, (bridge, kb) => {
    const { device, deviceId, agentId, matchedAgent, model, online } = pickTargetEngineDevice(caller.userId, bridge, input);
    const parentTaskId = kb.taskMeta[taskId]?.parentId ?? '';
    const decision = resolveSessionCascade({
      intent: 'task_understand',
      taskId,
      deviceId,
      agentId,
      forceFreshSession: input.forceFreshSession,
      parentTaskId,
      anchors: kb.sessionAnchors,
      jobs: bridge.jobs,
    });

    if (decision.existingActiveJob) {
      return { result: { job: decision.existingActiveJob, deviceId: decision.existingActiveJob.deviceId, createdNew: false } };
    }
    if (decision.waitForPendingConvJob) {
      return { result: { job: decision.waitForPendingConvJob, deviceId: decision.waitForPendingConvJob.deviceId, createdNew: false } };
    }

    const deliveryMode = agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
    const runningOnDevice = bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
    const queuedAhead = bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
    const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd: '', cwdMode: 'direct' });
    const now = new Date().toISOString();

    const job = buildBridgeJobFromSpec(
      {
        kind: 'understand',
        taskId,
        taskTitle: taskRes.data!.title,
        resumeConversationId: decision.resumeConversationId,
        parentConversationId: decision.parentConversationId,
        sessionMode: decision.mode,
        sessionReason: decision.reasonLabel,
        sessionAnchorKey: decision.anchorKey,
      },
      {
        device,
        agentId,
        agentLabel: matchedAgent?.label || agentId,
        model,
        deliveryMode,
        queueReason,
        progress: queueReason,
        logs: [`${now.slice(11, 19)} ${online ? `已委派给「${device.name}」处理对齐理解` : `设备离线，已排队等「${device.name}」上线`}`],
        nowIso: now,
      },
    );
    const nextAnchors =
      decision.mode === 'rotate_explicit' && decision.parentConversationId
        ? markSessionAnchorStatus(kb.sessionAnchors, decision.parentConversationId, 'superseded', '机主手动换新会话')
        : undefined;
    const jobs = pruneBridgeJobs([job, ...bridge.jobs], BRIDGE_JOB_LIMIT);
    return {
      bridge: { jobs },
      ...(nextAnchors ? { sessionAnchors: nextAnchors } : {}),
      result: { job, deviceId, createdNew: true },
    };
  });

  if (createdNew) {
    wakeDevice(caller.userId, targetDeviceId);
    log('info', 'bridge.job_dispatched', { kind: 'task_understand', agentId: createdJob.agentId });
  }
  return { job: createdJob };
}

export async function dispatchTaskReviseToDevice(
  caller: Caller,
  input: {
    taskId: string;
    stepId: string;
    itemIndex: number;
    instruction: string;
    materialIds?: string[] | undefined;
    images?: ImageRef[] | undefined;
    deviceId?: string | undefined;
    agentId?: string | undefined;
    model?: string | undefined;
    forceFreshSession?: boolean | undefined;
  },
): Promise<{ job: BridgeJob }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持外部接管');
  const taskId = validUuid(input.taskId);
  const instruction = input.instruction.trim().slice(0, 2000);
  if (!instruction && !input.materialIds?.length && !input.images?.length) throw new Error('请写下想让 AI 怎么修改这张卡片');

  const taskRes = await caller.db.from('workbench_tasks').select('id,title,revision,state').eq('id', taskId).maybeSingle();
  if (taskRes.error || !taskRes.data) throw new Error('没找到这件任务');
  const state = upgradeState(taskRes.data.state);
  const targetOut = state.outputs.find((o) => o.stepId === input.stepId);
  const targetItem = targetOut?.items[input.itemIndex];
  if (!targetOut || !targetItem) throw new Error('没找到要修改的成果卡片');

  const jobId = randomUUID();

  let citedText = '';
  if (input.materialIds?.length) {
    const citedRes = await caller.db
      .from('workbench_materials')
      .select('title,content')
      .is('deleted_at' as never, null)
      .in('id', input.materialIds.slice(0, 10));
    if (!citedRes.error && citedRes.data?.length) {
      citedText = citedRes.data
        .map((m) => `【${m.title}】\n${m.content.slice(0, 3000)}`)
        .join('\n\n')
        .slice(0, 8000);
    }
  }

  const { job: createdJob, deviceId: targetDeviceId, createdNew } = await mutateBridge(caller.db, caller.userId, (bridge, kb) => {
    const { device, deviceId, agentId, matchedAgent, model, online } = pickTargetEngineDevice(caller.userId, bridge, input);
    const parentTaskId = kb.taskMeta[taskId]?.parentId ?? '';
    const decision = resolveSessionCascade({
      intent: 'task_revise',
      taskId,
      stepId: input.stepId,
      itemIndex: input.itemIndex,
      deviceId,
      agentId,
      forceFreshSession: input.forceFreshSession,
      parentTaskId,
      anchors: kb.sessionAnchors,
      jobs: bridge.jobs,
    });
    if (decision.existingActiveJob) {
      return { result: { job: decision.existingActiveJob, deviceId: decision.existingActiveJob.deviceId, createdNew: false } };
    }
    if (decision.waitForPendingConvJob) {
      throw new Error('同任务的首条会话正在启动中，请稍等几秒再改卡');
    }

    const deliveryMode = agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
    const runningOnDevice = bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
    const queuedAhead = bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
    const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd: '', cwdMode: 'direct' });
    const now = new Date().toISOString();

    const promptParts = [
      `请帮机主修改未确认成果卡片「${targetItem.title}」（itemId: ${targetItem.id}）。`,
      instruction ? `机主的修改要求：${instruction}` : '请结合所附资料/图片完善这张卡片的内容。',
      citedText ? `引用资料：\n${citedText}` : '',
    ].filter(Boolean);

    const job = buildBridgeJobFromSpec(
      {
        kind: 'card_revise',
        taskId,
        taskTitle: taskRes.data!.title,
        stepId: input.stepId,
        stepTitle: `${targetOut.title} · 改卡`,
        itemIndex: input.itemIndex,
        prompt: promptParts.join('\n\n'),
        citedMaterialIds: input.materialIds,
        resumeConversationId: decision.resumeConversationId,
        parentConversationId: decision.parentConversationId,
        sessionMode: decision.mode,
        sessionReason: decision.reasonLabel,
        sessionAnchorKey: decision.anchorKey,
      },
      {
        id: jobId,
        device,
        agentId,
        agentLabel: matchedAgent?.label || agentId,
        model,
        deliveryMode,
        queueReason,
        progress: queueReason,
        logs: [`${now.slice(11, 19)} ${online ? `已下发改卡给「${device.name}」` : `设备离线，已排队等「${device.name}」上线`}`],
        nowIso: now,
      },
    );
    const nextAnchors =
      decision.mode === 'rotate_explicit' && decision.parentConversationId
        ? markSessionAnchorStatus(kb.sessionAnchors, decision.parentConversationId, 'superseded', '机主手动换新会话')
        : undefined;
    const jobs = pruneBridgeJobs([job, ...bridge.jobs], BRIDGE_JOB_LIMIT);
    return {
      bridge: { jobs },
      ...(nextAnchors ? { sessionAnchors: nextAnchors } : {}),
      result: { job, deviceId, createdNew: true },
    };
  });

  if (createdNew) {
    storePendingJobImages(jobId, input.images);
    // 顺手把单卡改写诉求留痕到任务右侧聊天记录里，避免改稿指令像黑盒一样消失
    try {
      const chatText = [
        `【改写第 ${input.itemIndex + 1} 张卡 · ${targetItem.title.slice(0, 60)}】${instruction || '按所附资料/图片完善内容'}`,
        input.materialIds?.length ? `（引用了 ${input.materialIds.length} 份资料）` : '',
        input.images?.length ? `（附了 ${input.images.length} 张图）` : '',
      ]
        .filter(Boolean)
        .join(' ');
      await caller.db.from('workbench_chat_messages').insert({
        owner_id: caller.userId,
        surface: 'tasks',
        role: 'user',
        content: chatText.slice(0, 4000),
        suggestions: asJson([]),
        task_id: taskId,
        created_at: createdJob.createdAt,
      });
    } catch {
      // 聊天留痕失败不阻断派发
    }
    wakeDevice(caller.userId, targetDeviceId);
    log('info', 'bridge.job_dispatched', { kind: 'task_revise', agentId: createdJob.agentId });
  }
  return { job: createdJob };
}

export async function dispatchChatTurnToDevice(
  caller: Caller,
  input: {
    surface: 'home' | 'tasks' | 'sop' | 'knowledge';
    scope: string;
    message: string;
    taskId?: string | null | undefined;
    playbookId?: string | null | undefined;
    sessionId?: string | null | undefined;
    sessionTitle?: string | undefined;
    materialIds?: string[] | undefined;
    images?: ImageRef[] | undefined;
    deviceId?: string | undefined;
    agentId?: string | undefined;
    model?: string | undefined;
    forceFreshSession?: boolean | undefined;
    isExplicitNewChat?: boolean | undefined;
    originConversationId?: string | undefined;
  },
): Promise<{
  job: BridgeJob;
  sessionId: string;
  userMessage: { id: string; surface: string; role: 'user' | 'ai'; content: string; created_at: string };
  chatSessions: ChatSessionRecord[];
}> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持外部接管对话');
  const rawMessage = input.message.trim();
  const matIds = input.materialIds?.slice(0, 10) ?? [];
  const imgs = input.images?.slice(0, 3) ?? [];
  if (!rawMessage && !matIds.length && !imgs.length) throw new Error('请先写下想说的话，或引用资料/附上图片');

  const displayUser = [
    rawMessage,
    matIds.length ? `（引用了 ${matIds.length} 份资料）` : '',
    imgs.length ? `（附了 ${imgs.length} 张图）` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const taskId = input.taskId ? validUuid(input.taskId) : null;
  const nowIso = new Date().toISOString();
  const ins = await caller.db
    .from('workbench_chat_messages')
    .insert({
      owner_id: caller.userId,
      surface: input.surface,
      role: 'user',
      content: displayUser.slice(0, 4000),
      suggestions: asJson([]),
      ...(taskId ? { task_id: taskId } : {}),
      created_at: nowIso,
    } as never)
    .select('id,surface,role,content,created_at')
    .single();
  if (ins.error || !ins.data) throw new Error('消息没有保存成功，请再试一次');

  const rawSid = input.sessionId?.trim() || '';
  const isExplicitNewChat = Boolean(input.isExplicitNewChat || rawSid === '__new__');
  const resolvedSessionId = !rawSid || rawSid === '__new__' || rawSid === '__legacy__' ? randomUUID().slice(0, 12) : rawSid;
  const jobId = randomUUID();

  const { job: createdJob, chatSessions: nextSessions, deviceId: targetDeviceId } = await mutateBridge(
    caller.db,
    caller.userId,
    (bridge, kb) => {
      const { device, deviceId, agentId, matchedAgent, model, online } = pickTargetEngineDevice(caller.userId, bridge, input);
      const decision = resolveSessionCascade({
        intent: 'chat_turn',
        taskId,
        scope: input.scope,
        chatSessionId: resolvedSessionId,
        isExplicitNewChat,
        deviceId,
        agentId,
        forceFreshSession: input.forceFreshSession,
        originConversationId: input.originConversationId,
        anchors: kb.sessionAnchors,
        jobs: bridge.jobs,
        chatSessions: kb.chatSessions,
      });
      if (decision.existingActiveJob) {
        throw new Error('上一个问题还在等 Antigravity 回复，请稍候或先中止');
      }

      let sessions = recordSessionMessages(kb.chatSessions, {
        sessionId: resolvedSessionId,
        scope: input.scope,
        title: input.sessionTitle?.trim() || makeSessionTitle(rawMessage || displayUser),
        messageIds: [ins.data!.id],
        at: nowIso,
        conversationId: decision.resumeConversationId || undefined,
        deviceId,
      });
      if (decision.mode === 'rotate_explicit') {
        sessions = sessions.map((s) =>
          s.scope === input.scope && s.id === resolvedSessionId && s.conversationId
            ? { ...s, conversationId: '' }
            : s,
        );
      }
      const nextAnchors =
        decision.mode === 'rotate_explicit' && decision.parentConversationId
          ? markSessionAnchorStatus(kb.sessionAnchors, decision.parentConversationId, 'superseded', '机主手动换新会话')
          : undefined;
      const deliveryMode = agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
      const runningOnDevice = bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
      const queuedAhead = bridge.jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
      const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd: '', cwdMode: 'direct' });

      const job = buildBridgeJobFromSpec(
        {
          kind: 'chat_reply',
          surface: input.surface,
          scope: input.scope,
          sessionId: resolvedSessionId,
          taskId: taskId ?? undefined,
          playbookId: input.playbookId ?? undefined,
          citedMaterialIds: matIds,
          prompt: displayUser,
          resumeConversationId: decision.resumeConversationId,
          parentConversationId: decision.parentConversationId,
          sessionMode: decision.mode,
          sessionReason: decision.reasonLabel,
          sessionAnchorKey: decision.anchorKey,
        },
        {
          id: jobId,
          device,
          agentId,
          agentLabel: matchedAgent?.label || agentId,
          model,
          deliveryMode,
          queueReason,
          progress: online ? queueReason : 'Antigravity 设备离线，已进入队列等待上线自动执行（绝不自动降级 DeepSeek）',
          logs: [`${nowIso.slice(11, 19)} ${online ? `已向「${device.name}」投递对话轮次` : `设备离线，对话已排队等「${device.name}」上线`}`],
          nowIso,
        },
      );
      const jobs = pruneBridgeJobs([job, ...bridge.jobs], BRIDGE_JOB_LIMIT);
      return {
        bridge: { jobs },
        chatSessions: sessions,
        ...(nextAnchors ? { sessionAnchors: nextAnchors } : {}),
        result: { job, chatSessions: sessions, deviceId },
      };
    },
  );

  storePendingJobImages(jobId, imgs);
  wakeDevice(caller.userId, targetDeviceId);
  log('info', 'bridge.job_dispatched', { kind: 'chat_turn', agentId: createdJob.agentId });
  return {
    job: createdJob,
    sessionId: resolvedSessionId,
    userMessage: {
      id: ins.data.id,
      surface: ins.data.surface,
      role: 'user',
      content: ins.data.content,
      created_at: ins.data.created_at,
    },
    chatSessions: nextSessions,
  };
}

function buildCompactL3PromptFallback(input: {
  name: string;
  system: string;
  schema: Record<string, unknown>;
  user: unknown;
}): string {
  const full = JSON.stringify({
    call: input.name,
    system: input.system,
    schema: input.schema,
    user: input.user,
  });
  if (full.length <= 15_500) return full;
  const userStr = JSON.stringify(input.user ?? {});
  const budget = Math.max(1000, 14_500 - input.system.length - JSON.stringify(input.schema).length);
  return JSON.stringify({
    call: input.name,
    system: input.system.slice(0, 4000),
    schema: input.schema,
    user: userStr.slice(0, budget),
  }).slice(0, 15_800);
}

export async function dispatchL3JsonToDevice(
  caller: Caller,
  input: {
    name: string;
    system: string;
    user: unknown;
    schema: Record<string, unknown>;
    model?: string | undefined;
  },
): Promise<{ job: BridgeJob; online: boolean }> {
  if (!bridgeSupported()) throw new Error('当前运行模式不支持外部 L3 调度');
  const now = new Date().toISOString();
  const jobId = randomUUID();
  const payloadText = buildCompactL3PromptFallback(input);

  const { job: createdJob, deviceId: targetDeviceId, online: isOnline } = await mutateBridge(
    caller.db,
    caller.userId,
    (bridge) => {
      const { device, deviceId, agentId, matchedAgent, model, online } = pickTargetEngineDevice(caller.userId, bridge, {
        model: input.model,
      });
      const job = buildBridgeJobFromSpec(
        {
          kind: 'l3_json',
          callName: input.name,
          payloadText,
        },
        {
          id: jobId,
          device,
          agentId,
          agentLabel: matchedAgent?.label || agentId,
          model,
          deliveryMode: 'bridge_complete',
          queueReason: online ? '等待 Antigravity 立即执行 L3 治理分析…' : 'Antigravity 设备离线',
          progress: online ? '已派发 L3 治理分析至 Antigravity…' : 'Antigravity 设备离线',
          logs: [`${now.slice(11, 19)} 已下发 L3 治理任务（${input.name}）`],
          nowIso: now,
        },
      );
      const jobs = pruneBridgeJobs([job, ...bridge.jobs], BRIDGE_JOB_LIMIT);
      return { bridge: { jobs }, result: { job, deviceId, online } };
    },
  );

  storeL3JobContext(jobId, {
    call: input.name,
    system: input.system,
    schema: input.schema,
    user: input.user,
  });
  if (isOnline) wakeDevice(caller.userId, targetDeviceId);
  log('info', 'bridge.job_dispatched', { kind: 'l3_json', call: input.name });
  return { job: createdJob, online: isOnline };
}

export async function cancelBridgeJob(
  caller: Caller,
  jobId: string,
  opts?: { forFallback?: boolean },
): Promise<void> {
  if (!bridgeSupported()) return;
  const id = validUuid(jobId);
  const now = new Date().toISOString();
  const forFallback = Boolean(opts?.forFallback);

  const cancelled = await mutateBridge(caller.db, caller.userId, (bridge) => {
    const hit = bridge.jobs.find((j) => j.id === id);
    if (!hit || (hit.status !== 'queued' && hit.status !== 'running')) {
      return { result: null as { cancelledJob: BridgeJob; targetDeviceId: string; taskToRelease: { taskId: string; stepId: string } | null } | null };
    }
    const taskToRelease =
      (hit.kind === 'task_step' || hit.kind === 'task_understand') && hit.taskId
        ? { taskId: hit.taskId, stepId: hit.kind === 'task_understand' ? 'understand' : hit.stepId }
        : null;
    let cancelledJob!: BridgeJob;
    const jobs = bridge.jobs.map((j) => {
      if (j.id !== id) return j;
      cancelledJob = {
        ...j,
        status: 'cancelled',
        finishedAt: now,
        progress: forFallback ? '已中止并改用内置 DeepSeek' : '已由机主中止',
        logs: [
          ...j.logs,
          `${now.slice(11, 19)} ${forFallback ? '机主切换为本次内置 DeepSeek 兜底' : '机主中止了本次等待'}`,
        ].slice(-BRIDGE_LOG_LIMIT),
      };
      return cancelledJob;
    });
    return { bridge: { jobs }, result: { cancelledJob, targetDeviceId: hit.deviceId, taskToRelease } };
  });

  if (!cancelled) return;
  notifyJobFinished(cancelled.cancelledJob);
  if (cancelled.taskToRelease) {
    const { taskId, stepId } = cancelled.taskToRelease;
    const row = await caller.db.from('workbench_tasks').select('revision,state').eq('id', taskId).maybeSingle();
    const st = row.data ? upgradeState(row.data.state) : null;
    if (row.data && st) {
      if (forFallback) {
        try {
          if (stepId === 'understand' && st.status === 'confirming' && (st.working === 'understand' || st.error)) {
            const next = applyAction(st, { type: 'reunderstand' });
            await caller.db.rpc('apply_workbench_task', {
              p_id: taskId,
              p_revision: row.data.revision,
              p_state: asJson(next),
              p_action: 'reunderstand',
              p_results: asJson([]),
            });
          } else if (stepId !== 'understand' && st.status === 'running' && (st.working === stepId || st.paused || st.error)) {
            const next = applyAction(st, { type: 'resume' });
            await caller.db.rpc('apply_workbench_task', {
              p_id: taskId,
              p_revision: row.data.revision,
              p_state: asJson(next),
              p_action: 'resume',
              p_results: asJson([]),
            });
          }
        } catch {
          /* best-effort release for builtin fallback */
        }
      } else if (st.working === stepId) {
        await agentFailTaskWork(caller, { taskId, revision: row.data.revision, message: '已中止外部设备执行' }).catch(() => undefined);
      }
    }
  }
  if (cancelled.targetDeviceId) wakeDevice(caller.userId, cancelled.targetDeviceId);
}

/** 清理已结束的跨设备执行记录（保留排队中和执行中） */
export async function clearFinishedBridgeJobs(caller: Caller): Promise<{ removed: number }> {
  if (!bridgeSupported()) return { removed: 0 };
  const removed = await mutateBridge(caller.db, caller.userId, (bridge) => {
    const kept = bridge.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    const count = bridge.jobs.length - kept.length;
    if (count <= 0) return { result: 0 };
    return { bridge: { jobs: kept }, result: count };
  });
  return { removed };
}

export async function syncTaskBridgeJob(
  caller: Caller,
  match: (j: BridgeJob) => boolean,
  outcome: 'done' | 'failed',
  summary: string,
  progressDone: string,
): Promise<BridgeJob | null> {
  if (!bridgeSupported()) return null;
  const now = new Date().toISOString();
  const cleanSummary = summary.trim().slice(0, 1000);

  const settledJob = await mutateBridge(caller.db, caller.userId, (bridge, kb) => {
    const hit = bridge.jobs.find((j) => (j.status === 'running' || j.status === 'queued') && match(j));
    if (!hit) return { result: null as BridgeJob | null };
    let nextJob!: BridgeJob;
    const jobs = bridge.jobs.map((j) => {
      if (j.id !== hit.id) return j;
      nextJob = {
        ...j,
        status: outcome,
        finishedAt: now,
        queueReason: '',
        progress: outcome === 'done' ? progressDone : '外部会话上报失败',
        ...(outcome === 'done'
          ? { resultSummary: cleanSummary || '已完成执行并经 MCP 写入工作台' }
          : { error: cleanSummary || '外部会话执行失败' }),
        logs: [
          ...j.logs,
          `${now.slice(11, 19)} ${outcome === 'done' ? progressDone : `外部会话失败：${cleanSummary}`}`,
        ].slice(-BRIDGE_LOG_LIMIT),
      };
      return nextJob;
    });
    const anc = recordJobSessionAnchor(kb.sessionAnchors, nextJob, nextJob.conversationId, kb, { nowIso: now });
    return {
      bridge: { jobs },
      ...(anc.changed ? { sessionAnchors: anc.anchors } : {}),
      result: nextJob,
    };
  });

  if (settledJob) {
    notifyJobFinished(settledJob);
    wakeDevice(caller.userId, settledJob.deviceId);
    log('info', 'bridge.job_synced_mcp', { outcome });
  }
  return settledJob;
}

export async function syncBridgeJobOnStepSettled(
  caller: Caller,
  input: { taskId: string; stepId: string; outcome: 'done' | 'failed'; summary: string },
): Promise<void> {
  const settledJob = await syncTaskBridgeJob(
    caller,
    (j) => j.kind === 'task_step' && j.taskId === input.taskId && j.stepId === input.stepId,
    input.outcome,
    input.summary,
    '已由外部会话经 MCP 交回成果',
  );
  if (input.outcome === 'failed') {
    if (settledJob?.origin === 'auto_schedule') {
      await markAutoActivationRunFailed(caller.db, caller.userId, settledJob.id, input.summary || '步骤执行失败');
    }
    await enqueueOwnerNotification(caller.db, caller.userId, {
      kind: 'step_failed',
      taskId: input.taskId,
      taskTitle: settledJob?.taskTitle || '',
      stepId: input.stepId,
      stepTitle: settledJob?.stepTitle || '',
      error: input.summary || '步骤执行失败已暂停',
      ...(settledJob?.origin ? { origin: settledJob.origin } : {}),
    });
    return;
  }
  try {
    const rowRes = await caller.db
      .from('workbench_tasks')
      .select('title,state')
      .eq('id', input.taskId)
      .maybeSingle();
    if (!rowRes.data) return;
    const st = upgradeState(rowRes.data.state);
    const taskTitle = rowRes.data.title || settledJob?.taskTitle || '';
    const stepObj = st.steps.find((s) => s.id === input.stepId);
    const stepTitle = stepObj?.title || settledJob?.stepTitle || '';
    if (st.status === 'waiting') {
      const pendingDecision = st.decisions.find((d) => !d.resolved);
      const notifyKind = pendingDecision?.kind === 'input' ? 'needs_input' : 'needs_review';
      await enqueueOwnerNotification(caller.db, caller.userId, {
        kind: notifyKind,
        taskId: input.taskId,
        taskTitle,
        stepId: input.stepId,
        stepTitle,
        summary: input.summary || pendingDecision?.title || '',
        ...(settledJob?.origin ? { origin: settledJob.origin } : {}),
      });
    } else if (st.status === 'done') {
      await enqueueOwnerNotification(caller.db, caller.userId, {
        kind: 'task_done',
        taskId: input.taskId,
        taskTitle,
        stepId: input.stepId,
        stepTitle,
        summary: input.summary || '',
        ...(settledJob?.origin ? { origin: settledJob.origin } : {}),
      });
    }
  } catch {
    // 通知入队失败绝不阻断步骤结算
  }
}

export async function syncBridgeJobOnUnderstandSettled(
  caller: Caller,
  input: { taskId: string; outcome: 'done' | 'failed'; summary: string },
): Promise<void> {
  const settledJob = await syncTaskBridgeJob(
    caller,
    (j) => j.kind === 'task_understand' && j.taskId === input.taskId,
    input.outcome,
    input.summary,
    '已由外部会话经 MCP 提交理解与方案',
  );
  if (input.outcome === 'failed') {
    if (settledJob?.origin === 'auto_schedule') {
      await markAutoActivationRunFailed(caller.db, caller.userId, settledJob.id, input.summary || '理解步骤失败');
    }
    await enqueueOwnerNotification(caller.db, caller.userId, {
      kind: 'step_failed',
      taskId: input.taskId,
      taskTitle: settledJob?.taskTitle || '',
      stepId: 'understand',
      stepTitle: '对齐理解与挑选 SOP',
      error: input.summary || '任务理解失败已暂停',
      ...(settledJob?.origin ? { origin: settledJob.origin } : {}),
    });
  } else if (settledJob?.origin === 'auto_schedule') {
    await enqueueOwnerNotification(caller.db, caller.userId, {
      kind: 'needs_review',
      taskId: input.taskId,
      taskTitle: settledJob.taskTitle,
      stepId: 'understand',
      stepTitle: '对齐理解与挑选 SOP',
      summary: input.summary || '已自动完成理解梳理，请在工作台确认后开始执行',
      origin: 'auto_schedule',
    });
  }
}

export async function syncBridgeJobOnReviseSettled(
  caller: Caller,
  input: { taskId: string; stepId: string; outcome: 'done' | 'failed'; summary: string },
): Promise<void> {
  const settledFromSync = await syncTaskBridgeJob(
    caller,
    (j) => j.kind === 'task_revise' && j.taskId === input.taskId && j.stepId === input.stepId,
    input.outcome,
    input.summary,
    '已由外部会话经 MCP 修改卡片',
  );
  // 把改卡结果与所属 Antigravity 会话号回写到任务聊天记录，方便溯源
  try {
    const settled =
      settledFromSync
      ?? (await readBridge(caller.db)).jobs.find(
        (j) => j.kind === 'task_revise' && j.taskId === input.taskId && j.stepId === input.stepId,
      );
    const cid = settled?.conversationId?.trim();
    const convHint = cid && cid !== input.taskId && cid !== settled?.id ? `（Antigravity 会话 ${cid.slice(0, 8)}）` : '';
    const msg =
      input.outcome === 'done'
        ? `已更新第 ${(settled?.itemIndex ?? 0) + 1} 张卡片${convHint}，直接在左侧卡片查看并确认即可。`
        : `卡片改写未完成${convHint}：${input.summary.slice(0, 200)}`;
    await caller.db.from('workbench_chat_messages').insert({
      owner_id: caller.userId,
      surface: 'tasks',
      role: 'ai',
      content: msg,
      suggestions: asJson([]),
      task_id: input.taskId,
      created_at: new Date().toISOString(),
    });
  } catch {
    // 聊天留痕失败不阻断主流程
  }
}

export async function claimNextJobForDevice(auth: BridgeAuthContext): Promise<{ job: BridgeJob; context?: unknown } | null> {
  await reapStaleBridgeJobs(auth.caller).catch(() => undefined);
  const now = new Date().toISOString();
  touchLivePresence(auth.caller.userId, auth.deviceId, now);

  const candidate = await mutateBridge(auth.caller.db, auth.caller.userId, (bridge) => {
    const mergedDevices = mergePresenceIntoDevices(auth.caller.userId, bridge.devices);
    const device = mergedDevices.find((d) => d.id === auth.deviceId && !d.revokedAt);
    if (!device) return { result: null as { job: BridgeJob; feishuReady: boolean } | null };

    const deviceJobs = bridge.jobs.filter((j) => j.deviceId === auth.deviceId);
    const { runnable, updatedJobs } = runnableQueuedJob(device, deviceJobs);
    const updatedMap = new Map(updatedJobs.map((j) => [j.id, j]));

    if (!runnable) {
      const changed = updatedJobs.some((u, idx) => u !== deviceJobs[idx]);
      if (changed) {
        const jobs = bridge.jobs.map((j) => updatedMap.get(j.id) ?? j);
        return { bridge: { jobs }, result: null as { job: BridgeJob; feishuReady: boolean } | null };
      }
      return { result: null as { job: BridgeJob; feishuReady: boolean } | null };
    }

    const claimed: BridgeJob = {
      ...runnable,
      status: 'running',
      startedAt: now,
      queueReason: '',
      progress: `${auth.deviceName} 已接单，准备执行…`,
      logs: [...runnable.logs, `${now.slice(11, 19)} 设备已领取任务`].slice(-BRIDGE_LOG_LIMIT),
    };
    const jobs = bridge.jobs.map((j) => (j.id === runnable.id ? claimed : (updatedMap.get(j.id) ?? j)));
    return { bridge: { jobs }, result: { job: claimed, feishuReady: device.feishuReady === true } };
  });

  if (!candidate) return null;
  const { job: claimedJob, feishuReady } = candidate;
  if (claimedJob.kind === 'probe') {
    return { job: claimedJob };
  }
  if (claimedJob.kind === 'l3_json') {
    const memCtx = consumeL3JobContext(claimedJob.id);
    if (memCtx) {
      return {
        job: claimedJob,
        context: memCtx,
      };
    }
    try {
      const parsed = JSON.parse(claimedJob.prompt) as Record<string, unknown>;
      return { job: claimedJob, context: parsed };
    } catch {
      return { job: claimedJob };
    }
  }

  const availableCapabilities = formatCapabilitiesForPrompt(
    resolveAvailableCapabilities({
      hasMcp: true,
      hasLocalBridge: true,
      connectedConnectors: feishuReady ? ['feishu'] : [],
    }),
  );

  try {
    if (claimedJob.kind === 'task_understand') {
      const rowRes = await auth.caller.db.from('workbench_tasks').select('revision').eq('id', claimedJob.taskId).maybeSingle();
      if (rowRes.error || !rowRes.data) throw new Error('没找到对应的工作台任务');
      const understandCtx = await agentClaimUnderstanding(auth.caller, { taskId: claimedJob.taskId, revision: rowRes.data.revision });
      return {
        job: claimedJob,
        context: {
          ...understandCtx,
          available_capabilities: availableCapabilities,
        },
      };
    }

    if (claimedJob.kind === 'task_revise') {
      const rowRes = await auth.caller.db.from('workbench_tasks').select('title,revision,state').eq('id', claimedJob.taskId).maybeSingle();
      if (rowRes.error || !rowRes.data) throw new Error('没找到对应的工作台任务');
      const st = upgradeState(rowRes.data.state);
      const out = st.outputs.find((o) => o.stepId === claimedJob.stepId);
      const item = out?.items[claimedJob.itemIndex ?? 0];
      if (!out || !item) throw new Error('对应草稿卡片已被确认或删除');
      const images = consumePendingJobImages(claimedJob.id);
      return {
        job: claimedJob,
        context: {
          task_id: claimedJob.taskId,
          revision: rowRes.data.revision,
          step_id: claimedJob.stepId,
          item_id: item.id,
          item_title: item.title,
          current_body: item.body,
          ...(images.length ? { images } : {}),
          available_capabilities: availableCapabilities,
        },
      };
    }

    if (claimedJob.kind === 'chat_turn') {
      const surface = claimedJob.chatSurface || claimedJob.stepTitle || 'tasks';
      const isTaskChat = claimedJob.chatScope.startsWith('task:') && !!claimedJob.taskId;
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const citedIds = claimedJob.citedMaterialIds.length
        ? claimedJob.citedMaterialIds.filter((id) => uuidRe.test(id))
        : (claimedJob.stepId ? claimedJob.stepId.split(',').map((x) => x.trim()).filter((id) => uuidRe.test(id)) : []);
      const [kbNow, chatRes, citedRes, sopsRes] = await Promise.all([
        readKb(auth.caller.db),
        (isTaskChat
          ? auth.caller.db.from('workbench_chat_messages').select('id,surface,role,content,created_at').eq('task_id', claimedJob.taskId)
          : auth.caller.db.from('workbench_chat_messages').select('id,surface,role,content,created_at').is('task_id', null)
        )
          .order('created_at', { ascending: false })
          .limit(30),
        citedIds.length
          ? auth.caller.db.from('workbench_materials').select('id,title,category,content').is('deleted_at' as never, null).in('id', citedIds)
          : Promise.resolve({ data: [], error: null }),
        auth.caller.db.from('workbench_playbooks').select('id,title,status,purpose').order('created_at', { ascending: false }).limit(30),
      ]);
      const sess = kbNow.chatSessions.find((s) => s.scope === claimedJob.chatScope && s.id === claimedJob.chatSessionId);
      const rawHistory = chatRes.data ?? [];
      const scopedHistory = (sess ? rawHistory.filter((m) => sess.messageIds.includes(m.id)) : rawHistory)
        .slice(0, 12)
        .reverse()
        .map((m) => ({ role: m.role, content: m.content.slice(0, 800) }));

      let taskSnapshot: unknown = undefined;
      if (claimedJob.taskId) {
        const tRow = await auth.caller.db.from('workbench_tasks').select('id,title,revision,state').eq('id', claimedJob.taskId).maybeSingle();
        if (tRow.data) {
          const ts = upgradeState(tRow.data.state);
          taskSnapshot = {
            id: tRow.data.id,
            title: tRow.data.title,
            revision: tRow.data.revision,
            status: ts.status,
            goal: ts.understanding.goal,
            steps: ts.steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
          };
        }
      }
      const images = consumePendingJobImages(claimedJob.id);
      return {
        job: claimedJob,
        context: {
          surface,
          scope: claimedJob.chatScope,
          sessionId: claimedJob.chatSessionId,
          playbookId: claimedJob.playbookId || (claimedJob.taskTitle.startsWith('SOP:') ? claimedJob.taskTitle.slice(4) : ''),
          history: scopedHistory,
          citedMaterials: (citedRes.data ?? []).map((m) => ({ id: m.id, title: m.title, category: m.category, content: m.content.slice(0, 6000) })),
          playbooks: sopsRes.data ?? [],
          ...(taskSnapshot ? { task: taskSnapshot } : {}),
          ...(images.length ? { images } : {}),
        },
      };
    }

    const rowRes = await auth.caller.db.from('workbench_tasks').select('revision').eq('id', claimedJob.taskId).maybeSingle();
    if (rowRes.error || !rowRes.data) throw new Error('没找到对应的工作台任务');
    const stepCtx = await agentClaimStep(auth.caller, { taskId: claimedJob.taskId, revision: rowRes.data.revision });
    return {
      job: claimedJob,
      context: {
        ...stepCtx,
        available_capabilities: availableCapabilities,
      },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : '认领任务步骤失败';
    const failAt = new Date().toISOString();
    const failedJob = await mutateBridge(auth.caller.db, auth.caller.userId, (bridge) => {
      let failed: BridgeJob | null = null;
      const jobs = bridge.jobs.map((j) => {
        if (j.id !== claimedJob.id) return j;
        failed = {
          ...j,
          status: 'failed',
          finishedAt: failAt,
          error: msg.slice(0, 500),
          progress: '认领步骤失败',
          logs: [...j.logs, `${failAt.slice(11, 19)} 认领失败：${msg}`].slice(-BRIDGE_LOG_LIMIT),
        };
        return failed;
      });
      return failed ? { bridge: { jobs }, result: failed } : { result: null as BridgeJob | null };
    });
    if (failedJob) {
      notifyJobFinished(failedJob);
      if (failedJob.origin === 'auto_schedule') {
        await markAutoActivationRunFailed(auth.caller.db, auth.caller.userId, failedJob.id, msg, failAt);
      }
      if ((failedJob.kind === 'task_step' || failedJob.kind === 'task_understand') && failedJob.taskId) {
        await enqueueOwnerNotification(auth.caller.db, auth.caller.userId, {
          kind: 'step_failed',
          taskId: failedJob.taskId,
          taskTitle: failedJob.taskTitle,
          stepId: failedJob.kind === 'task_understand' ? 'understand' : failedJob.stepId,
          stepTitle: failedJob.stepTitle,
          error: msg,
          ...(failedJob.origin ? { origin: failedJob.origin } : {}),
        });
      }
    }
    wakeDevice(auth.caller.userId, auth.deviceId);
    return null;
  }
}

export async function reportBridgeProgress(
  auth: BridgeAuthContext,
  input: {
    jobId: string;
    progress?: string | undefined;
    logLine?: string | undefined;
    conversationId?: string | undefined;
    rotatedFromConversationId?: string | undefined;
    deliveryMode?: 'bridge_complete' | 'mcp_async' | undefined;
    agentTrace?: BridgeAgentTraceItem[] | undefined;
  },
): Promise<{ ok: true; cancelled: boolean; settled: boolean; status: BridgeJob['status'] | 'missing' }> {
  const id = validUuid(input.jobId);
  const now = new Date().toISOString();
  const res = await mutateBridge<{
    cancelled: boolean;
    settled: boolean;
    status: BridgeJob['status'] | 'missing';
  }>(auth.caller.db, auth.caller.userId, (bridge, kb) => {
    const hit = bridge.jobs.find((j) => j.id === id && j.deviceId === auth.deviceId);
    if (!hit) return { result: { cancelled: false, settled: true, status: 'missing' as const } };
    if (hit.status === 'cancelled') return { result: { cancelled: true, settled: true, status: 'cancelled' as const } };
    if (hit.status !== 'running') {
      const incomingTrace = input.agentTrace;
      const shouldTrace = Boolean(incomingTrace && incomingTrace.length > (hit.agentTrace?.length ?? 0));
      const anc =
        input.conversationId || input.rotatedFromConversationId
          ? recordJobSessionAnchor(kb.sessionAnchors, hit, input.conversationId, kb, {
              rotatedFromConversationId: input.rotatedFromConversationId,
              nowIso: now,
            })
          : { anchors: kb.sessionAnchors, changed: false, rotatedFrom: '', safeConvId: '' };
      if (shouldTrace || anc.changed) {
        const jobs = shouldTrace
          ? bridge.jobs.map((j) =>
              j.id === id && j.deviceId === auth.deviceId
                ? { ...j, agentTrace: incomingTrace!.slice(-BRIDGE_TRACE_LIMIT) }
                : j,
            )
          : undefined;
        return {
          ...(jobs ? { bridge: { jobs } } : {}),
          ...(anc.changed ? { sessionAnchors: anc.anchors } : {}),
          result: { cancelled: false, settled: true, status: hit.status },
        };
      }
      return { result: { cancelled: false, settled: true, status: hit.status } };
    }
    let updatedJob: BridgeJob = hit;
    const anc = recordJobSessionAnchor(kb.sessionAnchors, hit, input.conversationId, kb, {
      rotatedFromConversationId: input.rotatedFromConversationId,
      nowIso: now,
    });
    const jobs = bridge.jobs.map((j) => {
      if (j.id !== id || j.deviceId !== auth.deviceId || j.status !== 'running') return j;
      const logs = input.logLine?.trim()
        ? [...j.logs, `${now.slice(11, 19)} ${input.logLine.trim().slice(0, 360)}`].slice(-BRIDGE_LOG_LIMIT)
        : j.logs;
      const nextConv = anc.safeConvId
        ? anc.safeConvId
        : anc.rotatedFrom && j.conversationId === anc.rotatedFrom
          ? ''
          : j.conversationId;
      updatedJob = {
        ...j,
        ...(input.progress?.trim() ? { progress: input.progress.trim().slice(0, 300) } : {}),
        ...(nextConv !== j.conversationId ? { conversationId: nextConv } : {}),
        ...(anc.rotatedFrom
          ? {
              parentConversationId: anc.rotatedFrom,
              sessionMode: 'rotate_broken',
              sessionReason: '原会话已失效，已自动轮换新会话',
            }
          : {}),
        ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
        ...(input.agentTrace ? { agentTrace: input.agentTrace.slice(-BRIDGE_TRACE_LIMIT) } : {}),
        logs,
      };
      return updatedJob;
    });
    let nextChatSessions: ChatSessionRecord[] | undefined;
    if (anc.rotatedFrom && updatedJob.kind === 'chat_turn' && updatedJob.chatScope && updatedJob.chatSessionId) {
      const touched = kb.chatSessions.some(
        (s) => s.scope === updatedJob.chatScope && s.id === updatedJob.chatSessionId && s.conversationId === anc.rotatedFrom,
      );
      if (touched) {
        nextChatSessions = kb.chatSessions.map((s) =>
          s.scope === updatedJob.chatScope && s.id === updatedJob.chatSessionId && s.conversationId === anc.rotatedFrom
            ? { ...s, conversationId: anc.safeConvId }
            : s,
        );
      }
    }
    return {
      bridge: { jobs },
      ...(anc.changed ? { sessionAnchors: anc.anchors } : {}),
      ...(nextChatSessions ? { chatSessions: nextChatSessions } : {}),
      result: { cancelled: false, settled: false, status: 'running' as const },
    };
  });
  return { ok: true, ...res };
}

export const completeBridgeBodySchema = z.object({
  jobId: z.string().uuid(),
  title: z.string().min(1).max(160).optional(),
  summary: z.string().max(1000).default(''),
  items: z.array(z.object({ title: z.string().min(1).max(300), body: z.string().min(1).max(60000), materialIds: z.array(z.string()).max(20).optional() })).max(20).default([]),
  questions: z.array(z.string().max(500)).max(10).default([]),
  artifacts: z.array(bridgeArtifactSchema).max(20).default([]),
  previewImage: imageRefSchema.extend({ dataUrl: imageRefSchema.shape.dataUrl.max(ITEM_IMAGE_MAX_URL) }).optional(),
  conversationId: z.string().max(120).optional(),
  rotatedFromConversationId: z.string().max(120).optional(),
  agentTrace: z.array(bridgeAgentTraceItemSchema).max(BRIDGE_TRACE_LIMIT).optional(),
  understanding: z.record(z.string(), z.unknown()).optional(),
  chatReply: z.record(z.string(), z.unknown()).optional(),
  bypassed_paths: z.array(z.string().min(1).max(200)).max(8).optional(),
  self_check_rounds: z.number().int().min(0).max(5).optional(),
});

async function attachPreviewImageBestEffort(db: Db, taskId: string, stepId: string, revision: number, img: ImageRef) {
  try {
    const rowRes = await db.from('workbench_tasks').select('state,revision').eq('id', taskId).maybeSingle();
    if (!rowRes.data || rowRes.data.revision !== revision) return;
    const state = upgradeState(rowRes.data.state);
    const firstItem = state.outputs.find((o) => o.stepId === stepId)?.items[0];
    if (!firstItem) return;
    const next = applyAction(state, { type: 'itemImages', stepId, itemId: firstItem.id, images: [img] });
    await db.rpc('apply_workbench_task', {
      p_id: taskId,
      p_revision: revision,
      p_state: asJson(next),
      p_action: 'itemImages',
      p_results: asJson([]),
    });
  } catch {
    /* 预览图挂接失败不影响已入库的成果 */
  }
}

export async function completeBridgeJob(
  auth: BridgeAuthContext,
  input: z.infer<typeof completeBridgeBodySchema>,
): Promise<{ ok: true; status: 'done' | 'cancelled'; stepResult?: unknown }> {
  const now = new Date().toISOString();
  const bridgeSnapshot = await readBridge(auth.caller.db);
  const job = bridgeSnapshot.jobs.find((j) => j.id === input.jobId && j.deviceId === auth.deviceId);
  if (!job) throw new Error('没找到对应的派发任务');
  if (job.status === 'cancelled') return { ok: true, status: 'cancelled' };
  if (job.status === 'done') return { ok: true, status: 'done' };

  const summary = (input.summary || input.items[0]?.body.slice(0, 240) || '已完成执行').trim().slice(0, 1000);
  let stepResult: unknown = undefined;

  if (job.kind === 'task_step') {
    const rowRes = await auth.caller.db.from('workbench_tasks').select('revision').eq('id', job.taskId).maybeSingle();
    if (rowRes.error || !rowRes.data) throw new Error('没找到对应的工作台任务');
    const items = input.items.length
      ? input.items
      : [{ title: (input.title || `${job.stepTitle || '远程执行'}结果`).slice(0, 300), body: summary || '设备已完成执行' }];
    try {
      const submitted = await agentSubmitStepOutput(auth.caller, {
        taskId: job.taskId,
        revision: rowRes.data.revision,
        stepId: job.stepId,
        title: (input.title || `${job.stepTitle}（${auth.deviceName}）`).slice(0, 160),
        summary,
        items,
        questions: input.questions,
        agentName: `${auth.deviceName} · ${job.agentLabel || job.agentId}`,
        ...(input.bypassed_paths !== undefined ? { bypassedPaths: input.bypassed_paths } : {}),
        ...(input.self_check_rounds !== undefined ? { selfCheckRounds: input.self_check_rounds } : {}),
      });
      stepResult = submitted;
      if (input.previewImage) {
        await attachPreviewImageBestEffort(auth.caller.db, job.taskId, job.stepId, submitted.revision, input.previewImage);
      }
    } catch (e) {
      const msg = e instanceof AgentError || e instanceof Error ? e.message : '交回步骤产出失败';
      await failBridgeJob(auth, { jobId: job.id, message: msg });
      throw new Error(msg);
    }
  } else if (job.kind === 'task_understand' && job.taskId) {
    const rowRes = await auth.caller.db.from('workbench_tasks').select('revision,state').eq('id', job.taskId).maybeSingle();
    const st = rowRes.data ? upgradeState(rowRes.data.state) : null;
    if (rowRes.data && st && !st.understanding.ready && st.status === 'confirming') {
      const rawText = input.items[0]?.body || summary;
      let parsed: Record<string, unknown> | null = input.understanding ?? null;
      if (!parsed && rawText) {
        try {
          const obj = JSON.parse(rawText);
          if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>;
        } catch { /* plain text fallback */ }
      }
      const strArr = (v: unknown, max: number) => (Array.isArray(v) ? v.map(String).slice(0, max) : undefined);
      const execMode = parsed?.['execution_mode'] === 'skill' || parsed?.['execution_mode'] === 'sop'
        ? (parsed['execution_mode'] as 'skill' | 'sop')
        : undefined;
      const priority =
        parsed?.['priority'] === 'low' || parsed?.['priority'] === 'medium' || parsed?.['priority'] === 'high'
          ? (parsed['priority'] as 'low' | 'medium' | 'high')
          : undefined;
      const horizon =
        parsed?.['horizon'] === 'short' || parsed?.['horizon'] === 'long'
          ? (parsed['horizon'] as 'short' | 'long')
          : undefined;
      const moreQuestions = strArr(parsed?.['more_questions'], 6);
      const materialIds = strArr(parsed?.['material_ids'], 100);
      await agentSubmitUnderstanding(auth.caller, {
        taskId: job.taskId,
        revision: rowRes.data.revision,
        title: typeof parsed?.['title'] === 'string' && parsed['title'].trim() ? parsed['title'].trim() : (job.taskTitle || '任务'),
        goal: typeof parsed?.['goal'] === 'string' && parsed['goal'].trim() ? parsed['goal'].trim() : rawText.slice(0, 1000),
        known: strArr(parsed?.['known'], 30) ?? [],
        deliverables: strArr(parsed?.['deliverables'], 30) ?? [job.taskTitle || '产出成果'],
        question: typeof parsed?.['question'] === 'string' ? parsed['question'] : null,
        question_why: typeof parsed?.['question_why'] === 'string' ? parsed['question_why'] : '',
        options: strArr(parsed?.['options'], 6) ?? [],
        ...(moreQuestions?.length ? { more_questions: moreQuestions } : {}),
        playbook: typeof parsed?.['playbook'] === 'string' ? parsed['playbook'] : null,
        ...(typeof parsed?.['adapt'] === 'boolean' ? { adapt: parsed['adapt'] } : {}),
        ...(execMode ? { execution_mode: execMode } : {}),
        ...(typeof parsed?.['sop_title'] === 'string' ? { sop_title: parsed['sop_title'] } : {}),
        ...(typeof parsed?.['sop_why'] === 'string' ? { sop_why: parsed['sop_why'] } : {}),
        ...(Array.isArray(parsed?.['steps']) ? { steps: parsed['steps'] as never } : {}),
        ...(Array.isArray(parsed?.['proposed_skills']) ? { proposed_skills: parsed['proposed_skills'] as never } : {}),
        ...(materialIds?.length ? { material_ids: materialIds } : {}),
        ...(Array.isArray(parsed?.['known_basis']) ? { known_basis: parsed['known_basis'] as never } : {}),
        ...(Array.isArray(parsed?.['ask_checks']) ? { ask_checks: parsed['ask_checks'] as never } : {}),
        ...(typeof parsed?.['project'] === 'string' ? { project: parsed['project'] } : {}),
        ...(priority ? { priority } : {}),
        ...(horizon ? { horizon } : {}),
      }).catch(async (e) => {
        const msg = e instanceof Error ? e.message : '回传任务理解失败';
        await failBridgeJob(auth, { jobId: job.id, message: msg });
        throw new Error(msg);
      });
    }
  } else if (job.kind === 'task_revise' && job.taskId) {
    const rowRes = await auth.caller.db.from('workbench_tasks').select('revision,state').eq('id', job.taskId).maybeSingle();
    const st = rowRes.data ? upgradeState(rowRes.data.state) : null;
    const out = st?.outputs.find((o) => o.stepId === job.stepId);
    const item = out?.items[job.itemIndex ?? 0];
    const nextBody = (input.items[0]?.body || input.summary || '').trim();
    if (rowRes.data && item && nextBody) {
      await agentUpdateDraftItem(auth.caller, {
        taskId: job.taskId,
        revision: rowRes.data.revision,
        stepId: job.stepId,
        itemId: item.id,
        body: nextBody,
        ...(input.items[0]?.title ? { title: input.items[0].title } : {}),
      }).catch(async (e) => {
        const msg = e instanceof Error ? e.message : '回传改卡结果失败';
        await failBridgeJob(auth, { jobId: job.id, message: msg });
        throw new Error(msg);
      });
    }
  } else if (job.kind === 'chat_turn') {
    const rawChat = input.chatReply;
    const replyText = (
      (typeof rawChat?.['reply'] === 'string' ? rawChat['reply'] : '') ||
      input.items[0]?.body ||
      summary ||
      ''
    ).trim();
    if (replyText) {
      await postWorkbenchReply(
        auth.caller,
        postWorkbenchReplySchema.parse({
          ...(rawChat && typeof rawChat === 'object' ? rawChat : {}),
          jobId: job.id,
          reply: replyText,
          ...(input.conversationId?.trim() ? { conversationId: input.conversationId.trim() } : {}),
        }),
      ).catch(() => undefined);
    }
  }

  if (job.kind === 'l3_json') {
    storeL3JobResult(job.id, input.items[0]?.body || input.summary || '');
  }

  const finishedJob = await mutateBridge(auth.caller.db, auth.caller.userId, (bridge, kb) => {
    const target = bridge.jobs.find((j) => j.id === job.id);
    if (!target || target.status === 'cancelled') return { result: null as BridgeJob | null };
    const incomingConv = input.rotatedFromConversationId
      ? input.conversationId
      : (input.conversationId?.trim() || target.conversationId);
    const anc = recordJobSessionAnchor(kb.sessionAnchors, target, incomingConv, kb, {
      rotatedFromConversationId: input.rotatedFromConversationId,
      nowIso: now,
    });
    let doneJob: BridgeJob | null = null;
    const jobs = bridge.jobs.map((j) => {
      if (j.id !== job.id || j.status === 'cancelled' || j.status === 'done') return j;
      const nextConv = anc.safeConvId
        ? anc.safeConvId
        : anc.rotatedFrom && j.conversationId === anc.rotatedFrom
          ? ''
          : j.conversationId;
      doneJob = {
        ...j,
        status: 'done',
        finishedAt: now,
        queueReason: '',
        progress: '已完成',
        resultSummary: (job.kind === 'l3_json' ? (input.items[0]?.body || summary) : summary).slice(0, 2000),
        artifacts: input.artifacts,
        ...(nextConv !== j.conversationId ? { conversationId: nextConv } : {}),
        ...(anc.rotatedFrom
          ? {
              parentConversationId: anc.rotatedFrom,
              sessionMode: 'rotate_broken',
              sessionReason: '原会话已失效，已自动轮换新会话',
            }
          : {}),
        ...(input.agentTrace?.length ? { agentTrace: input.agentTrace.slice(-BRIDGE_TRACE_LIMIT) } : {}),
        logs: [...j.logs, `${now.slice(11, 19)} 执行完成并已回传`].slice(-BRIDGE_LOG_LIMIT),
      };
      return doneJob;
    });
    if (!doneJob && !anc.changed) return { result: null as BridgeJob | null };
    return {
      ...(doneJob ? { bridge: { jobs } } : {}),
      ...(anc.changed ? { sessionAnchors: anc.anchors } : {}),
      result: doneJob,
    };
  });
  if (finishedJob) notifyJobFinished(finishedJob);

  wakeDevice(auth.caller.userId, auth.deviceId);
  log('info', 'bridge.job_completed', { kind: job.kind, artifacts: input.artifacts.length });
  return { ok: true, status: 'done', ...(stepResult !== undefined ? { stepResult } : {}) };
}

export async function failBridgeJob(
  auth: BridgeAuthContext,
  input: { jobId: string; message: string; artifacts?: BridgeArtifact[] | undefined },
): Promise<{ ok: true }> {
  const id = validUuid(input.jobId);
  const now = new Date().toISOString();
  const message = (input.message.trim() || '设备执行失败').slice(0, 500);
  const { failedJob, taskIdToFail, stepIdToFail } = await mutateBridge(auth.caller.db, auth.caller.userId, (bridge) => {
    let taskFail = '';
    let stepFail = '';
    let failed: BridgeJob | null = null;
    const jobs = bridge.jobs.map((j) => {
      if (j.id !== id || j.deviceId !== auth.deviceId) return j;
      if (j.status === 'done' || j.status === 'cancelled') return j;
      if ((j.kind === 'task_step' || j.kind === 'task_understand') && j.taskId) {
        taskFail = j.taskId;
        stepFail = j.kind === 'task_understand' ? 'understand' : j.stepId;
      }
      failed = {
        ...j,
        status: 'failed',
        finishedAt: now,
        queueReason: '',
        progress: '执行失败',
        error: message,
        ...(input.artifacts?.length ? { artifacts: input.artifacts } : {}),
        logs: [...j.logs, `${now.slice(11, 19)} 失败：${message}`].slice(-BRIDGE_LOG_LIMIT),
      };
      return failed;
    });
    return failed
      ? { bridge: { jobs }, result: { failedJob: failed, taskIdToFail: taskFail, stepIdToFail: stepFail } }
      : { result: { failedJob: null as BridgeJob | null, taskIdToFail: '', stepIdToFail: '' } };
  });
  if (!failedJob) return { ok: true };
  notifyJobFinished(failedJob);

  if (failedJob.origin === 'auto_schedule') {
    await markAutoActivationRunFailed(auth.caller.db, auth.caller.userId, failedJob.id, message, now);
  }

  if (taskIdToFail) {
    const rowRes = await auth.caller.db.from('workbench_tasks').select('revision,state').eq('id', taskIdToFail).maybeSingle();
    const st = rowRes.data ? upgradeState(rowRes.data.state) : null;
    if (rowRes.data && st?.working === stepIdToFail) {
      await agentFailTaskWork(auth.caller, { taskId: taskIdToFail, revision: rowRes.data.revision, message }).catch(() => undefined);
    }
    await enqueueOwnerNotification(auth.caller.db, auth.caller.userId, {
      kind: 'step_failed',
      taskId: taskIdToFail,
      taskTitle: failedJob.taskTitle,
      stepId: stepIdToFail,
      stepTitle: failedJob.stepTitle,
      error: message,
      ...(failedJob.origin ? { origin: failedJob.origin } : {}),
    });
  }
  wakeDevice(auth.caller.userId, auth.deviceId);
  log('warn', 'bridge.job_failed', {});
  return { ok: true };
}

// ── 到点自动激活扫描 & 老板待验收主动推送队列 ────────────────────────────────────

const NOTIFY_DELIVERY_LEASE_MS = 30_000;
const notifyDeliveryLeases = new Map<string, number>();

export function resolveNotifyBaseUrl(requestUrl?: string): string {
  const configured = (process.env['VITE_PUBLIC_URL']?.trim() || PUBLIC_ORIGIN).replace(/\/+$/, '');
  if (configured) return configured;
  if (requestUrl) {
    try {
      return new URL(requestUrl).origin.replace(/\/+$/, '');
    } catch {
      /* ignore */
    }
  }
  if (serverAuthMode() === 'local') {
    const port = (process.env['PORT'] ?? '3300').trim() || '3300';
    return `http://localhost:${port}`;
  }
  return '';
}

async function markAutoActivationRunFailed(
  db: Db,
  userId: string,
  jobId: string,
  reason: string,
  nowIso = new Date().toISOString(),
): Promise<void> {
  if (!jobId) return;
  try {
    await mutateKb(
      db,
      userId,
      (kb) => {
        const idx = kb.autoActivation.runs.findIndex((r) => r.jobId === jobId);
        if (idx < 0) return { result: false };
        const cleanReason = sanitizeNotifyText(reason, 240);
        const runs = kb.autoActivation.runs.map((r, i) =>
          i === idx ? { ...r, status: 'failed' as const, reason: cleanReason, at: nowIso } : r,
        );
        return {
          patch: { autoActivation: { ...kb.autoActivation, runs } },
          result: true,
        };
      },
      { errorMessage: '记录自动激活失败状态出错' },
    );
  } catch {
    // 台账更新失败绝不阻断主流程
  }
}

export async function scanAndDispatchDueTasks(
  db: Db,
  userId: string,
  deviceId = '',
  nowMs = Date.now(),
  opts?: { force?: boolean },
): Promise<{ scanned: boolean; dispatched: BridgeJob[]; skipped: AutoActivationRun[] }> {
  if (!bridgeSupported()) return { scanned: false, dispatched: [], skipped: [] };

  const preKb = await readKb(db);
  if (!opts?.force && preKb.autoActivation.lastScanAt) {
    const lastTs = Date.parse(preKb.autoActivation.lastScanAt);
    if (Number.isFinite(lastTs) && nowMs - lastTs < AUTO_ACTIVATION_SCAN_INTERVAL_MS) {
      return { scanned: false, dispatched: [], skipped: [] };
    }
  }

  const metaEnabledIds = Object.entries(preKb.taskMeta)
    .filter(([, meta]) => meta.autoActivate?.enabled === true)
    .map(([tid]) => tid);

  const recentRes = await db
    .from('workbench_tasks')
    .select('id,title,revision,state')
    .order('updated_at', { ascending: false })
    .limit(200);
  if (recentRes.error) {
    log('warn', 'auto_activation_scan_failed', {});
    return { scanned: false, dispatched: [], skipped: [] };
  }

  const rowsById = new Map((recentRes.data ?? []).map((r) => [r.id, r]));
  const missingMetaIds = metaEnabledIds.filter((tid) => !rowsById.has(tid));
  if (missingMetaIds.length > 0) {
    const extraRes = await db
      .from('workbench_tasks')
      .select('id,title,revision,state')
      .in('id', missingMetaIds.slice(0, 100));
    if (!extraRes.error) {
      for (const r of extraRes.data ?? []) rowsById.set(r.id, r);
    }
  }

  const candidates: Array<{
    id: string;
    title: string;
    state: ReturnType<typeof upgradeState>;
  }> = [];
  for (const row of rowsById.values()) {
    const state = upgradeState(row.state);
    if (state.sample) continue;
    const metaCfg = preKb.taskMeta[row.id]?.autoActivate;
    const effectiveEnabled = metaCfg !== undefined && metaCfg !== null ? metaCfg.enabled : Boolean(state.autoActivate?.enabled);
    if (!effectiveEnabled) continue;
    candidates.push({ id: row.id, title: row.title, state });
  }

  const nowIso = new Date(nowMs).toISOString();
  type PendingAutoNotification = z.input<typeof ownerNotificationEventSchema>;
  type ScanOutcome = {
    scanned: boolean;
    dispatched: BridgeJob[];
    skipped: AutoActivationRun[];
    nextJobs: BridgeJob[] | null;
    notifications: PendingAutoNotification[];
  };
  let outcome: ScanOutcome;
  try {
    outcome = await mutateKb<ScanOutcome>(
      db,
      userId,
      (freshKb) => {
        if (!opts?.force && freshKb.autoActivation.lastScanAt) {
          const lastTs = Date.parse(freshKb.autoActivation.lastScanAt);
          if (Number.isFinite(lastTs) && nowMs - lastTs < AUTO_ACTIVATION_SCAN_INTERVAL_MS) {
            return {
              result: {
                scanned: false,
                dispatched: [] as BridgeJob[],
                skipped: [] as AutoActivationRun[],
                nextJobs: null as BridgeJob[] | null,
                notifications: [] as PendingAutoNotification[],
              },
            };
          }
        }

        const bridge = normalizeBridgeState(freshKb.bridge);
        const mergedDevices = mergePresenceIntoDevices(userId, bridge.devices);
        const onlineDeviceIds = new Set<string>();
        for (const d of mergedDevices) {
          if (!d.revokedAt && isDeviceOnline(d, nowMs)) onlineDeviceIds.add(d.id);
        }
        if (deviceId && mergedDevices.some((d) => d.id === deviceId && !d.revokedAt)) {
          onlineDeviceIds.add(deviceId);
        }

        const activeTaskIds = new Set<string>();
        for (const j of bridge.jobs) {
          if ((j.status === 'queued' || j.status === 'running') && j.taskId) activeTaskIds.add(j.taskId);
        }

        let runs = [...freshKb.autoActivation.runs];
        let jobs = [...bridge.jobs];
        const dispatched: BridgeJob[] = [];
        const skipped: AutoActivationRun[] = [];
        const notifications: PendingAutoNotification[] = [];

        const recordSkipOnce = (run: AutoActivationRun): boolean => {
          if (runs.some((r) => r.slotKey === run.slotKey && r.status === run.status)) return false;
          runs = pruneActivationRuns([run, ...runs], AUTO_ACTIVATION_RUN_LIMIT);
          skipped.push(run);
          return true;
        };

        for (const cand of candidates) {
          const meta = freshKb.taskMeta[cand.id];
          const decision = evaluateDueTaskActivation(
            {
              id: cand.id,
              title: cand.title,
              state: cand.state,
              startAt: meta?.startAt ?? null,
              workflowStatus: meta?.workflowStatus ?? null,
              autoActivate: meta?.autoActivate ?? null,
            },
            nowMs,
            runs,
            onlineDeviceIds,
            bridge.primaryEngine,
            activeTaskIds,
          );

          if (!decision.eligible) {
            if (
              decision.slotKey &&
              (decision.reason === 'skipped_offline' ||
                decision.reason === 'skipped_missed' ||
                decision.reason === 'requires_human')
            ) {
              const statusMap = {
                skipped_offline: 'skipped_offline',
                skipped_missed: 'skipped_missed',
                requires_human: 'skipped_human',
              } as const;
              const recorded = recordSkipOnce({
                slotKey: decision.slotKey,
                taskId: cand.id,
                stepId: decision.stepId ?? '',
                scheduleAt: decision.scheduleAt ?? '',
                status: statusMap[decision.reason],
                jobId: '',
                reason: sanitizeNotifyText(decision.detail, 240),
                at: nowIso,
              });
              if (decision.reason === 'requires_human' && recorded) {
                const stepObj = decision.stepId ? cand.state.steps.find((s) => s.id === decision.stepId) : undefined;
                notifications.push({
                  kind: 'needs_input',
                  taskId: cand.id,
                  taskTitle: cand.title,
                  stepId: decision.stepId ?? '',
                  stepTitle: stepObj?.title ?? '',
                  summary: decision.detail,
                  origin: 'auto_schedule',
                });
              }
            }
            continue;
          }

          const device = mergedDevices.find((d) => d.id === decision.targetDeviceId && !d.revokedAt);
          if (!device) {
            recordSkipOnce({
              slotKey: decision.slotKey,
              taskId: cand.id,
              stepId: decision.stepId,
              scheduleAt: decision.scheduleAt,
              status: 'skipped_offline',
              jobId: '',
              reason: '目标设备不存在或已吊销',
              at: nowIso,
            });
            continue;
          }

          const matchedAgent = device.agents.find((a) => a.id === decision.agentId);
          if (matchedAgent && !matchedAgent.available) {
            const rtStatus = runtimeStatusOf(matchedAgent);
            if (rtStatus === 'missing' || rtStatus === 'unauthenticated') {
              const failReason = sanitizeNotifyText(
                matchedAgent.loginHint || matchedAgent.detail || `执行器 ${decision.agentId} 不可用`,
                240,
              );
              const failRun: AutoActivationRun = {
                slotKey: decision.slotKey,
                taskId: cand.id,
                stepId: decision.stepId,
                scheduleAt: decision.scheduleAt,
                status: 'failed',
                jobId: '',
                reason: failReason,
                at: nowIso,
              };
              runs = pruneActivationRuns([failRun, ...runs], AUTO_ACTIVATION_RUN_LIMIT);
              skipped.push(failRun);
              notifications.push({
                kind: 'step_failed',
                taskId: cand.id,
                taskTitle: cand.title,
                stepId: decision.stepId,
                stepTitle: decision.stepTitle,
                error: failReason,
                origin: 'auto_schedule',
              });
              continue;
            }
          }

          try {
            const model = assertAllowedBridgeModel(decision.model, DEFAULT_PRIMARY_ENGINE_MODEL);
            const cascadeDecision = resolveSessionCascade({
              intent: decision.actionKind === 'task_understand' ? 'task_understand' : 'task_step',
              taskId: cand.id,
              stepId: decision.actionKind === 'task_step' ? decision.stepId : undefined,
              deviceId: device.id,
              agentId: decision.agentId,
              parentTaskId: meta?.parentId ?? '',
              anchors: freshKb.sessionAnchors,
              jobs,
            });
            if (cascadeDecision.existingActiveJob || cascadeDecision.waitForPendingConvJob) {
              continue;
            }
            const jobId = randomUUID();
            const deliveryMode = decision.agentId === 'agy-app' ? ('mcp_async' as const) : ('bridge_complete' as const);
            const runningOnDevice = jobs.filter((j) => j.deviceId === device.id && j.status === 'running');
            const queuedAhead = jobs.filter((j) => j.deviceId === device.id && j.status === 'queued').length;
            const queueReason = computeJobQueueReason(device, runningOnDevice, queuedAhead, { cwd: '', cwdMode: 'direct' }, nowMs);

            // 先原子写入幂等槽位锁，再入队 BridgeJob
            const dispatchedRun: AutoActivationRun = {
              slotKey: decision.slotKey,
              taskId: cand.id,
              stepId: decision.stepId,
              scheduleAt: decision.scheduleAt,
              status: 'dispatched',
              jobId,
              reason: '',
              at: nowIso,
            };
            runs = pruneActivationRuns([dispatchedRun, ...runs], AUTO_ACTIVATION_RUN_LIMIT);

            const job =
              decision.actionKind === 'task_understand'
                ? buildBridgeJobFromSpec(
                    {
                      kind: 'understand',
                      taskId: cand.id,
                      taskTitle: cand.title,
                      resumeConversationId: cascadeDecision.resumeConversationId,
                      parentConversationId: cascadeDecision.parentConversationId,
                      sessionMode: cascadeDecision.mode,
                      sessionReason: cascadeDecision.reasonLabel,
                      sessionAnchorKey: cascadeDecision.anchorKey,
                      origin: 'auto_schedule',
                    },
                    {
                      id: jobId,
                      device,
                      agentId: decision.agentId,
                      agentLabel: matchedAgent?.label || decision.agentId,
                      model,
                      deliveryMode,
                      queueReason,
                      progress: queueReason,
                      logs: [`${nowIso.slice(11, 19)} 到点自动激活：已委派给「${device.name}」梳理理解`],
                      nowIso,
                    },
                  )
                : buildBridgeJobFromSpec(
                    {
                      kind: 'step_exec',
                      taskId: cand.id,
                      taskTitle: cand.title,
                      stepId: decision.stepId,
                      stepTitle: decision.stepTitle,
                      allowOfflineQueue: false,
                      resumeConversationId: cascadeDecision.resumeConversationId,
                      parentConversationId: cascadeDecision.parentConversationId,
                      sessionMode: cascadeDecision.mode,
                      sessionReason: cascadeDecision.reasonLabel,
                      sessionAnchorKey: cascadeDecision.anchorKey,
                      origin: 'auto_schedule',
                    },
                    {
                      id: jobId,
                      device,
                      agentId: decision.agentId,
                      agentLabel: matchedAgent?.label || decision.agentId,
                      model,
                      deliveryMode,
                      queueReason,
                      progress: queueReason,
                      logs: [`${nowIso.slice(11, 19)} 到点自动激活：已派发给「${device.name}」执行只读/起草步骤`],
                      nowIso,
                    },
                  );

            jobs = pruneBridgeJobs([job, ...jobs], BRIDGE_JOB_LIMIT);
            activeTaskIds.add(cand.id);
            dispatched.push(job);
          } catch (err) {
            const errMsg = sanitizeNotifyText(err instanceof Error ? err.message : String(err), 240) || '到点自动派发异常';
            const failRun: AutoActivationRun = {
              slotKey: decision.slotKey,
              taskId: cand.id,
              stepId: decision.stepId,
              scheduleAt: decision.scheduleAt,
              status: 'failed',
              jobId: '',
              reason: errMsg,
              at: nowIso,
            };
            runs = pruneActivationRuns([failRun, ...runs], AUTO_ACTIVATION_RUN_LIMIT);
            skipped.push(failRun);
            notifications.push({
              kind: 'step_failed',
              taskId: cand.id,
              taskTitle: cand.title,
              stepId: decision.stepId,
              stepTitle: decision.stepTitle,
              error: errMsg,
              origin: 'auto_schedule',
            });
          }
        }

        return {
          patch: {
            autoActivation: { runs, lastScanAt: nowIso },
            ...(dispatched.length ? { bridge: { ...bridge, jobs } } : {}),
          },
          result: {
            scanned: true,
            dispatched,
            skipped,
            nextJobs: dispatched.length ? jobs : null,
            notifications,
          },
        };
      },
      { errorMessage: '扫描并派发到点任务失败' },
    );
  } catch (err) {
    const errMsg = sanitizeNotifyText(err instanceof Error ? err.message : String(err), 240) || '到点自动激活扫描失败';
    for (const cand of candidates.slice(0, 5)) {
      await enqueueOwnerNotification(
        db,
        userId,
        {
          kind: 'step_failed',
          taskId: cand.id,
          taskTitle: cand.title,
          stepId: '',
          stepTitle: '',
          error: errMsg,
          origin: 'auto_schedule',
        },
        { nowMs },
      ).catch(() => undefined);
    }
    throw err;
  }

  if (outcome.nextJobs) emitBridgeUpdate(userId, outcome.nextJobs);
  for (const job of outcome.dispatched) {
    wakeDevice(userId, job.deviceId);
    log('info', 'auto_activation_dispatched', {
      taskId: job.taskId,
      stepId: job.stepId,
      kind: job.kind,
      agentId: job.agentId,
    });
  }
  for (const notif of outcome.notifications) {
    await enqueueOwnerNotification(db, userId, notif, { nowMs }).catch(() => undefined);
  }
  return { scanned: outcome.scanned, dispatched: outcome.dispatched, skipped: outcome.skipped };
}

export async function enqueueOwnerNotification(
  db: Db,
  userId: string,
  event: OwnerNotificationEvent | z.input<typeof ownerNotificationEventSchema>,
  opts?: { baseUrl?: string | undefined; nowMs?: number | undefined },
): Promise<{ queued: boolean; reason: string; item: OwnerNotifyPending | null }> {
  try {
    const parsed = ownerNotificationEventSchema.parse(event);
    const nowMs = opts?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const baseUrl = opts?.baseUrl !== undefined ? opts.baseUrl : resolveNotifyBaseUrl();

    const out = await mutateKb(
      db,
      userId,
      (kb) => {
        const cfg = kb.ownerNotify;
        const decision = shouldEmitOwnerNotification(parsed, cfg.logs, cfg, nowMs);
        if (!decision.emit) {
          return {
            result: {
              queued: false,
              reason: decision.reason,
              item: null as OwnerNotifyPending | null,
              wakeDeviceIds: [] as string[],
            },
          };
        }

        const built = buildOwnerNotification(parsed, baseUrl);
        const id = randomUUID();
        const pendingItem: OwnerNotifyPending = {
          id,
          kind: built.kind,
          taskId: built.taskId,
          stepId: built.stepId,
          title: built.title,
          body: built.body,
          url: built.url,
          channels: {
            feishuBot: decision.sendFeishu,
            desktop: decision.sendDesktop,
            webhook: decision.sendWebhook,
          },
          feishuOpenId: cfg.channels.feishuBot.targetOpenId.trim(),
          webhookUrl: decision.sendWebhook ? cfg.channels.webhook.url.trim() : '',
          webhookPlatform: cfg.channels.webhook.platform,
          createdAt: nowIso,
        };

        const channelNames: string[] = [];
        if (decision.sendFeishu) channelNames.push('feishuBot');
        if (decision.sendDesktop) channelNames.push('desktop');
        if (decision.sendWebhook) channelNames.push('webhook');

        const logItem: OwnerNotifyLog = {
          id,
          kind: built.kind,
          taskId: built.taskId,
          stepId: built.stepId,
          title: built.title,
          status: 'queued',
          channels: channelNames,
          error: '',
          at: nowIso,
        };

        const nextPending = [...cfg.pending, pendingItem].slice(-OWNER_NOTIFY_PENDING_LIMIT);
        const nextLogs = pruneOwnerNotifyLogs([logItem, ...cfg.logs], OWNER_NOTIFY_LOG_LIMIT);
        const merged = mergePresenceIntoDevices(userId, kb.bridge.devices);
        const wakeDeviceIds = merged.filter((d) => !d.revokedAt && isDeviceOnline(d, nowMs)).map((d) => d.id);

        return {
          patch: {
            ownerNotify: {
              ...cfg,
              pending: nextPending,
              logs: nextLogs,
            },
          },
          result: {
            queued: true,
            reason: decision.reason,
            item: pendingItem,
            wakeDeviceIds,
          },
        };
      },
      { errorMessage: '写入老板通知队列失败' },
    );

    if (out.queued) {
      for (const devId of out.wakeDeviceIds) wakeDevice(userId, devId);
      log('info', 'owner_notify_queued', { kind: parsed.kind, taskId: parsed.taskId });
    }
    return { queued: out.queued, reason: out.reason, item: out.item };
  } catch {
    log('warn', 'owner_notify_enqueue_failed', {});
    return { queued: false, reason: 'error', item: null };
  }
}

export interface OwnerNotifyAckItem {
  id: string;
  status: 'sent' | 'failed' | 'skipped';
  channels?: string[] | undefined;
  error?: string | undefined;
}

export async function ackOwnerNotifications(
  db: Db,
  userId: string,
  results: readonly OwnerNotifyAckItem[],
  nowMs = Date.now(),
): Promise<{ ok: true; acked: number }> {
  if (!results.length) return { ok: true, acked: 0 };
  const nowIso = new Date(nowMs).toISOString();
  const byId = new Map(results.map((r) => [r.id, r]));

  for (const r of results) notifyDeliveryLeases.delete(r.id);

  await mutateKb(
    db,
    userId,
    (kb) => {
      const cfg = kb.ownerNotify;
      const pendingById = new Map(cfg.pending.map((p) => [p.id, p]));
      const nextPending = cfg.pending.filter((p) => !byId.has(p.id));

      const seenLogIds = new Set<string>();
      const updatedLogs = cfg.logs.map((entry) => {
        const ack = byId.get(entry.id);
        if (!ack) return entry;
        seenLogIds.add(entry.id);
        return {
          ...entry,
          status: ack.status,
          channels: (ack.channels ?? entry.channels).slice(0, 6),
          error: sanitizeNotifyText(ack.error ?? '', 240),
          at: nowIso,
        };
      });

      const appendedLogs: OwnerNotifyLog[] = [];
      for (const r of results) {
        if (seenLogIds.has(r.id)) continue;
        const p = pendingById.get(r.id);
        appendedLogs.push({
          id: r.id.slice(0, 80),
          kind: p?.kind ?? 'needs_review',
          taskId: p?.taskId ?? '',
          stepId: p?.stepId ?? '',
          title: p?.title ?? '',
          status: r.status,
          channels: (r.channels ?? []).slice(0, 6),
          error: sanitizeNotifyText(r.error ?? '', 240),
          at: nowIso,
        });
      }

      const nextLogs = pruneOwnerNotifyLogs([...appendedLogs, ...updatedLogs], OWNER_NOTIFY_LOG_LIMIT);
      return {
        patch: {
          ownerNotify: {
            ...cfg,
            pending: nextPending,
            logs: nextLogs,
          },
        },
        result: undefined,
      };
    },
    { errorMessage: '回执通知状态失败' },
  );

  const sentCount = results.filter((r) => r.status === 'sent').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  if (sentCount > 0) log('info', 'owner_notify_sent', { count: sentCount });
  if (failedCount > 0) log('warn', 'owner_notify_failed', { count: failedCount });
  return { ok: true, acked: results.length };
}

function claimPendingNotificationsForPoll(
  userId: string,
  deviceId: string,
  kb: Awaited<ReturnType<typeof readKb>>,
  nowMs = Date.now(),
): OwnerNotifyPending[] {
  const pending = kb.ownerNotify.pending;
  if (!pending.length) return [];

  const merged = mergePresenceIntoDevices(userId, kb.bridge.devices);
  const primaryId = kb.bridge.primaryEngine?.deviceId?.trim() ?? '';
  const primaryOnline = Boolean(
    primaryId && merged.some((d) => d.id === primaryId && !d.revokedAt && isDeviceOnline(d, nowMs)),
  );
  if (primaryOnline && deviceId && primaryId !== deviceId) return [];

  for (const [nid, exp] of notifyDeliveryLeases) {
    if (exp <= nowMs) notifyDeliveryLeases.delete(nid);
  }
  const picked: OwnerNotifyPending[] = [];
  for (const item of pending) {
    if ((notifyDeliveryLeases.get(item.id) ?? 0) > nowMs) continue;
    notifyDeliveryLeases.set(item.id, nowMs + NOTIFY_DELIVERY_LEASE_MS);
    picked.push(item);
  }
  return picked;
}

export async function saveOwnerNotifyConfig(
  caller: Caller,
  input: {
    enabled: boolean;
    notifyOnTaskDone?: boolean | undefined;
    channels: OwnerNotifySettings['channels'];
    quietHours: OwnerNotifySettings['quietHours'];
  },
): Promise<OwnerNotifySettings> {
  const webhookUrl = input.channels.webhook.url.trim().slice(0, 500);
  if (input.channels.webhook.enabled && webhookUrl) {
    const checked = validateWebhookUrl(webhookUrl);
    if (!checked.ok) {
      throw new Error(`Webhook 地址未通过安全校验：${checked.reason}`);
    }
  }
  return mutateKb(
    caller.db,
    caller.userId,
    (kb) => {
      const next: OwnerNotifySettings = {
        ...kb.ownerNotify,
        enabled: input.enabled,
        notifyOnTaskDone: input.notifyOnTaskDone ?? kb.ownerNotify.notifyOnTaskDone,
        channels: {
          feishuBot: {
            enabled: Boolean(input.channels.feishuBot.enabled),
            targetOpenId: input.channels.feishuBot.targetOpenId.trim().slice(0, 120),
          },
          desktop: {
            enabled: Boolean(input.channels.desktop.enabled),
          },
          webhook: {
            enabled: Boolean(input.channels.webhook.enabled),
            platform: input.channels.webhook.platform,
            url: webhookUrl,
          },
        },
        quietHours: {
          enabled: Boolean(input.quietHours.enabled),
          start: input.quietHours.start,
          end: input.quietHours.end,
        },
      };
      return { patch: { ownerNotify: next }, result: next, touchUpdatedAt: true };
    },
    { errorMessage: '保存通知设置失败' },
  );
}

async function sendWebhookDirectly(item: OwnerNotifyPending): Promise<{ ok: true } | { ok: false; error: string }> {
  const checked = validateWebhookUrl(item.webhookUrl);
  if (!checked.ok) {
    return { ok: false, error: checked.reason };
  }
  const parsed = checked.url;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  let resolved: { address: string }[];
  try {
    resolved = await dnsLookup(hostname, { all: true });
  } catch {
    return { ok: false, error: 'Webhook 域名解析失败，已拒绝投递' };
  }
  if (!resolved.length || resolved.some((addr) => isPrivateOrReservedIp(addr.address))) {
    return { ok: false, error: 'Webhook 域名解析到本机、内网或保留地址，已拒绝投递' };
  }
  const text = [item.title, item.body, item.url ? `打开工作台：${item.url}` : ''].filter(Boolean).join('\n');
  let payload: unknown;
  if (item.webhookPlatform === 'feishu_webhook') {
    payload = { msg_type: 'text', content: { text } };
  } else if (item.webhookPlatform === 'dingtalk' || item.webhookPlatform === 'wecom') {
    payload = { msgtype: 'text', text: { content: text } };
  } else {
    payload = {
      id: item.id,
      kind: item.kind,
      taskId: item.taskId,
      stepId: item.stepId,
      title: item.title,
      body: item.body,
      url: item.url,
      createdAt: item.createdAt,
    };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(parsed.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: sanitizeNotifyText(err instanceof Error ? err.message : String(err), 200) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendTestOwnerNotification(
  caller: Caller,
  opts?: { baseUrl?: string | undefined },
): Promise<{
  ok: boolean;
  queued: boolean;
  deliveredDirectly: boolean;
  onlineDeviceCount: number;
  notificationId: string;
  reason: string;
}> {
  const enqueued = await enqueueOwnerNotification(
    caller.db,
    caller.userId,
    {
      kind: 'test',
      taskId: '',
      taskTitle: '线索 AI 工作台提醒通道',
      stepId: '',
      stepTitle: '',
      summary: '这是一条测试通知：当任务产出入待验收、需要补充或执行受阻时，你会收到类似提醒。',
    },
    { baseUrl: opts?.baseUrl },
  );
  if (!enqueued.queued || !enqueued.item) {
    return {
      ok: false,
      queued: false,
      deliveredDirectly: false,
      onlineDeviceCount: 0,
      notificationId: '',
      reason: enqueued.reason,
    };
  }

  const kb = await readKb(caller.db);
  const merged = mergePresenceIntoDevices(caller.userId, kb.bridge.devices);
  const onlineDeviceCount = merged.filter((d) => !d.revokedAt && isDeviceOnline(d)).length;

  // 若当前无在线设备且已启用 Webhook，直接由服务端投递 Webhook 测试消息并结算。
  if (onlineDeviceCount === 0 && enqueued.item.channels.webhook && enqueued.item.webhookUrl) {
    const wh = await sendWebhookDirectly(enqueued.item);
    await ackOwnerNotifications(caller.db, caller.userId, [
      {
        id: enqueued.item.id,
        status: wh.ok ? 'sent' : 'failed',
        channels: wh.ok ? ['webhook'] : [],
        error: wh.ok ? '' : wh.error,
      },
    ]);
    return {
      ok: wh.ok,
      queued: false,
      deliveredDirectly: wh.ok,
      onlineDeviceCount: 0,
      notificationId: enqueued.item.id,
      reason: wh.ok ? 'webhook_sent' : wh.error,
    };
  }

  return {
    ok: true,
    queued: true,
    deliveredDirectly: false,
    onlineDeviceCount,
    notificationId: enqueued.item.id,
    reason: onlineDeviceCount > 0 ? 'queued_for_online_device' : 'queued_waiting_device',
  };
}

export async function setTaskAutoActivate(
  caller: Caller,
  input: {
    taskId: string;
    enabled: boolean;
    missedPolicy?: TaskAutoActivate['missedPolicy'] | undefined;
    deviceId?: string | undefined;
  },
): Promise<{ taskId: string; autoActivate: TaskAutoActivate; changed: boolean }> {
  const tid = validUuid(input.taskId);
  const rowRes = await caller.db.from('workbench_tasks').select('id,state').eq('id', tid).maybeSingle();
  if (rowRes.error) throw new Error(rowRes.error.message || '读取任务失败');
  if (!rowRes.data) throw new Error('没找到这件任务');
  const st = upgradeState(rowRes.data.state);
  if (st.sample) throw new Error('示例任务不支持开启到点自动激活');

  const nowIso = new Date().toISOString();
  return mutateKb<{ taskId: string; autoActivate: TaskAutoActivate; changed: boolean }>(
    caller.db,
    caller.userId,
    (kb) => {
      const prevEntry = kb.taskMeta[tid];
      const prevCfg = prevEntry?.autoActivate;
      const nextCfg: TaskAutoActivate = {
        enabled: input.enabled,
        missedPolicy: input.missedPolicy ?? prevCfg?.missedPolicy ?? 'run_within_30m',
        deviceId: (input.deviceId !== undefined ? input.deviceId : prevCfg?.deviceId ?? '').trim().slice(0, 80),
      };
      const changed =
        !prevCfg ||
        prevCfg.enabled !== nextCfg.enabled ||
        prevCfg.missedPolicy !== nextCfg.missedPolicy ||
        prevCfg.deviceId !== nextCfg.deviceId;
      if (!changed) {
        return { result: { taskId: tid, autoActivate: nextCfg, changed: false } };
      }
      const nextMeta = {
        ...kb.taskMeta,
        [tid]: {
          ...(prevEntry ?? {}),
          autoActivate: nextCfg,
          updatedAt: nowIso,
        },
      };
      return {
        patch: { taskMeta: nextMeta },
        result: { taskId: tid, autoActivate: nextCfg, changed: true },
        touchUpdatedAt: true,
      };
    },
    { errorMessage: '保存任务自动激活开关失败' },
  );
}

const MAX_BRIDGE_BODY_BYTES = 6 * 1024 * 1024;

async function authenticateBridgeWithRateLimit(request: Request): Promise<BridgeAuthContext | Response> {
  const ip = clientIpFromRequest(request);
  const ipKey = `ip:${ip}`;
  const preBlocked = isRateLimited('bridge', ipKey);
  if (preBlocked.limited) {
    return rateLimitResponse(preBlocked.retryAfterSec, '设备请求过于频繁，请稍后再试');
  }
  const auth = await resolveBridgeCaller(request);
  if (auth instanceof Response) {
    const rl = checkRateLimit('bridge', ipKey);
    if (!rl.allowed) return rateLimitResponse(rl.retryAfterSec, '设备请求过于频繁，请稍后再试');
    return auth;
  }
  const rl = checkRateLimit('bridge', `dev:${auth.deviceId}`);
  if (!rl.allowed) return rateLimitResponse(rl.retryAfterSec, '设备请求过于频繁，请稍后再试');
  return auth;
}

async function parseBridgeJson(
  request: Request,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  try {
    return { ok: true, data: await readBoundedJson(request, MAX_BRIDGE_BODY_BYTES) };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return { ok: false, response: noStore({ error: err.message }, 413) };
    }
    return { ok: true, data: null };
  }
}

export async function handleBridgePoll(request: Request): Promise<Response> {
  if (isDraining()) return drainResponse(5);
  const auth = await authenticateBridgeWithRateLimit(request);
  if (auth instanceof Response) return auth;
  const u = new URL(request.url);
  const rawWait = Number(u.searchParams.get('wait') ?? 20);
  const waitSec = Number.isFinite(rawWait) ? Math.min(BRIDGE_POLL_WAIT_MAX_SEC, Math.max(0, rawWait)) : 20;

  try {
    // 每 60 秒节流扫描一次到点自动激活任务，若命中则当次 poll 立即领取。
    await scanAndDispatchDueTasks(auth.caller.db, auth.caller.userId, auth.deviceId, Date.now()).catch(() => undefined);
    let next = await claimNextJobForDevice(auth);
    let pendingNotifications = claimPendingNotificationsForPoll(
      auth.caller.userId,
      auth.deviceId,
      await readKb(auth.caller.db),
    );
    if (!next && !pendingNotifications.length && waitSec > 0) {
      if (isDraining()) return drainResponse(5);
      await waitForDeviceWake(auth.caller.userId, auth.deviceId, waitSec * 1000, request.signal);
      if (!request.signal.aborted && !isDraining()) {
        await scanAndDispatchDueTasks(auth.caller.db, auth.caller.userId, auth.deviceId, Date.now()).catch(
          () => undefined,
        );
        next = await claimNextJobForDevice(auth);
        pendingNotifications = claimPendingNotificationsForPoll(
          auth.caller.userId,
          auth.deviceId,
          await readKb(auth.caller.db),
        );
      }
    }
    const baseBody = next ?? { job: null };
    return noStore(pendingNotifications.length ? { ...baseBody, pendingNotifications } : baseBody);
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '轮询失败' }, 500);
  }
}

export async function handleBridgeNotifyAck(request: Request): Promise<Response> {
  const auth = await authenticateBridgeWithRateLimit(request);
  if (auth instanceof Response) return auth;
  const rawBody = await parseBridgeJson(request);
  if (!rawBody.ok) return rawBody.response;
  const parsed = z
    .object({
      results: z
        .array(
          z.object({
            id: z.string().min(1).max(80),
            status: z.enum(['sent', 'failed', 'skipped']),
            channels: z.array(z.string().max(30)).max(6).default([]),
            error: z.string().max(240).default(''),
          }),
        )
        .max(40),
    })
    .safeParse(rawBody.data);
  if (!parsed.success) return noStore({ error: '通知回执参数不合法' }, 400);
  try {
    return noStore(await ackOwnerNotifications(auth.caller.db, auth.caller.userId, parsed.data.results));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '记录通知回执失败' }, 500);
  }
}

export async function handleBridgeProgress(request: Request): Promise<Response> {
  const auth = await authenticateBridgeWithRateLimit(request);
  if (auth instanceof Response) return auth;
  const rawBody = await parseBridgeJson(request);
  if (!rawBody.ok) return rawBody.response;
  const parsed = z
    .object({
      jobId: z.string().uuid(),
      progress: z.string().max(300).optional(),
      logLine: z.string().max(400).optional(),
      conversationId: z.string().max(120).optional(),
      rotatedFromConversationId: z.string().max(120).optional(),
      deliveryMode: z.enum(['bridge_complete', 'mcp_async']).optional(),
      agentTrace: z.array(bridgeAgentTraceItemSchema).max(BRIDGE_TRACE_LIMIT).optional(),
    })
    .safeParse(rawBody.data);
  if (!parsed.success) return noStore({ error: '进度参数不合法' }, 400);
  try {
    return noStore(await reportBridgeProgress(auth, parsed.data));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '上报进度失败' }, 500);
  }
}

export async function handleBridgeComplete(request: Request): Promise<Response> {
  const auth = await authenticateBridgeWithRateLimit(request);
  if (auth instanceof Response) return auth;
  const rawBody = await parseBridgeJson(request);
  if (!rawBody.ok) return rawBody.response;
  const parsed = completeBridgeBodySchema.safeParse(rawBody.data);
  if (!parsed.success) return noStore({ error: '完成回传参数格式不对' }, 400);
  try {
    return noStore(await completeBridgeJob(auth, parsed.data));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '回传成果失败' }, 400);
  }
}

export async function handleBridgeFail(request: Request): Promise<Response> {
  const auth = await authenticateBridgeWithRateLimit(request);
  if (auth instanceof Response) return auth;
  const rawBody = await parseBridgeJson(request);
  if (!rawBody.ok) return rawBody.response;
  const parsed = z
    .object({
      jobId: z.string().uuid(),
      message: z.string().max(500).default('执行失败'),
      artifacts: z.array(bridgeArtifactSchema).max(20).optional(),
    })
    .safeParse(rawBody.data);
  if (!parsed.success) return noStore({ error: '失败回传参数不合法' }, 400);
  try {
    return noStore(await failBridgeJob(auth, parsed.data));
  } catch (e) {
    return noStore({ error: e instanceof Error ? e.message : '上报失败状态出错' }, 500);
  }
}

/**
 * AG-UI 对齐的增量 SSE 推送端点（GET /api/bridge/stream?taskId=<uuid>）：
 * - 严格经 resolveCaller 校验账号归属，仅推送该机主名下对应任务的跨设备会话与思考轨迹更新；
 * - 事件类型：STATE_SNAPSHOT（建连首帧）、TURN_UPDATE（进度/思考/工具增量）、RUN_FINISHED（活跃作业全部落终态）。
 */
export async function handleBridgeStream(request: Request): Promise<Response> {
  if (!bridgeSupported()) return noStore({ error: '当前运行模式不支持跨设备流式推送' }, 404);
  let caller: Caller | null = null;
  try {
    caller = await resolveCaller(request);
  } catch {
    caller = null;
  }
  if (!caller) return noStore({ error: '请先登录工作台' }, 401);

  const u = new URL(request.url);
  const rawTaskId = (u.searchParams.get('taskId') ?? '').trim();
  let taskId = '';
  if (rawTaskId) {
    try {
      taskId = validUuid(rawTaskId);
    } catch {
      return noStore({ error: 'taskId 参数不合法' }, 400);
    }
  }

  const filterJobs = (all: readonly BridgeJob[]): BridgeJob[] =>
    all.filter((j) => {
      if (j.kind === 'l3_json' || j.kind === 'probe') return false;
      return taskId ? j.taskId === taskId : true;
    });

  const initialBridge = await readBridge(caller.db);
  const initialJobs = filterJobs(initialBridge.jobs);
  const encoder = new TextEncoder();
  const userId = caller.userId;

  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let lastSig = JSON.stringify(initialJobs);
      let hadActive = initialJobs.some((j) => j.status === 'running' || j.status === 'queued');

      const sendEvent = (type: 'STATE_SNAPSHOT' | 'TURN_UPDATE' | 'RUN_FINISHED', jobs: BridgeJob[]) => {
        if (closed) return;
        const payload = JSON.stringify({ type, taskId, at: new Date().toISOString(), jobs });
        try {
          controller.enqueue(encoder.encode(`event: ${type}\ndata: ${payload}\n\n`));
        } catch {
          closeAll();
        }
      };

      const closeAll = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      sendEvent('STATE_SNAPSHOT', initialJobs);

      const unsub = subscribeBridgeUpdates(userId, (allJobs) => {
        if (closed) return;
        const matched = filterJobs(allJobs);
        const sig = JSON.stringify(matched);
        if (sig === lastSig) return;
        lastSig = sig;
        const nowActive = matched.some((j) => j.status === 'running' || j.status === 'queued');
        const evtType = hadActive && !nowActive ? 'RUN_FINISHED' : 'TURN_UPDATE';
        hadActive = nowActive;
        sendEvent(evtType, matched);
      });

      const pingTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(': ping\n\n'));
        } catch {
          closeAll();
        }
      }, 15_000);
      pingTimer.unref?.();

      const maxLifeTimer = setTimeout(closeAll, 10 * 60_000);
      maxLifeTimer.unref?.();

      const onAbort = () => closeAll();
      request.signal.addEventListener('abort', onAbort, { once: true });

      cleanup = () => {
        clearInterval(pingTimer);
        clearTimeout(maxLifeTimer);
        request.signal.removeEventListener('abort', onAbort);
        unsub();
      };
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
