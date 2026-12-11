import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { isSyncRedirectUri, parseManualCloudSyncCallback, workspaceBundleSchema } from '@/lib/workspace-bundle';
import {
  completeLocalCloudSyncOAuth,
  disconnectLocalCloudSync,
  getLocalCloudSyncStatus,
  previewCloudSyncPull,
  previewCloudSyncPush,
  runBidirectionalSync,
  runCloudSyncPull,
  runCloudSyncPush,
  setLocalAutoSyncEnabled,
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

  it('parseManualCloudSyncCallback 解析完整回跳链接与参数串，并拒绝取消或残缺输入', () => {
    expect(
      parseManualCloudSyncCallback(
        'http://localhost:3300/api/sync/oauth-callback?state=st_abc&iss=https%3A%2F%2Fwork.xiansuoai.com&code=cd_123',
      ),
    ).toEqual({ code: 'cd_123', state: 'st_abc' });
    expect(parseManualCloudSyncCallback('?code=cd_456&state=st_xyz')).toEqual({ code: 'cd_456', state: 'st_xyz' });
    expect(parseManualCloudSyncCallback('code=cd_789&state=st_999')).toEqual({ code: 'cd_789', state: 'st_999' });
    expect(() =>
      parseManualCloudSyncCallback('http://localhost:3300/api/sync/oauth-callback?error=access_denied&state=st_1'),
    ).toThrow(/取消/);
    expect(() => parseManualCloudSyncCallback('https://work.xiansuoai.com/settings')).toThrow(/授权链接/);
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

  it('大数据量推送自动按批 gzip 压缩传输，并在隧道偶发 502 时自动重试恢复', async () => {
    process.env['AUTH_MODE'] = 'local';
    let origin = '';
    let postCount = 0;
    let gzipCount = 0;
    let injected502 = false;
    const receivedMaterials: string[] = [];

    const srv = createServer(async (req, res) => {
      const u = new URL(req.url || '/', origin);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const buf = Buffer.concat(chunks);

      if (u.pathname === '/api/sync/bundle' && req.method === 'POST') {
        postCount += 1;
        if (!injected502) {
          injected502 = true;
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad gateway' }));
          return;
        }
        const isGzip = (req.headers['content-encoding'] ?? '').toString().includes('gzip');
        if (isGzip) gzipCount += 1;
        const raw = isGzip ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
        const parsed = JSON.parse(raw) as { dryRun: boolean; bundle: { materials: { title: string }[] } };
        const count = parsed.bundle.materials.length;
        if (!parsed.dryRun) {
          receivedMaterials.push(...parsed.bundle.materials.map((m) => m.title));
        }
        const stats = {
          materials: { added: count, skipped: 0, renamed: 0 },
          foldersAdded: 0,
          playbooks: { added: 0, skipped: 0, renamed: 0 },
          skills: { added: 0, skipped: 0, renamed: 0 },
          memories: { added: 0, skipped: 0, renamed: 0 },
          tasks: { added: 0, skipped: 0, renamed: 0 },
          results: { added: 0, skipped: 0, renamed: 0 },
          conflicts: { added: 0, skipped: 0, renamed: 0 },
          totalAdded: count,
          totalSkipped: 0,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(parsed.dryRun ? { preview: stats } : { applied: stats }));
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

    const dir = makeTempDir('xiansuo-chunk-');
    const filePath = join(dir, 'cloud-sync.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        cloudUrl: origin,
        accessToken: 'sync-tok',
        refreshToken: 'sync-rt',
        expiresAt: Date.now() + 3600_000,
      }),
    );

    const { caller, materials } = createMinimalCaller();
    materials.push(
      { id: 'm1', kind: 'knowledge', title: '大资料一', category: '知识库', content: '一'.repeat(2500), source: '', path: '', alias: '', real_name: '' },
      { id: 'm2', kind: 'knowledge', title: '大资料二', category: '知识库', content: '二'.repeat(2500), source: '', path: '', alias: '', real_name: '' },
      { id: 'm3', kind: 'knowledge', title: '大资料三', category: '知识库', content: '三'.repeat(2500), source: '', path: '', alias: '', real_name: '' },
    );

    const preview = await previewCloudSyncPush(caller, { filePath, chunkBytes: 8000, retryDelaysMs: [10, 10] });
    expect(preview.materials.added).toBe(3);
    expect(injected502).toBe(true);
    expect(gzipCount).toBeGreaterThanOrEqual(2);
    expect(postCount).toBeGreaterThanOrEqual(4); // 至少 3 批 + 1 次 502 重试

    const applied = await runCloudSyncPush(caller, { filePath, chunkBytes: 8000, retryDelaysMs: [10, 10] });
    expect(applied.materials.added).toBe(3);
    expect(receivedMaterials).toEqual(['大资料一', '大资料二', '大资料三']);
  });

  it('runBidirectionalSync：首轮拉推收敛 + 水位未变零传输跳过 + 自动同步开关生效', async () => {
    process.env['AUTH_MODE'] = 'local';
    let origin = '';
    let remoteWatermark = 'wm-v1';
    let getBundleCount = 0;
    let postBundleCount = 0;

    const srv = createServer(async (req, res) => {
      const u = new URL(req.url || '/', origin);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      if (u.pathname === '/api/sync/watermark' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ watermark: remoteWatermark, serverTime: new Date().toISOString() }));
        return;
      }
      if (u.pathname === '/api/sync/bundle' && req.method === 'GET') {
        getBundleCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            bundle: workspaceBundleSchema.parse({
              version: 1,
              exportedAt: '2026-12-09T10:00:00Z',
              sourceEdition: 'wechat',
              materials: [
                {
                  id: '99999999-9999-4999-8999-999999999999',
                  kind: 'knowledge',
                  title: '云端新增文档',
                  category: '业务',
                  content: '云端内容',
                  updated_at: '2026-12-09T10:00:00Z',
                },
              ],
            }),
          }),
        );
        return;
      }
      if (u.pathname === '/api/sync/bundle' && req.method === 'POST') {
        postBundleCount += 1;
        const zero = { added: 0, updated: 0, deleted: 0, skipped: 1, renamed: 0 };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            applied: {
              materials: zero,
              foldersAdded: 0,
              playbooks: zero,
              skills: zero,
              memories: zero,
              tasks: zero,
              results: zero,
              conflicts: zero,
              totalAdded: 0,
              totalUpdated: 0,
              totalDeleted: 0,
              totalSkipped: 1,
            },
          }),
        );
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

    const dir = makeTempDir('xiansuo-bi-');
    const filePath = join(dir, 'cloud-sync.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        cloudUrl: origin,
        accessToken: 'sync-tok',
        refreshToken: 'sync-rt',
        expiresAt: Date.now() + 3600_000,
      }),
    );

    const { caller, materials } = createMinimalCaller();

    // 1. 首次双向同步 -> Pull 拉入云端文档 + Push 推本机状态
    const r1 = await runBidirectionalSync(caller, { filePath });
    expect(r1.ok).toBe(true);
    expect(r1.reason).toBe('synced');
    expect(r1.changedLocal).toBe(true);
    expect(materials).toHaveLength(1);
    expect(getBundleCount).toBe(1);
    expect(postBundleCount).toBe(1);

    // 2. 紧接着再跑一次（双端水位均未变） -> 零 bundle 传输直接跳过
    const r2 = await runBidirectionalSync(caller, { filePath });
    expect(r2.ok).toBe(true);
    expect(r2.skipped).toBe(true);
    expect(r2.reason).toBe('up_to_date');
    expect(getBundleCount).toBe(1);
    expect(postBundleCount).toBe(1);

    // 3. 仅云端水位变化 -> 只拉不推
    remoteWatermark = 'wm-v2';
    const r3 = await runBidirectionalSync(caller, { filePath });
    expect(r3.ok).toBe(true);
    expect(getBundleCount).toBe(2);
    expect(postBundleCount).toBe(1);

    // 4. 关闭自动同步开关 -> respectAutoFlag 时自动跳过，手动强制仍可执行
    const stOff = await setLocalAutoSyncEnabled(false, filePath);
    expect(stOff.autoSyncEnabled).toBe(false);
    const r4 = await runBidirectionalSync(caller, { filePath, respectAutoFlag: true });
    expect(r4.skipped).toBe(true);
    expect(r4.reason).toBe('auto_disabled');
  });

  it('刷新令牌遇到云端 524 / 5xx 临时超时时不清空本地 refreshToken，恢复后可自动续期同步', async () => {
    let failRefresh = true;
    let refreshAttempt = 0;
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/oauth/token' && req.method === 'POST') {
        refreshAttempt += 1;
        if (failRefresh) {
          res.writeHead(524, { 'Content-Type': 'text/plain' });
          res.end('Cloudflare 524 Timeout');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'fresh-tok', refresh_token: 'fresh-rt', expires_in: 3600 }));
        return;
      }
      if (u.pathname === '/api/sync/watermark') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, watermark: 'wm-after-524' }));
        return;
      }
      if (u.pathname === '/api/sync/bundle' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ bundle: workspaceBundleSchema.parse({ version: 1, exportedAt: '2026-12-09T16:40:00Z', sourceEdition: 'wechat' }) }));
        return;
      }
      if (u.pathname === '/api/sync/bundle' && req.method === 'POST') {
        const zero = { added: 0, updated: 0, deleted: 0, skipped: 1, renamed: 0 };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ applied: { materials: zero, foldersAdded: 0, playbooks: zero, skills: zero, memories: zero, tasks: zero, results: zero, conflicts: zero, totalAdded: 0, totalUpdated: 0, totalDeleted: 0, totalSkipped: 1 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const { port } = server.address() as { port: number };
    const origin = `http://127.0.0.1:${port}`;

    const dir = makeTempDir('xiansuo-524-');
    const filePath = join(dir, 'cloud-sync.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        cloudUrl: origin,
        clientId: 'cid-1',
        accessToken: 'expired-tok',
        refreshToken: 'valid-rt',
        expiresAt: Date.now() - 1000,
        tokenEndpoint: `${origin}/oauth/token`,
      }),
    );

    const { caller } = createMinimalCaller();
    const first = await runBidirectionalSync(caller, { filePath });
    expect(first.ok).toBe(false);
    // 关键断言：遇到 524 后仍保持 connected（refreshToken 绝不被抹掉）
    const statusAfter524 = await getLocalCloudSyncStatus(filePath);
    expect(statusAfter524.connected).toBe(true);

    // 云端恢复后第二次同步自动续期成功，无需重新 OAuth 登录
    failRefresh = false;
    const second = await runBidirectionalSync(caller, { filePath });
    expect(second.ok).toBe(true);
    expect(refreshAttempt).toBeGreaterThanOrEqual(2);
  });
});
