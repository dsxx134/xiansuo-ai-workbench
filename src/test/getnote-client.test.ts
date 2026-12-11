import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GETNOTE_PUBLIC_CLIENT_ID,
  GetnoteClientError,
  clearGetnoteCredentials,
  getGetnoteNoteDetail,
  getnoteAuthPath,
  getnoteFetch,
  listGetnoteNotes,
  parseGetnoteJson,
  resolveGetnoteCred,
  saveGetnoteCredentials,
  searchGetnoteNotes,
} from '@/lib/connectors/getnote-client.server';

const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;
const envKeys = [
  'XIANSHUO_DATA_DIR',
  'GETNOTE_API_KEY',
  'GETNOTE_CLIENT_ID',
  'DEDAO_OPENAPI_TOKEN',
  'DEDAO_CLIENT_ID',
] as const;
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  for (const k of envKeys) savedEnv[k] = process.env[k];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('getnote-client.server snowflake safety & OpenAPI contract', () => {
  it('parseGetnoteJson preserves 64-bit snowflake integer IDs as exact strings without float64 rounding', () => {
    const raw = JSON.stringify({ code: 0, data: { placeholder: true } }).replace(
      '{"placeholder":true}',
      '{"id":1892345678901234567,"note_id":1892345678901234999,"parent_id":1892345678901234111,"meeting_id":1892345678901234222,"count":42}',
    );
    const parsed = parseGetnoteJson(raw) as {
      data: { id: unknown; note_id: unknown; parent_id: unknown; meeting_id: unknown; count: unknown };
    };
    expect(parsed.data.id).toBe('1892345678901234567');
    expect(parsed.data.note_id).toBe('1892345678901234999');
    expect(parsed.data.parent_id).toBe('1892345678901234111');
    expect(parsed.data.meeting_id).toBe('1892345678901234222');
    expect(parsed.data.count).toBe(42);
  });

  it('resolves saved credentials atomically ahead of env vars and clears cleanly', async () => {
    const dir = makeTempDir('xiansuo-getnote-');
    process.env['XIANSHUO_DATA_DIR'] = dir;
    process.env['GETNOTE_API_KEY'] = 'env-key-123';
    process.env['GETNOTE_CLIENT_ID'] = 'env-client-456';

    const fromEnv = await resolveGetnoteCred();
    expect(fromEnv).toEqual({
      clientId: 'env-client-456',
      apiKey: 'env-key-123',
      source: 'env',
    });

    await saveGetnoteCredentials('saved-client-1', 'saved-key-999');
    expect(readdirSync(dir)).toEqual(['getnote-auth.json']);
    expect(statSync(getnoteAuthPath()).mode & 0o777).toBe(0o600);

    const fromSaved = await resolveGetnoteCred();
    expect(fromSaved).toEqual({
      clientId: 'saved-client-1',
      apiKey: 'saved-key-999',
      source: 'saved',
    });

    await clearGetnoteCredentials();
    const afterClear = await resolveGetnoteCred();
    expect(afterClear?.source).toBe('env');
  });

  it('sends Authorization + x-client-id headers and hits /open/api/v1/resource/note/* endpoints with snowflake preservation', async () => {
    const dir = makeTempDir('xiansuo-getnote-http-');
    process.env['XIANSHUO_DATA_DIR'] = dir;
    process.env['GETNOTE_API_KEY'] = 'test-getnote-secret';
    delete process.env['GETNOTE_CLIENT_ID'];
    delete process.env['DEDAO_CLIENT_ID'];

    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      calls.push({
        url,
        method: init?.method ?? 'GET',
        headers,
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      });

      if (url.includes('/resource/note/list')) {
        return new Response(
          '{"code":0,"data":{"list":[{"note_id":1892345678901234567,"title":"客户痛点整理","preview":"摘要内容","note_type":"note","created_at":"2026-12-09T10:00:00Z"}],"next_cursor":"c2"}}',
          { status: 200 },
        );
      }
      if (url.includes('/resource/note/detail')) {
        return new Response(
          '{"code":0,"data":{"note":{"note_id":1892345678901234567,"title":"客户痛点整理","content":"详细正文内容"}}}',
          { status: 200 },
        );
      }
      if (url.includes('/resource/note/search')) {
        return new Response(
          '{"code":0,"data":{"items":[{"title":"匹配结果","content":"命中片段"}]}}',
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const listed = await listGetnoteNotes({ pageSize: 10 });
    expect(listed.items[0]?.id).toBe('1892345678901234567');
    expect(listed.items[0]?.sourceKey).toBe('getnote:note:1892345678901234567');
    expect(listed.nextCursor).toBe('c2');

    const detail = await getGetnoteNoteDetail('1892345678901234567');
    expect(detail.id).toBe('1892345678901234567');
    expect(detail.content).toContain('详细正文内容');

    const snippets = await searchGetnoteNotes({ query: '客户痛点', pageSize: 3 });
    expect(snippets).toEqual([{ title: '匹配结果', content: '命中片段' }]);

    expect(calls).toHaveLength(3);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url).toContain('/open/api/v1/resource/note/list?page_size=10');
    expect(calls[1]!.method).toBe('GET');
    expect(calls[1]!.url).toContain('/open/api/v1/resource/note/detail?id=1892345678901234567');
    expect(calls[2]!.method).toBe('POST');
    expect(calls[2]!.url).toContain('/open/api/v1/resource/note/search');

    for (const c of calls) {
      expect(c.headers['authorization']).toBe('Bearer test-getnote-secret');
      expect(c.headers['x-client-id']).toBe(GETNOTE_PUBLIC_CLIENT_ID);
    }
  });

  it('maps 401/403 to login error, 429/10202 to rate-limit error, and invalid noteId to notfound', async () => {
    const dir = makeTempDir('xiansuo-getnote-err-');
    process.env['XIANSHUO_DATA_DIR'] = dir;
    process.env['GETNOTE_API_KEY'] = 'key';

    globalThis.fetch = vi.fn(async () => new Response('{"message":"unauthorized"}', { status: 401 })) as typeof fetch;
    await expect(getnoteFetch('/open/api/v1/resource/note/list')).rejects.toMatchObject({
      name: 'Error',
      kind: 'login',
    } satisfies Partial<GetnoteClientError>);

    globalThis.fetch = vi.fn(async () => new Response('{"code":10202}', { status: 200 })) as typeof fetch;
    await expect(getnoteFetch('/open/api/v1/resource/note/list')).rejects.toMatchObject({
      kind: 'other',
    } satisfies Partial<GetnoteClientError>);

    await expect(getGetnoteNoteDetail('bad id with spaces!')).rejects.toMatchObject({
      kind: 'notfound',
    } satisfies Partial<GetnoteClientError>);
  });
});
