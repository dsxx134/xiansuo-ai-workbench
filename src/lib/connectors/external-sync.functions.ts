// 统一外部记录同步服务端函数（飞书妙记 / 腾讯会议 / 得到大脑 OAuth + 本机 Whisper 兜底）。只读外部平台。
import { createServerFn } from '@tanstack/react-start';
import { getRequest } from '@tanstack/react-start/server';
import { z } from 'zod';
import { requireUser } from '../require-user';
import { ownerAllowed, type FailKind } from './connector';
import type {
  ConnectorProblem,
  ExternalSaveResult,
  ExternalSyncStatus,
  FeishuMinuteItem,
  GetnoteListItem,
  TmeetListItem,
} from './external-sync.server';

export type {
  ConnectorProblem,
  ExternalSaveResult,
  ExternalSyncStatus,
  FeishuMinuteItem,
  GetnoteListItem,
  TmeetListItem,
};

async function allowed(userId: string): Promise<boolean> {
  const { serverAuthMode } = await import('../hosting');
  if (serverAuthMode() === 'local') {
    const { localRequestAllowed } = await import('../caller.server');
    return localRequestAllowed(getRequest());
  }
  return ownerAllowed(process.env['CONNECTOR_OWNER_IDS'], userId);
}

async function guard(userId: string): Promise<void> {
  if (!(await allowed(userId))) throw new Error('这个账号不能使用外部连接器同步');
}

async function attempt<T>(
  work: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; problem: ConnectorProblem }> {
  const { ExternalSyncError } = await import('./external-sync.server');
  try {
    return { ok: true, value: await work() };
  } catch (e) {
    if (e instanceof ExternalSyncError) return { ok: false, problem: { kind: e.kind, message: e.message } };
    return { ok: false, problem: { kind: 'other' as FailKind, message: e instanceof Error ? e.message : '操作未成功，请重试' } };
  }
}

export const getExternalSyncStatusFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async ({ context }): Promise<{ available: boolean; status: ExternalSyncStatus | null }> => {
    if (!(await allowed(context.userId))) return { available: false, status: null };
    const { getExternalSyncStatus } = await import('./external-sync.server');
    return { available: true, status: await getExternalSyncStatus() };
  });

// ── 飞书妙记 ──
export const listFeishuMinutesFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ query: z.string().max(50).optional(), url: z.string().max(500).optional() }).parse(d ?? {}))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { listFeishuMinutes } = await import('./external-sync.server');
    return attempt(() => listFeishuMinutes({
      ...(data.query !== undefined ? { query: data.query } : {}),
      ...(data.url !== undefined ? { url: data.url } : {}),
    }));
  });

export const importFeishuMinutesFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    items: z.array(z.object({ token: z.string().regex(/^[a-z0-9]{5,80}$/), title: z.string().max(200).default('') })).min(1).max(30),
  }).parse(d))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { readFeishuMinute, saveExternalDocs } = await import('./external-sync.server');
    const results: ExternalSaveResult[] = [];
    const failed: { title: string; message: string }[] = [];
    for (const item of data.items) {
      const r = await attempt(() => readFeishuMinute(item.token, item.title));
      if (!r.ok) {
        failed.push({ title: item.title || item.token, message: r.problem.message });
        continue;
      }
      const saved = await saveExternalDocs(context.supabase, context.userId, [r.value], '飞书/妙记');
      results.push(...saved);
    }
    return { results, failed };
  });

// ── 腾讯会议 ──
export const startTmeetLoginFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await guard(context.userId);
    const { startTmeetLogin } = await import('./external-sync.server');
    return attempt(() => startTmeetLogin());
  });

export const listTmeetRecordsFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ query: z.string().max(50).optional(), mode: z.enum(['record', 'minute']).default('record') }).parse(d ?? {}))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { listTmeetRecords } = await import('./external-sync.server');
    return attempt(() => listTmeetRecords({
      mode: data.mode,
      ...(data.query !== undefined ? { query: data.query } : {}),
    }));
  });

export const importTmeetRecordsFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    items: z.array(z.object({
      id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
      itemKind: z.enum(['record', 'minute']),
      title: z.string().max(200).default(''),
      startTime: z.string().max(60).optional(),
      durationSeconds: z.number().nonnegative().optional(),
    })).min(1).max(30),
  }).parse(d))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { readTmeetMinute, readTmeetRecord, saveExternalDocs } = await import('./external-sync.server');
    const results: ExternalSaveResult[] = [];
    const failed: { title: string; message: string }[] = [];
    for (const item of data.items) {
      const r = await attempt(() =>
        item.itemKind === 'record'
          ? readTmeetRecord(item.id, {
              title: item.title,
              ...(item.startTime !== undefined ? { startTime: item.startTime } : {}),
              ...(item.durationSeconds !== undefined ? { durationSeconds: item.durationSeconds } : {}),
            })
          : readTmeetMinute(item.id, item.title),
      );
      if (!r.ok) {
        failed.push({ title: item.title || item.id, message: r.problem.message });
        continue;
      }
      const saved = await saveExternalDocs(context.supabase, context.userId, [r.value], '腾讯会议');
      results.push(...saved);
    }
    return { results, failed };
  });

// ── 得到大脑 / Get笔记 ──
export const startGetnoteAuthFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await guard(context.userId);
    const { startGetnoteDeviceAuth } = await import('./external-sync.server');
    return attempt(() => startGetnoteDeviceAuth());
  });

export const pollGetnoteAuthFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ deviceCode: z.string().min(4).max(300) }).parse(d))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { pollGetnoteDeviceAuth } = await import('./external-sync.server');
    return attempt(() => pollGetnoteDeviceAuth(data.deviceCode));
  });

export const saveGetnoteKeyFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ clientId: z.string().trim().min(3).max(120), apiKey: z.string().trim().min(6).max(300) }).parse(d))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { saveGetnoteCredentials } = await import('./external-sync.server');
    await saveGetnoteCredentials(data.clientId, data.apiKey);
    return { ok: true as const };
  });

export const disconnectGetnoteFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    await guard(context.userId);
    const { clearGetnoteCredentials } = await import('./external-sync.server');
    await clearGetnoteCredentials();
    return { ok: true as const };
  });

export const listGetnoteNotesFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ query: z.string().max(60).optional(), cursor: z.string().max(300).optional() }).parse(d ?? {}))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { listGetnoteNotes } = await import('./external-sync.server');
    return attempt(() => listGetnoteNotes({
      ...(data.query !== undefined ? { query: data.query } : {}),
      ...(data.cursor !== undefined ? { cursor: data.cursor } : {}),
    }));
  });

export const importGetnoteNotesFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    items: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), title: z.string().max(200).default('') })).min(1).max(30),
  }).parse(d))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { readGetnoteNote, saveExternalDocs } = await import('./external-sync.server');
    const results: ExternalSaveResult[] = [];
    const failed: { title: string; message: string }[] = [];
    for (const item of data.items) {
      const r = await attempt(() => readGetnoteNote(item.id, item.title));
      if (!r.ok) {
        failed.push({ title: item.title || item.id, message: r.problem.message });
        continue;
      }
      const saved = await saveExternalDocs(context.supabase, context.userId, [r.value], '得到大脑');
      results.push(...saved);
    }
    return { results, failed };
  });

// ── 本机 Whisper 离线音频转写兜底 ──
export const transcribeLocalAudioFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({
    fileName: z.string().min(1).max(150),
    base64: z.string().min(4).max(36_000_000),
    model: z.enum(['tiny', 'base', 'small']).default('small'),
  }).parse(d))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { saveExternalDocs, transcribeLocalAudio } = await import('./external-sync.server');
    const doc = await transcribeLocalAudio(data);
    return saveExternalDocs(context.supabase, context.userId, [doc], '语音转写');
  });

// ── 统一重新同步（知识库列表单行调用）──
export const resyncExternalSourceFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    await guard(context.userId);
    const { resyncExternalBySource } = await import('./external-sync.server');
    return resyncExternalBySource(context.supabase, context.userId, data.id);
  });
