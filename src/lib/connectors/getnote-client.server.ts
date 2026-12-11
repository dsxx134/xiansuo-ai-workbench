// 得到大脑 / Get笔记官方 OAuth 与 OpenAPI 统一客户端：
// 1. 统一解析凭据（工作台已保存凭据 -> 环境变量 -> ~/.getnote/config.json）
// 2. 原子写入与读取本地凭据文件（via local-json-store.server）
// 3. 统一携带 Authorization + x-client-id 并使用 parseGetnoteJson 防 64 位雪花 ID 丢精度
import { unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '@/lib/local-json-store.server';
import { localConfigDir } from '../local-model-config.server';
import { getnoteSource, type FailKind } from './connector';
import {
  DEDAO_OPENAPI_BASE,
  extractDedaoSnippets,
  formatGetnoteNote,
  parseGetnoteJson,
  type DedaoSnippet,
} from './dedao';

export { parseGetnoteJson };

export const GETNOTE_PUBLIC_CLIENT_ID = 'cli_a1b2c3d4e5f6789012345678abcdef90';

export interface GetnoteCred {
  clientId: string;
  apiKey: string;
  source: 'saved' | 'env' | 'cli';
}

export interface GetnoteListItem {
  id: string;
  sourceKey: string;
  title: string;
  meta: string;
  noteType: string;
}

export interface GetnoteDetailResult {
  id: string;
  source: string;
  title: string;
  content: string;
  generating: boolean;
}

export class GetnoteClientError extends Error {
  constructor(
    public kind: FailKind,
    message: string,
  ) {
    super(message);
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const parseJsonSafe = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const parseGetnoteSafe = (text: string): unknown => {
  try {
    return parseGetnoteJson(text);
  } catch {
    return null;
  }
};
const str = (o: Obj, ...keys: string[]): string => {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  return '';
};
const listOf = (o: Obj, ...keys: string[]): Obj[] => {
  for (const k of keys) {
    const v = o[k];
    if (Array.isArray(v)) return v.filter(isObj);
  }
  return [];
};

export function getnoteAuthPath(): string {
  return join(localConfigDir(), 'getnote-auth.json');
}

export async function resolveGetnoteCred(): Promise<GetnoteCred | null> {
  const saved = await readJsonSafe<unknown>(getnoteAuthPath(), null);
  if (
    isObj(saved) &&
    typeof saved['apiKey'] === 'string' &&
    saved['apiKey'] &&
    typeof saved['clientId'] === 'string' &&
    saved['clientId']
  ) {
    return { clientId: saved['clientId'], apiKey: saved['apiKey'], source: 'saved' };
  }

  const envKey = process.env['GETNOTE_API_KEY']?.trim() || process.env['DEDAO_OPENAPI_TOKEN']?.trim();
  const envClient =
    process.env['GETNOTE_CLIENT_ID']?.trim() ||
    process.env['DEDAO_CLIENT_ID']?.trim() ||
    GETNOTE_PUBLIC_CLIENT_ID;
  if (envKey) return { clientId: envClient, apiKey: envKey, source: 'env' };

  const cliCfg = await readJsonSafe<unknown>(join(homedir(), '.getnote', 'config.json'), null);
  if (isObj(cliCfg) && typeof cliCfg['api_key'] === 'string' && cliCfg['api_key']) {
    return {
      clientId: str(cliCfg, 'client_id') || GETNOTE_PUBLIC_CLIENT_ID,
      apiKey: cliCfg['api_key'],
      source: 'cli',
    };
  }
  return null;
}

export async function saveGetnoteCredentials(clientId: string, apiKey: string): Promise<void> {
  await writeJsonAtomic(
    getnoteAuthPath(),
    { clientId: clientId.trim(), apiKey: apiKey.trim(), updatedAt: new Date().toISOString() },
    { dirMode: 0o700, fileMode: 0o600, pretty: true },
  );
}

export async function clearGetnoteCredentials(): Promise<void> {
  await unlink(getnoteAuthPath()).catch(() => undefined);
}

export async function startGetnoteDeviceAuth(): Promise<{
  code: string;
  verificationUri: string;
  userCode: string;
  expiresIn: number;
  interval: number;
}> {
  const res = await fetch(`${DEDAO_OPENAPI_BASE}/open/api/v1/oauth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: GETNOTE_PUBLIC_CLIENT_ID }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`发起得到大脑授权失败（HTTP ${res.status}）`);
  const j = parseJsonSafe(text);
  const d = isObj(j) && isObj(j['data']) ? j['data'] : isObj(j) ? j : {};
  const code = str(d, 'device_code', 'code');
  const verificationUri = str(d, 'verification_uri_complete', 'verification_uri');
  const userCode = str(d, 'user_code');
  if (!code || !verificationUri) throw new Error('得到大脑没有返回有效的授权地址');
  return {
    code,
    verificationUri,
    userCode,
    expiresIn: typeof d['expires_in'] === 'number' ? d['expires_in'] : 300,
    interval: typeof d['interval'] === 'number' ? d['interval'] : 5,
  };
}

export async function pollGetnoteDeviceAuth(deviceCode: string): Promise<{ status: 'pending' | 'ready' }> {
  const res = await fetch(`${DEDAO_OPENAPI_BASE}/open/api/v1/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'device_code',
      device_code: deviceCode,
      client_id: GETNOTE_PUBLIC_CLIENT_ID,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  const j = parseJsonSafe(text);
  const obj = isObj(j) ? j : {};
  const d = isObj(obj['data']) ? obj['data'] : obj;
  const errCode = str(obj, 'error', 'error_code');
  if (errCode === 'authorization_pending' || errCode === 'slow_down' || (!res.ok && /pending|waiting/i.test(text))) {
    return { status: 'pending' };
  }
  if (!res.ok) {
    throw new Error(str(obj, 'error_description', 'message') || '得到大脑授权尚未通过或已过期，请重试');
  }
  const apiKey = str(d, 'api_key', 'access_token');
  const clientId = str(d, 'client_id') || GETNOTE_PUBLIC_CLIENT_ID;
  if (!apiKey) return { status: 'pending' };

  await saveGetnoteCredentials(clientId, apiKey);
  return { status: 'ready' };
}

export async function getnoteFetch(
  pathAndQuery: string,
  opts?: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number },
): Promise<Obj> {
  const cred = await resolveGetnoteCred();
  if (!cred) {
    throw new GetnoteClientError('login', '得到大脑还没有连接授权，请先点击授权或填写 API Key');
  }
  const res = await fetch(`${DEDAO_OPENAPI_BASE}${pathAndQuery}`, {
    method: opts?.method ?? 'GET',
    headers: {
      authorization: `Bearer ${cred.apiKey}`,
      'x-client-id': cred.clientId,
      'content-type': 'application/json',
    },
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    signal: AbortSignal.timeout(opts?.timeoutMs ?? 20_000),
  });
  const raw = await res.text();
  const parsed = parseGetnoteSafe(raw);
  const obj = isObj(parsed) ? parsed : {};
  if (res.status === 401 || res.status === 403) {
    throw new GetnoteClientError('login', '得到大脑授权已失效，请重新连接授权');
  }
  if (res.status === 429 || obj['code'] === 10202) {
    throw new GetnoteClientError('other', '得到大脑接口请求太快（触发限流），请等几秒再试');
  }
  if (!res.ok) {
    throw new GetnoteClientError('other', str(obj, 'message') || `得到大脑读取失败（HTTP ${res.status}）`);
  }
  return isObj(obj['data']) ? obj['data'] : obj;
}

export async function listGetnoteNotes(input: {
  query?: string;
  cursor?: string;
  pageSize?: number;
  timeoutMs?: number;
}): Promise<{ items: GetnoteListItem[]; nextCursor: string; snippets: DedaoSnippet[] }> {
  const qs = new URLSearchParams({ page_size: String(input.pageSize ?? 20) });
  if (input.cursor?.trim()) qs.set('cursor', input.cursor.trim());
  const d = await getnoteFetch(`/open/api/v1/resource/note/list?${qs.toString()}`, {
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
  const rows = listOf(d, 'list', 'items', 'notes');
  const q = (input.query ?? '').trim().toLowerCase();
  const items = rows
    .map((n) => {
      const id = str(n, 'note_id', 'id');
      const title = str(n, 'title') || str(n, 'preview').slice(0, 40) || `得到大脑笔记 ${id}`;
      const noteType = str(n, 'note_type', 'type');
      const created = str(n, 'created_at', 'updated_at').slice(0, 16);
      const preview = str(n, 'preview').slice(0, 80);
      return {
        id,
        sourceKey: getnoteSource(id),
        title,
        meta: [created, noteType, preview].filter(Boolean).join(' · '),
        noteType,
      };
    })
    .filter((x) => x.id && (!q || x.title.toLowerCase().includes(q) || x.meta.toLowerCase().includes(q)));

  const snippets = extractDedaoSnippets(d, 3);
  const fallbackSnippets =
    snippets.length > 0
      ? snippets
      : rows
          .map((n) => ({
            title: str(n, 'title') || '得到笔记',
            content: str(n, 'content', 'text', 'summary', 'body', 'preview').slice(0, 1500),
          }))
          .filter((s) => s.content)
          .slice(0, 3);

  return {
    items: items.slice(0, 40),
    nextCursor: str(d, 'next_cursor', 'cursor'),
    snippets: fallbackSnippets,
  };
}

export async function getGetnoteNoteDetail(
  noteId: string,
  hintTitle = '',
  opts?: { timeoutMs?: number },
): Promise<GetnoteDetailResult> {
  const cleanId = noteId.trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(cleanId)) {
    throw new GetnoteClientError('notfound', '笔记编号格式无效');
  }
  const d = await getnoteFetch(`/open/api/v1/resource/note/detail?id=${encodeURIComponent(cleanId)}`, {
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  const noteObj = isObj(d['note']) ? d['note'] : d;
  const formatted = formatGetnoteNote(noteObj, hintTitle || `得到大脑笔记 ${cleanId}`);
  return {
    id: cleanId,
    source: getnoteSource(cleanId),
    title: formatted.title,
    content: formatted.content,
    generating: formatted.generating,
  };
}

export async function searchGetnoteNotes(input: {
  query: string;
  page?: number;
  pageSize?: number;
  timeoutMs?: number;
}): Promise<DedaoSnippet[]> {
  const d = await getnoteFetch('/open/api/v1/resource/note/search', {
    method: 'POST',
    body: {
      query: input.query.trim().slice(0, 60),
      page: input.page ?? 1,
      page_size: input.pageSize ?? 5,
    },
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  });
  const snippets = extractDedaoSnippets(d, 3);
  if (snippets.length > 0) return snippets;
  return listOf(d, 'list', 'items', 'notes')
    .map((n) => ({
      title: str(n, 'title', 'note_title', 'subject') || '得到笔记',
      content: str(n, 'content', 'text', 'summary', 'body', 'preview').slice(0, 1500),
    }))
    .filter((s) => s.content)
    .slice(0, 3);
}
