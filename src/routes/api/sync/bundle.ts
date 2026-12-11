import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import type { Caller } from '@/lib/caller.server';
import {
  DEFAULT_SYNC_CHUNK_BYTES,
  SyncConflictError,
  type WorkspaceBundle,
} from '@/lib/sync/types';
import { splitWorkspaceBundleIntoChunks } from '@/lib/workspace-bundle';

// 全工作台同步接口（GET 导出、POST 预检或导入）：
// 仅接受本人浏览器会话或专属 aud=/api/sync 的云同步 OAuth 令牌（外部 Agent /mcp 令牌一律 401 拒绝）。
// GET 支持向后兼容的整包返回（默认）以及按片拉取协议（?chunked=1&chunk=0&maxBytes=...），防止 6 个月大账户拉取触发 HTTP 载荷或超时上限。
const postBodySchema = z.object({
  bundle: z.unknown(),
  dryRun: z.boolean().default(false),
  mode: z.enum(['converge', 'append_only']).default('converge'),
  syncSince: z.string().max(64).nullable().optional().default(null),
});

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;
const MAX_PULL_CHUNK_BYTES = 20 * 1024 * 1024;
const CHUNK_SNAPSHOT_TTL_MS = 30_000;
const CHUNK_SNAPSHOT_MAX_ENTRIES = 4;

interface ChunkSnapshotEntry {
  userId: string;
  watermark: string;
  maxBytes: number;
  chunks: WorkspaceBundle[];
  createdAt: number;
}

const chunkSnapshotCache = new Map<string, ChunkSnapshotEntry>();

export function clearChunkPullCacheForTest(): void {
  chunkSnapshotCache.clear();
}

function evictChunkSnapshotCache(now: number): void {
  for (const [k, v] of chunkSnapshotCache) {
    if (now - v.createdAt >= CHUNK_SNAPSHOT_TTL_MS) {
      chunkSnapshotCache.delete(k);
    }
  }
  while (chunkSnapshotCache.size >= CHUNK_SNAPSHOT_MAX_ENTRIES) {
    const oldest = chunkSnapshotCache.keys().next().value;
    if (oldest === undefined) break;
    chunkSnapshotCache.delete(oldest);
  }
}

export interface SyncBundleGetDeps {
  resolveSyncCaller?: (request: Request) => Promise<Caller | null>;
  exportWorkspaceBundle?: (caller: Caller) => Promise<WorkspaceBundle>;
  computeWorkspaceWatermark?: (caller: Caller) => Promise<string>;
  splitChunks?: (bundle: WorkspaceBundle, maxBytes: number) => WorkspaceBundle[];
  nowMs?: () => number;
}

export async function handleSyncBundleGet(
  request: Request,
  deps: SyncBundleGetDeps = {},
): Promise<Response> {
  const lazyMod =
    !deps.resolveSyncCaller || !deps.exportWorkspaceBundle || !deps.computeWorkspaceWatermark
      ? await import('@/lib/workspace-bundle.server')
      : null;
  const resolveCaller = deps.resolveSyncCaller ?? lazyMod!.resolveSyncCaller;
  const exportBundle = deps.exportWorkspaceBundle ?? lazyMod!.exportWorkspaceBundle;
  const computeWatermark = deps.computeWorkspaceWatermark ?? lazyMod!.computeWorkspaceWatermark;
  const splitChunks = deps.splitChunks ?? splitWorkspaceBundleIntoChunks;
  const now = (deps.nowMs ?? Date.now)();

  const caller = await resolveCaller(request);
  if (!caller) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE_HEADERS });
  }

  const url = new URL(request.url);
  const rawChunked = url.searchParams.get('chunked');
  const isChunked = rawChunked === '1' || rawChunked === 'true';

  if (!isChunked) {
    const [bundle, watermark] = await Promise.all([
      exportBundle(caller),
      computeWatermark(caller),
    ]);
    return Response.json({ ok: true, bundle, watermark }, { headers: NO_STORE_HEADERS });
  }

  const rawChunk = url.searchParams.get('chunk');
  let chunkIndex = 0;
  if (rawChunk !== null && rawChunk !== '') {
    if (!/^\d+$/.test(rawChunk)) {
      return Response.json(
        { ok: false, error: '无效的分片编号' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    chunkIndex = Number(rawChunk);
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
      return Response.json(
        { ok: false, error: '无效的分片编号' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
  }

  const rawMaxBytes = url.searchParams.get('maxBytes');
  let maxBytes = DEFAULT_SYNC_CHUNK_BYTES;
  if (rawMaxBytes !== null && rawMaxBytes !== '') {
    if (!/^\d+$/.test(rawMaxBytes)) {
      return Response.json(
        { ok: false, error: '无效的分片大小上限' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    const parsedMax = Number(rawMaxBytes);
    if (!Number.isSafeInteger(parsedMax) || parsedMax <= 0) {
      return Response.json(
        { ok: false, error: '无效的分片大小上限' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    maxBytes = Math.min(Math.max(parsedMax, 4096), MAX_PULL_CHUNK_BYTES);
  }

  const cacheKey = `${caller.userId}|${maxBytes}`;
  const snapshotParam = url.searchParams.get('snapshot');
  let chunks: WorkspaceBundle[] | null = null;
  let watermark = '';

  if (chunkIndex > 0) {
    const cached = chunkSnapshotCache.get(cacheKey);
    if (cached && now - cached.createdAt < CHUNK_SNAPSHOT_TTL_MS) {
      if (snapshotParam && cached.watermark === snapshotParam) {
        chunks = cached.chunks;
        watermark = cached.watermark;
      } else if (!snapshotParam) {
        const liveWm = await computeWatermark(caller);
        if (cached.watermark === liveWm) {
          chunks = cached.chunks;
          watermark = cached.watermark;
        }
      }
    }
  }

  if (!chunks) {
    const [bundle, wm] = await Promise.all([
      exportBundle(caller),
      computeWatermark(caller),
    ]);
    watermark = wm;
    chunks = splitChunks(bundle, maxBytes);
    if (chunks.length > 1 && chunkIndex < chunks.length - 1) {
      evictChunkSnapshotCache(now);
      chunkSnapshotCache.set(cacheKey, {
        userId: caller.userId,
        watermark,
        maxBytes,
        chunks,
        createdAt: now,
      });
    } else {
      chunkSnapshotCache.delete(cacheKey);
    }
  }

  if (chunks.length === 0) {
    chunkSnapshotCache.delete(cacheKey);
    if (chunkIndex === 0) {
      return Response.json(
        {
          ok: true,
          chunked: true,
          chunk: null,
          chunkIndex: 0,
          totalChunks: 0,
          watermark,
        },
        { headers: NO_STORE_HEADERS },
      );
    }
    return Response.json(
      { ok: false, error: '分片编号超出范围', chunkIndex, totalChunks: 0 },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  if (chunkIndex >= chunks.length) {
    return Response.json(
      { ok: false, error: '分片编号超出范围', chunkIndex, totalChunks: chunks.length },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  if (chunkIndex === chunks.length - 1) {
    chunkSnapshotCache.delete(cacheKey);
  }

  return Response.json(
    {
      ok: true,
      chunked: true,
      chunk: chunks[chunkIndex]!,
      chunkIndex,
      totalChunks: chunks.length,
      watermark,
    },
    { headers: NO_STORE_HEADERS },
  );
}

export const Route = createFileRoute('/api/sync/bundle')({
  server: {
    handlers: {
      GET: async ({ request }) => handleSyncBundleGet(request),
      POST: async ({ request }) => {
        const { decodeSyncRequestJson, resolveSyncCaller } = await import('@/lib/workspace-bundle.server');
        const caller = await resolveSyncCaller(request);
        if (!caller) return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE_HEADERS });
        const raw: unknown = await decodeSyncRequestJson(request).catch(() => null);
        const parsed = postBodySchema.safeParse(raw);
        if (!parsed.success) {
          return Response.json({ error: '请求格式不正确' }, { status: 400, headers: NO_STORE_HEADERS });
        }
        const planOpts = { mode: parsed.data.mode, syncSince: parsed.data.syncSince ?? null };
        try {
          if (parsed.data.dryRun) {
            const { previewWorkspaceBundleImport } = await import('@/lib/workspace-bundle.server');
            const preview = await previewWorkspaceBundleImport(caller, parsed.data.bundle, planOpts);
            return Response.json({ preview }, { headers: NO_STORE_HEADERS });
          }
          const { applyWorkspaceBundleImport } = await import('@/lib/workspace-bundle.server');
          const res = await applyWorkspaceBundleImport(caller, parsed.data.bundle, planOpts);
          return Response.json({ applied: res.applied }, { headers: NO_STORE_HEADERS });
        } catch (e) {
          const status = e instanceof SyncConflictError ? e.status : 400;
          return Response.json(
            { error: e instanceof Error ? e.message : '同步导入失败' },
            { status, headers: NO_STORE_HEADERS },
          );
        }
      },
    },
  },
});
