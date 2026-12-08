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
        cwd: z.string().max(300).optional(),
        cwdMode: z.enum(BRIDGE_CWD_MODES).optional(),
        resumeConversationId: z.string().max(120).optional(),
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
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { cancelBridgeJob } = await import('./bridge.server');
    await cancelBridgeJob({ db: context.supabase, userId: context.userId }, data.id);
    return { ok: true };
  });
