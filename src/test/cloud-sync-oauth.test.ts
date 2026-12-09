import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSyncRedirectUri, workspaceBundleSchema } from '@/lib/workspace-bundle';
import {
  completeLocalCloudSyncOAuth,
  disconnectLocalCloudSync,
  getLocalCloudSyncStatus,
  previewCloudSyncPull,
  previewCloudSyncPush,
  runCloudSyncPull,
  runCloudSyncPush,
  startLocalCloudSyncOAuth,
} from '@/lib/local-cloud-sync.server';

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMinimalCaller() {
  const materials: Record<string, unknown>[] = [];
  const makeChain = (table: string) => {
    let op: 'select' | 'insert' | 'upsert' = 'select';
    let payload: unknown = null;
    const run = () => {
      if (table === 'workbench_settings') return [{ owner_id: 'u1', kb: { folders: [], conflicts: [] } }];
      if (table !== 'workbench_materials') return [];
      if (op === 'insert') {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((x, idx) => ({
          id: `00000000-0000-4000-8000-${String(materials.length + idx + 1).padStart(12, '0')}`,
          updated_at: '2026-12-09T04:00:00Z',
          deleted_at: null,
          ...(x as Record<string, unknown>),
        }));
        materials.push(...rows);
        return rows;
      }
      return materials;
    };
    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: (v: unknown) => {
        op = 'insert';
        payload = v;
        return chain;
      },
      upsert: (v: unknown) => {
        op = 'upsert';
        payload = v;
        return chain;
      },
      eq: () => chain,
      is: () => chain,
      order: () => chain,
      limit: () => chain,
      single: async () => ({ data: run()[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (v: { data: Record<string, unknown>[]; error: null }) => void) => resolve({ data: run(), error: null }),
    };
    return chain;
  };
  return { caller: { db: { from: (t: string) => makeChain(t) }, userId: 'u1' } as never, materials };
}

describe('本地版 <-> 云端 OAuth 同步权限隔离与 Push/Pull 闭环', () => {
  it('isSyncRedirectUri 仅放行本机回环 /api/sync/oauth-callback，与 /mcp 回调严格隔离', () => {
    expect(isSyncRedirectUri('http://localhost:3300/api/sync/oauth-callback')).toBe(true);
    expect(isSyncRedirectUri('http://127.0.0.1:45678/api/sync/oauth-callback')).toBe(true);
    expect(isSyncRedirectUri('http://127.0.0.1:45678/callback')).toBe(false);
    expect(isSyncRedirectUri('https://evil.example.com/api/sync/oauth-callback')).toBe(false);
  });

  it('完成 OAuth 授权 -> 推送预检与推送 -> 401 自动静默刷新 -> 拉取预检与拉取 -> 断开连接', async () => {
    process.env['AUTH_MODE'] = 'local';
    let access = '';
    let refresh = '';
    let seq = 1;
    let lastResource = '';
    let savedCode = { code: '', challenge: '', clientId: '' };
    let origin = '';

    const cloudBundle = workspaceBundleSchema.parse({
      version: 1,
      exportedAt: '2026-12-09T04:00:00Z',
      sourceEdition: 'wechat',
      folders: ['云端资料'],
      materials: [{ id: 'cm1', kind: 'knowledge', title: '云端产品手册', category: '云端资料', content: '来自云端的内容' }],
      playbooks: [],
      skills: [],
      memories: [],
      tasks: [],
      results: [],
      conflicts: [],
    });

    const srv = createServer(async (req, res) => {
      const u = new URL(req.url || '/', origin);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');

      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
          }),
        );
        return;
      }
      if (u.pathname === '/oauth/register') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ client_id: 'sync-client-1' }));
        return;
      }
      if (u.pathname === '/oauth/token') {
        const f = new URLSearchParams(raw);
        lastResource = f.get('resource') || '';
        if (f.get('grant_type') === 'authorization_code') {
          const computed = createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
          if (f.get('code') !== savedCode.code || computed !== savedCode.challenge) {
            res.writeHead(400);
            res.end('{}');
            return;
          }
          access = `sync-at-${seq++}`;
          refresh = `sync-rt-${seq++}`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 3600 }));
          return;
        }
        if (f.get('grant_type') === 'refresh_token' && f.get('refresh_token') === refresh) {
          access = `sync-at-${seq++}`;
          refresh = `sync-rt-${seq++}`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 3600 }));
          return;
        }
        res.writeHead(400);
        res.end('{}');
        return;
      }
      if (u.pathname === '/api/sync/bundle') {
        if (req.headers.authorization !== `Bearer ${access}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ bundle: cloudBundle }));
          return;
        }
        const body = JSON.parse(raw) as { dryRun: boolean };
        const preview = {
          materials: { added: 1, skipped: 0, renamed: 0 },
          foldersAdded: 0,
          playbooks: { added: 0, skipped: 0, renamed: 0 },
          skills: { added: 0, skipped: 0, renamed: 0 },
          memories: { added: 0, skipped: 0, renamed: 0 },
          tasks: { added: 0, skipped: 0, renamed: 0 },
          results: { added: 0, skipped: 0, renamed: 0 },
          conflicts: { added: 0, skipped: 0, renamed: 0 },
          totalAdded: 1,
          totalSkipped: 0,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body.dryRun ? { preview } : { applied: preview }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    servers.push(srv);
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bad addr');
    origin = `http://127.0.0.1:${addr.port}`;

    const dir = makeTempDir('xiansuo-sync-');
    const filePath = join(dir, 'cloud-sync.json');

    const started = await startLocalCloudSyncOAuth('http://localhost:3300', {
      filePath,
      cloudUrlOverride: origin,
    });
    const authUrl = new URL(started.authUrl);
    expect(authUrl.searchParams.get('resource')).toBe(`${origin}/api/sync`);
    expect(authUrl.searchParams.get('redirect_uri')).toBe('http://localhost:3300/api/sync/oauth-callback');

    savedCode = {
      code: 'auth-code-1',
      challenge: authUrl.searchParams.get('code_challenge')!,
      clientId: authUrl.searchParams.get('client_id')!,
    };
    await completeLocalCloudSyncOAuth('auth-code-1', authUrl.searchParams.get('state')!, { filePath });
    expect(lastResource).toBe(`${origin}/api/sync`);

    const st1 = await getLocalCloudSyncStatus(filePath);
    expect(st1.connected).toBe(true);

    const { caller, materials } = createMinimalCaller();
    const pushPreview = await previewCloudSyncPush(caller, { filePath });
    expect(pushPreview.totalAdded).toBe(1);

    // 模拟 access_token 过期 -> 自动用 refresh_token 无感续期后推送成功
    access = 'expired';
    const pushDone = await runCloudSyncPush(caller, { filePath });
    expect(pushDone.totalAdded).toBe(1);

    const pullPreview = await previewCloudSyncPull(caller, { filePath });
    expect(pullPreview.materials.added).toBe(1);
    const pullDone = await runCloudSyncPull(caller, { filePath });
    expect(pullDone.materials.added).toBe(1);
    expect(materials).toHaveLength(1);

    const afterDisconnect = await disconnectLocalCloudSync(filePath);
    expect(afterDisconnect.connected).toBe(false);
  });
});
