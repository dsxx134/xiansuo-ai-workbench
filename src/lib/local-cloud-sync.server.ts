// 本机版连接官方云端（或自定义远端工作台）的 OAuth 2.1 + PKCE 同步客户端：
// 仅在 AUTH_MODE=local 时操作本机 ~/.config/xiansuo-workbench/cloud-sync.json（权限 0600）。
// 令牌受众严格绑定 <cloudUrl>/api/sync，与外部 Agent /mcp 令牌互不串权；支持 60 天自动静默续期。
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Caller } from './caller.server';
import { serverAuthMode } from './hosting';
import { localConfigDir } from './local-model-config.server';
import { DEFAULT_CLOUD_SYNC_URL, normalizeCloudSyncUrl } from './telemetry';
import {
  applyWorkspaceBundleImport,
  exportWorkspaceBundle,
  previewWorkspaceBundleImport,
} from './workspace-bundle.server';
import {
  DEFAULT_SYNC_CHUNK_BYTES,
  mergeWorkspaceImportPreviews,
  splitWorkspaceBundleIntoChunks,
  type WorkspaceBundle,
  type WorkspaceImportPreview,
} from './workspace-bundle';

const SYNC_CONFIG_FILE = 'cloud-sync.json';
const TRANSIENT_SYNC_STATUSES = new Set([502, 503, 504, 520, 522, 524, 530]);
const DEFAULT_RETRY_DELAYS_MS = [800, 1600];
const GZIP_THRESHOLD_BYTES = 2048;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface PendingOAuth {
  state: string;
  verifier: string;
  clientId: string;
  redirectUri: string;
  cloudUrl: string;
  tokenEndpoint: string;
  resource: string;
  createdAt: number;
}

export interface LocalCloudSyncRecord {
  cloudUrl: string;
  clientId?: string | undefined;
  accessToken?: string | undefined;
  refreshToken?: string | undefined;
  expiresAt?: number | undefined;
  tokenEndpoint?: string | undefined;
  lastPushAt?: string | undefined;
  lastPullAt?: string | undefined;
  pending?: PendingOAuth | undefined;
}

export interface LocalCloudSyncStatus {
  supported: boolean;
  cloudUrl: string;
  defaultCloudUrl: string;
  connected: boolean;
  lastPushAt: string | null;
  lastPullAt: string | null;
}

function syncConfigPath(): string {
  return join(localConfigDir(), SYNC_CONFIG_FILE);
}

export function defaultConfiguredCloudUrl(): string {
  return normalizeCloudSyncUrl(process.env['VITE_CLOUD_SYNC_URL'] || process.env['CLOUD_SYNC_URL'] || DEFAULT_CLOUD_SYNC_URL);
}

async function readSyncRecord(filePath = syncConfigPath()): Promise<LocalCloudSyncRecord> {
  const def = defaultConfiguredCloudUrl();
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalCloudSyncRecord>;
    return {
      cloudUrl: normalizeCloudSyncUrl(parsed.cloudUrl || def),
      ...(parsed.clientId ? { clientId: parsed.clientId } : {}),
      ...(parsed.accessToken ? { accessToken: parsed.accessToken } : {}),
      ...(parsed.refreshToken ? { refreshToken: parsed.refreshToken } : {}),
      ...(typeof parsed.expiresAt === 'number' ? { expiresAt: parsed.expiresAt } : {}),
      ...(parsed.tokenEndpoint ? { tokenEndpoint: parsed.tokenEndpoint } : {}),
      ...(parsed.lastPushAt ? { lastPushAt: parsed.lastPushAt } : {}),
      ...(parsed.lastPullAt ? { lastPullAt: parsed.lastPullAt } : {}),
      ...(parsed.pending ? { pending: parsed.pending } : {}),
    };
  } catch {
    return { cloudUrl: def };
  }
}

async function writeSyncRecord(record: LocalCloudSyncRecord, filePath = syncConfigPath()): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => undefined);
  await rename(tmp, filePath);
}

function assertLocalMode() {
  if (serverAuthMode() !== 'local') {
    throw new Error('仅本机版支持向云端工作台发起同步。');
  }
}

export async function getLocalCloudSyncStatus(filePath?: string): Promise<LocalCloudSyncStatus> {
  const supported = serverAuthMode() === 'local';
  const def = defaultConfiguredCloudUrl();
  if (!supported) {
    return { supported: false, cloudUrl: def, defaultCloudUrl: def, connected: false, lastPushAt: null, lastPullAt: null };
  }
  const rec = await readSyncRecord(filePath);
  return {
    supported: true,
    cloudUrl: rec.cloudUrl,
    defaultCloudUrl: def,
    connected: Boolean(rec.accessToken && rec.refreshToken),
    lastPushAt: rec.lastPushAt ?? null,
    lastPullAt: rec.lastPullAt ?? null,
  };
}

export async function setLocalCloudSyncUrl(rawUrl: string, filePath?: string): Promise<LocalCloudSyncStatus> {
  assertLocalMode();
  const nextUrl = normalizeCloudSyncUrl(rawUrl);
  const rec = await readSyncRecord(filePath);
  const changed = rec.cloudUrl !== nextUrl;
  await writeSyncRecord(
    changed
      ? { cloudUrl: nextUrl }
      : { ...rec, cloudUrl: nextUrl },
    filePath,
  );
  return getLocalCloudSyncStatus(filePath);
}

export async function disconnectLocalCloudSync(filePath?: string): Promise<LocalCloudSyncStatus> {
  assertLocalMode();
  const rec = await readSyncRecord(filePath);
  await writeSyncRecord({ cloudUrl: rec.cloudUrl }, filePath);
  return getLocalCloudSyncStatus(filePath);
}

export async function startLocalCloudSyncOAuth(
  localOrigin: string,
  opts: { fetchImpl?: typeof fetch; filePath?: string; cloudUrlOverride?: string } = {},
): Promise<{ authUrl: string; cloudUrl: string }> {
  assertLocalMode();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const rec = await readSyncRecord(opts.filePath);
  const cloudUrl = normalizeCloudSyncUrl(opts.cloudUrlOverride || rec.cloudUrl);
  const cleanLocal = localOrigin.replace(/\/+$/, '');
  const redirectUri = `${cleanLocal}/api/sync/oauth-callback`;
  const resource = `${cloudUrl}/api/sync`;

  const metaRes = await fetchImpl(`${cloudUrl}/.well-known/oauth-authorization-server`, {
    headers: { Accept: 'application/json' },
  });
  if (!metaRes.ok) {
    throw new Error(`无法读取云端 OAuth 授权配置（HTTP ${metaRes.status}），请确认云端地址正确`);
  }
  const meta = (await metaRes.json()) as {
    authorization_endpoint?: string;
    token_endpoint?: string;
    registration_endpoint?: string;
  };
  if (!meta.authorization_endpoint || !meta.token_endpoint || !meta.registration_endpoint) {
    throw new Error('目标云端未开放 OAuth 动态注册，无法发起一键同步授权');
  }

  const regRes = await fetchImpl(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: '线索 AI 本地工作台（云同步）',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  if (!regRes.ok) {
    throw new Error(`向云端登记本机同步客户端失败（HTTP ${regRes.status}）`);
  }
  const reg = (await regRes.json()) as { client_id?: string };
  if (!reg.client_id) throw new Error('云端未返回客户端编号');

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');

  const pending: PendingOAuth = {
    state,
    verifier,
    clientId: reg.client_id,
    redirectUri,
    cloudUrl,
    tokenEndpoint: meta.token_endpoint,
    resource,
    createdAt: Date.now(),
  };
  await writeSyncRecord({ ...rec, cloudUrl, pending }, opts.filePath);

  const auth = new URL(meta.authorization_endpoint);
  auth.searchParams.set('response_type', 'code');
  auth.searchParams.set('client_id', reg.client_id);
  auth.searchParams.set('redirect_uri', redirectUri);
  auth.searchParams.set('code_challenge', challenge);
  auth.searchParams.set('code_challenge_method', 'S256');
  auth.searchParams.set('state', state);
  auth.searchParams.set('resource', resource);
  return { authUrl: auth.toString(), cloudUrl };
}

export async function completeLocalCloudSyncOAuth(
  code: string,
  state: string,
  opts: { fetchImpl?: typeof fetch; filePath?: string } = {},
): Promise<{ ok: true; cloudUrl: string }> {
  assertLocalMode();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const rec = await readSyncRecord(opts.filePath);
  const pending = rec.pending;
  if (!pending || pending.state !== state || Date.now() - pending.createdAt > 15 * 60 * 1000) {
    throw new Error('这次同步授权已过期或校验不匹配，请回到本机工作台重新点击连接。');
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: pending.clientId,
    redirect_uri: pending.redirectUri,
    code_verifier: pending.verifier,
    resource: pending.resource,
  });
  const res = await fetchImpl(pending.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok) {
    throw new Error(`换取云端同步凭证失败（HTTP ${res.status}），请重试`);
  }
  const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error('云端未返回访问凭证');

  const expiresIn = Number(data.expires_in ?? 3600);
  await writeSyncRecord(
    {
      cloudUrl: pending.cloudUrl,
      clientId: pending.clientId,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || '',
      expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
      tokenEndpoint: pending.tokenEndpoint,
      ...(rec.lastPushAt ? { lastPushAt: rec.lastPushAt } : {}),
      ...(rec.lastPullAt ? { lastPullAt: rec.lastPullAt } : {}),
    },
    opts.filePath,
  );
  return { ok: true, cloudUrl: pending.cloudUrl };
}

async function refreshSyncRecordIfNeeded(
  rec: LocalCloudSyncRecord,
  forceRefresh: boolean,
  fetchImpl: typeof fetch,
  filePath?: string,
): Promise<LocalCloudSyncRecord> {
  if (!rec.accessToken) throw new Error('尚未连接云端账号，请先点击「连接云端同步」。');
  if (!forceRefresh && rec.expiresAt && rec.expiresAt > Date.now()) return rec;
  if (!rec.refreshToken || !rec.tokenEndpoint) {
    await writeSyncRecord({ cloudUrl: rec.cloudUrl }, filePath);
    throw new Error('云端同步登录已失效，请重新点击「连接云端同步」。');
  }

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: rec.refreshToken,
    ...(rec.clientId ? { client_id: rec.clientId } : {}),
    resource: `${rec.cloudUrl}/api/sync`,
  });
  const res = await fetchImpl(rec.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok) {
    await writeSyncRecord({ cloudUrl: rec.cloudUrl }, filePath);
    throw new Error('云端同步授权已失效或已在云端断开，请重新点击「连接云端同步」。');
  }
  const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error('刷新云端同步凭证失败');

  const expiresIn = Number(data.expires_in ?? 3600);
  const next: LocalCloudSyncRecord = {
    ...rec,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || rec.refreshToken,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
  };
  await writeSyncRecord(next, filePath);
  return next;
}

interface SyncRequestOpts {
  fetchImpl?: typeof fetch;
  filePath?: string;
  retryDelaysMs?: number[];
  chunkBytes?: number;
}

async function fetchCloudSyncApi(
  path: string,
  init: RequestInit,
  opts: SyncRequestOpts = {},
): Promise<{ res: Response; rec: LocalCloudSyncRecord }> {
  assertLocalMode();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const retryDelays = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let rec = await readSyncRecord(opts.filePath);
  rec = await refreshSyncRecordIfNeeded(rec, false, fetchImpl, opts.filePath);

  const sendOnce = (token: string) =>
    fetchImpl(`${rec.cloudUrl}${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

  const sendWithRetry = async (token: string): Promise<Response> => {
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        const res = await sendOnce(token);
        if (!TRANSIENT_SYNC_STATUSES.has(res.status) || attempt === retryDelays.length) {
          return res;
        }
      } catch (err) {
        if (attempt === retryDelays.length) throw err;
      }
      await sleep(retryDelays[attempt]!);
    }
    return sendOnce(token);
  };

  let res = await sendWithRetry(rec.accessToken!);
  if (res.status === 401) {
    rec = await refreshSyncRecordIfNeeded(rec, true, fetchImpl, opts.filePath);
    res = await sendWithRetry(rec.accessToken!);
  }
  if (res.status === 401) {
    await writeSyncRecord({ cloudUrl: rec.cloudUrl }, opts.filePath);
    throw new Error('云端同步授权已过期，请重新点击「连接云端同步」。');
  }
  return { res, rec };
}

async function postSyncBundleChunk(
  chunk: WorkspaceBundle,
  dryRun: boolean,
  opts: SyncRequestOpts,
): Promise<{ res: Response; rec: LocalCloudSyncRecord }> {
  const jsonStr = JSON.stringify({ bundle: chunk, dryRun });
  const rawBuf = Buffer.from(jsonStr, 'utf8');
  if (rawBuf.byteLength >= GZIP_THRESHOLD_BYTES) {
    const gz = gzipSync(rawBuf);
    const body = new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength);
    const out = await fetchCloudSyncApi(
      '/api/sync/bundle',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
        body,
      },
      opts,
    );
    // 兼容尚未支持 gzip 请求体的旧版自托管服务端：400 时降级明文 JSON 重试一次。
    if (out.res.status !== 400) return out;
  }
  return fetchCloudSyncApi(
    '/api/sync/bundle',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: jsonStr,
    },
    opts,
  );
}

export async function previewCloudSyncPush(
  caller: Caller,
  opts: SyncRequestOpts = {},
): Promise<WorkspaceImportPreview> {
  const bundle = await exportWorkspaceBundle(caller);
  const chunks = splitWorkspaceBundleIntoChunks(bundle, opts.chunkBytes ?? DEFAULT_SYNC_CHUNK_BYTES);
  const previews: WorkspaceImportPreview[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const { res } = await postSyncBundleChunk(chunks[i]!, true, opts);
    if (!res.ok) {
      const part = chunks.length > 1 ? `第 ${i + 1}/${chunks.length} 批，` : '';
      throw new Error(`云端预检失败（${part}HTTP ${res.status}）`);
    }
    const data = (await res.json()) as { preview: WorkspaceImportPreview };
    previews.push(data.preview);
  }
  return mergeWorkspaceImportPreviews(previews);
}

export async function runCloudSyncPush(
  caller: Caller,
  opts: SyncRequestOpts = {},
): Promise<WorkspaceImportPreview> {
  const bundle = await exportWorkspaceBundle(caller);
  const chunks = splitWorkspaceBundleIntoChunks(bundle, opts.chunkBytes ?? DEFAULT_SYNC_CHUNK_BYTES);
  const appliedList: WorkspaceImportPreview[] = [];
  let lastRec: LocalCloudSyncRecord | null = null;
  for (let i = 0; i < chunks.length; i += 1) {
    const { res, rec } = await postSyncBundleChunk(chunks[i]!, false, opts);
    if (!res.ok) {
      const part = chunks.length > 1 ? `第 ${i + 1}/${chunks.length} 批，` : '';
      throw new Error(`推送到云端失败（${part}HTTP ${res.status}）`);
    }
    const data = (await res.json()) as { applied: WorkspaceImportPreview };
    appliedList.push(data.applied);
    lastRec = rec;
  }
  if (lastRec) {
    await writeSyncRecord({ ...lastRec, lastPushAt: new Date().toISOString() }, opts.filePath);
  }
  return mergeWorkspaceImportPreviews(appliedList);
}

export async function previewCloudSyncPull(
  caller: Caller,
  opts: { fetchImpl?: typeof fetch; filePath?: string } = {},
): Promise<WorkspaceImportPreview> {
  const { res } = await fetchCloudSyncApi('/api/sync/bundle', { method: 'GET' }, opts);
  if (!res.ok) throw new Error(`读取云端数据失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { bundle: unknown };
  return previewWorkspaceBundleImport(caller, data.bundle);
}

export async function runCloudSyncPull(
  caller: Caller,
  opts: { fetchImpl?: typeof fetch; filePath?: string } = {},
): Promise<WorkspaceImportPreview> {
  const { res, rec } = await fetchCloudSyncApi('/api/sync/bundle', { method: 'GET' }, opts);
  if (!res.ok) throw new Error(`读取云端数据失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { bundle: unknown };
  const applied = await applyWorkspaceBundleImport(caller, data.bundle);
  await writeSyncRecord({ ...rec, lastPullAt: new Date().toISOString() }, opts.filePath);
  return applied.applied;
}
