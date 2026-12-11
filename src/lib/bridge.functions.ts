// 跨设备 CLI 桥的服务端函数（浏览器端经 requireUser 调用，绝不泄露密钥或让未登录访客调度）。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import {
  BRIDGE_CONCURRENCY_MAX,
  BRIDGE_CWD_MODES,
  BRIDGE_DEVICE_ROLES,
  BRIDGE_RECORD_SEC_MAX,
  BRIDGE_RECORD_SEC_MIN,
} from './device-bridge';
import { ownerNotifyChannelSchema } from './owner-notify';
import { requireUser } from './require-user';

export const getBridgeStateFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const { getPublicBridgeState } = await import('./bridge.server');
    return getPublicBridgeState({ db: context.supabase, userId: context.userId });
  });

export const registerBridgeDeviceFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        name: z.string().trim().min(1, '请填写设备名称').max(80),
        role: z.enum(BRIDGE_DEVICE_ROLES).default('general'),
        tags: z.array(z.string().max(40)).max(12).default([]),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { registerBridgeDevice } = await import('./bridge.server');
    return registerBridgeDevice({ db: context.supabase, userId: context.userId }, data);
  });

export const updateBridgeDeviceFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        id: z.string().uuid(),
        maxConcurrency: z.number().int().min(1).max(BRIDGE_CONCURRENCY_MAX).optional(),
        maxLoadAvg: z.number().nonnegative().max(128).optional(),
        minFreeMemMb: z.number().int().nonnegative().max(262144).optional(),
        tags: z.array(z.string().max(40)).max(12).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { updateBridgeDevice } = await import('./bridge.server');
    return updateBridgeDevice({ db: context.supabase, userId: context.userId }, data);
  });

export const revokeBridgeDeviceFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { revokeBridgeDevice } = await import('./bridge.server');
    await revokeBridgeDevice({ db: context.supabase, userId: context.userId }, data.id);
    return { ok: true };
  });

export const removeBridgeDeviceFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { removeBridgeDevice } = await import('./bridge.server');
    await removeBridgeDevice({ db: context.supabase, userId: context.userId }, data.id);
    return { ok: true };
  });

export const updatePrimaryEngineFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        mode: z.enum(['builtin', 'device']),
        deviceId: z.string().max(80).optional(),
        agentId: z.string().max(80).optional(),
        model: z.string().max(120).optional(),
        strictNoFallback: z.boolean().optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { updatePrimaryEngine } = await import('./bridge.server');
    return updatePrimaryEngine({ db: context.supabase, userId: context.userId }, data);
  });

export const dispatchTaskStepFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        taskId: z.string().uuid(),
        revision: z.number().int().nonnegative(),
        deviceId: z.string().uuid(),
        agentId: z.string().min(1).max(80),
        agentLabel: z.string().max(120).optional(),
        model: z.string().max(120).optional(),
        cwd: z.string().max(300).optional(),
        cwdMode: z.enum(BRIDGE_CWD_MODES).optional(),
        resumeConversationId: z.string().max(120).optional(),
        forceFreshSession: z.boolean().optional(),
        allowOfflineQueue: z.boolean().optional(),
        prompt: z.string().max(8000).optional(),
        recordSeconds: z.number().int().min(BRIDGE_RECORD_SEC_MIN).max(BRIDGE_RECORD_SEC_MAX).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { dispatchTaskStepToDevice } = await import('./bridge.server');
    return dispatchTaskStepToDevice({ db: context.supabase, userId: context.userId }, data);
  });

export const dispatchTaskUnderstandFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        taskId: z.string().uuid(),
        revision: z.number().int().nonnegative(),
        deviceId: z.string().max(80).optional(),
        agentId: z.string().max(80).optional(),
        model: z.string().max(120).optional(),
        forceFreshSession: z.boolean().optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { dispatchTaskUnderstandToDevice } = await import('./bridge.server');
    return dispatchTaskUnderstandToDevice({ db: context.supabase, userId: context.userId }, data);
  });

export const dispatchTaskReviseFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        taskId: z.string().uuid(),
        stepId: z.string().min(1).max(80),
        itemIndex: z.number().int().min(0),
        instruction: z.string().max(2000).default(''),
        materialIds: z.array(z.string().uuid()).max(10).optional(),
        images: z.array(z.object({ name: z.string().max(160), dataUrl: z.string().max(400_000) })).max(3).optional(),
        deviceId: z.string().max(80).optional(),
        agentId: z.string().max(80).optional(),
        model: z.string().max(120).optional(),
        forceFreshSession: z.boolean().optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { dispatchTaskReviseToDevice } = await import('./bridge.server');
    return dispatchTaskReviseToDevice({ db: context.supabase, userId: context.userId }, data);
  });

export const dispatchChatTurnFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        surface: z.enum(['home', 'tasks', 'sop', 'knowledge']),
        scope: z.string().min(1).max(80),
        message: z.string().max(2000).default(''),
        taskId: z.string().uuid().nullable().optional(),
        playbookId: z.string().uuid().nullable().optional(),
        sessionId: z.string().max(40).nullable().optional(),
        sessionTitle: z.string().max(80).optional(),
        materialIds: z.array(z.string().uuid()).max(10).optional(),
        images: z.array(z.object({ name: z.string().max(160), dataUrl: z.string().max(400_000) })).max(3).optional(),
        deviceId: z.string().max(80).optional(),
        agentId: z.string().max(80).optional(),
        model: z.string().max(120).optional(),
        forceFreshSession: z.boolean().optional(),
        isExplicitNewChat: z.boolean().optional(),
        originConversationId: z.string().max(120).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { dispatchChatTurnToDevice } = await import('./bridge.server');
    return dispatchChatTurnToDevice({ db: context.supabase, userId: context.userId }, data);
  });

export const dispatchProbeFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        deviceId: z.string().uuid(),
        agentId: z.string().min(1).max(80),
        agentLabel: z.string().max(120).optional(),
        cwd: z.string().max(300).optional(),
        prompt: z.string().max(8000).default(''),
        recordSeconds: z.number().int().min(BRIDGE_RECORD_SEC_MIN).max(BRIDGE_RECORD_SEC_MAX).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { dispatchProbeJob } = await import('./bridge.server');
    return dispatchProbeJob({ db: context.supabase, userId: context.userId }, data);
  });

export const cancelBridgeJobFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({ id: z.string().uuid(), forFallback: z.boolean().optional() }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const { cancelBridgeJob } = await import('./bridge.server');
    await cancelBridgeJob(
      { db: context.supabase, userId: context.userId },
      data.id,
      data.forFallback ? { forFallback: true } : undefined,
    );
    return { ok: true };
  });

export const clearBridgeJobsFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const { clearFinishedBridgeJobs } = await import('./bridge.server');
    return clearFinishedBridgeJobs({ db: context.supabase, userId: context.userId });
  });

export const saveOwnerNotifyConfigFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        enabled: z.boolean(),
        notifyOnTaskDone: z.boolean().optional(),
        channels: ownerNotifyChannelSchema,
        quietHours: z.object({
          enabled: z.boolean(),
          start: z.string().regex(/^\d{2}:\d{2}$/),
          end: z.string().regex(/^\d{2}:\d{2}$/),
        }),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { saveOwnerNotifyConfig } = await import('./bridge.server');
    return saveOwnerNotifyConfig({ db: context.supabase, userId: context.userId }, data);
  });

export const sendTestOwnerNotificationFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const { resolveNotifyBaseUrl, sendTestOwnerNotification } = await import('./bridge.server');
    let reqUrl: string | undefined;
    try {
      const { getRequest } = await import('@tanstack/react-start/server');
      reqUrl = getRequest()?.url;
    } catch {
      /* ignore outside request context */
    }
    return sendTestOwnerNotification(
      { db: context.supabase, userId: context.userId },
      { baseUrl: resolveNotifyBaseUrl(reqUrl) },
    );
  });

export const setTaskAutoActivateFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z
      .object({
        taskId: z.string().uuid(),
        enabled: z.boolean(),
        missedPolicy: z.enum(['run_within_30m', 'skip']).optional(),
        deviceId: z.string().max(80).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { setTaskAutoActivate } = await import('./bridge.server');
    return setTaskAutoActivate({ db: context.supabase, userId: context.userId }, data);
  });
