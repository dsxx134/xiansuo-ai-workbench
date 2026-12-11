// 全工作台整库快照包、本地↔云端 OAuth 同步与自动体验心跳的 TanStack Start 服务端函数。
import { createServerFn } from '@tanstack/react-start';
import { getRequest } from '@tanstack/react-start/server';
import { z } from 'zod';
import { requireUser } from './require-user';
import { parseManualCloudSyncCallback } from './oauth-callback';
import {
  WORKSPACE_BUNDLE_MAX_BYTES,
  buildWorkspaceBundleZip,
  parseWorkspaceBundleZip,
} from './workspace-bundle';

const zipBase64Schema = z.object({
  zipBase64: z.string().min(10).max(Math.ceil((WORKSPACE_BUNDLE_MAX_BYTES * 4) / 3) + 128),
});

function decodeZipBase64(b64: string): Uint8Array {
  const buf = Buffer.from(b64, 'base64');
  if (!buf.byteLength) throw new Error('上传的文件为空');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function assertLocalLoopback() {
  const { serverAuthMode } = await import('./hosting');
  const { localRequestAllowed } = await import('./caller.server');
  if (serverAuthMode() !== 'local') throw new Error('仅本机版支持此操作。');
  if (!localRequestAllowed(getRequest())) throw new Error('仅允许从本机访问此设置。');
}

export const exportWorkspaceBundleZipFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const { exportWorkspaceBundle } = await import('./workspace-bundle.server');
    const bundle = await exportWorkspaceBundle({ db: context.supabase, userId: context.userId });
    const zipBytes = buildWorkspaceBundleZip(bundle);
    const stamp = new Date().toISOString().slice(0, 10);
    return {
      filename: `xiansuo-workbench-full-${stamp}.xiansuo.zip`,
      zipBase64: Buffer.from(zipBytes).toString('base64'),
      counts: {
        materials: bundle.materials.length,
        playbooks: bundle.playbooks.length,
        skills: bundle.skills.length,
        memories: bundle.memories.length,
        tasks: bundle.tasks.length,
        results: bundle.results.length,
      },
    };
  });

export const previewWorkspaceBundleZipFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => zipBase64Schema.parse(d))
  .handler(async ({ data, context }) => {
    const bundle = parseWorkspaceBundleZip(decodeZipBase64(data.zipBase64));
    const { previewWorkspaceBundleImport } = await import('./workspace-bundle.server');
    return previewWorkspaceBundleImport({ db: context.supabase, userId: context.userId }, bundle);
  });

export const importWorkspaceBundleZipFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => zipBase64Schema.parse(d))
  .handler(async ({ data, context }) => {
    const bundle = parseWorkspaceBundleZip(decodeZipBase64(data.zipBase64));
    const { applyWorkspaceBundleImport } = await import('./workspace-bundle.server');
    const res = await applyWorkspaceBundleImport({ db: context.supabase, userId: context.userId }, bundle);
    return res.applied;
  });

export const getCloudSyncStatusFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async () => {
    const { getLocalCloudSyncStatus } = await import('./local-cloud-sync.server');
    return getLocalCloudSyncStatus();
  });

export const setCloudSyncUrlFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ cloudUrl: z.string().min(4).max(300) }).parse(d))
  .handler(async ({ data }) => {
    await assertLocalLoopback();
    const { setLocalCloudSyncUrl } = await import('./local-cloud-sync.server');
    return setLocalCloudSyncUrl(data.cloudUrl);
  });

export const startCloudSyncOAuthFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ cloudUrl: z.string().max(300).optional() }).parse(d ?? {}))
  .handler(async ({ data }) => {
    await assertLocalLoopback();
    const req = getRequest();
    const origin = new URL(req.url).origin;
    const { startLocalCloudSyncOAuth } = await import('./local-cloud-sync.server');
    return startLocalCloudSyncOAuth(origin, {
      ...(data.cloudUrl ? { cloudUrlOverride: data.cloudUrl } : {}),
    });
  });

export const completeCloudSyncOAuthFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ callbackInput: z.string().trim().min(1).max(2000) }).parse(d))
  .handler(async ({ data }) => {
    await assertLocalLoopback();
    const { code, state } = parseManualCloudSyncCallback(data.callbackInput);
    const { completeLocalCloudSyncOAuth } = await import('./local-cloud-sync.server');
    return completeLocalCloudSyncOAuth(code, state);
  });

export const disconnectCloudSyncFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async () => {
    await assertLocalLoopback();
    const { disconnectLocalCloudSync } = await import('./local-cloud-sync.server');
    return disconnectLocalCloudSync();
  });

export const previewCloudSyncPushFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await assertLocalLoopback();
    const { previewCloudSyncPush } = await import('./local-cloud-sync.server');
    return previewCloudSyncPush({ db: context.supabase, userId: context.userId });
  });

export const runCloudSyncPushFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await assertLocalLoopback();
    const { runCloudSyncPush } = await import('./local-cloud-sync.server');
    return runCloudSyncPush({ db: context.supabase, userId: context.userId });
  });

export const previewCloudSyncPullFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await assertLocalLoopback();
    const { previewCloudSyncPull } = await import('./local-cloud-sync.server');
    return previewCloudSyncPull({ db: context.supabase, userId: context.userId });
  });

export const runCloudSyncPullFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await assertLocalLoopback();
    const { runCloudSyncPull } = await import('./local-cloud-sync.server');
    return runCloudSyncPull({ db: context.supabase, userId: context.userId });
  });

export const setCloudAutoSyncFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ enabled: z.boolean() }).parse(d))
  .handler(async ({ data }) => {
    await assertLocalLoopback();
    const { setLocalAutoSyncEnabled } = await import('./local-cloud-sync.server');
    return setLocalAutoSyncEnabled(data.enabled);
  });

export const previewBidirectionalSyncFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await assertLocalLoopback();
    const { previewBidirectionalSync } = await import('./local-cloud-sync.server');
    return previewBidirectionalSync({ db: context.supabase, userId: context.userId });
  });

export const runBidirectionalSyncFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) =>
    z.object({ force: z.boolean().default(false), respectAutoFlag: z.boolean().default(false) }).parse(d ?? {}),
  )
  .handler(async ({ data, context }) => {
    await assertLocalLoopback();
    const { runBidirectionalSync } = await import('./local-cloud-sync.server');
    return runBidirectionalSync(
      { db: context.supabase, userId: context.userId },
      { force: data.force, respectAutoFlag: data.respectAutoFlag },
    );
  });

export const getTelemetryStatusFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async () => {
    const { getTelemetryStatus } = await import('./telemetry.server');
    return getTelemetryStatus();
  });

export const setTelemetryEnabledFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ enabled: z.boolean() }).parse(d))
  .handler(async ({ data }) => {
    await assertLocalLoopback();
    const { setTelemetryEnabled } = await import('./telemetry.server');
    return setTelemetryEnabled(data.enabled);
  });

const recordEventSchema = z.object({
  event: z.string().min(2).max(64),
  route: z.string().max(120).optional(),
  ok: z.boolean().optional(),
  ms: z.number().min(0).max(3_600_000).optional(),
  code: z.string().max(48).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  flush: z.boolean().optional(),
});

export const recordTelemetryEventFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => recordEventSchema.parse(d))
  .handler(async ({ data, context }) => {
    const { serverAuthMode } = await import('./hosting');
    if (serverAuthMode() !== 'local') {
      return { queued: false, size: 0 };
    }
    const { flushTelemetryHeartbeat, recordInteractionEvent } = await import('./telemetry.server');
    const rec = await recordInteractionEvent({
      event: data.event,
      ...(data.route !== undefined ? { route: data.route } : {}),
      ...(data.ok !== undefined ? { ok: data.ok } : {}),
      ...(data.ms !== undefined ? { ms: data.ms } : {}),
      ...(data.code !== undefined ? { code: data.code } : {}),
      ...(data.meta !== undefined ? { meta: data.meta } : {}),
    });
    void flushTelemetryHeartbeat({
      caller: { db: context.supabase, userId: context.userId },
      ...(data.flush ? { force: true } : {}),
    });
    return rec;
  });
