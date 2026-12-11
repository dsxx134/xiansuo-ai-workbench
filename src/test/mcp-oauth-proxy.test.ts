import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  McpOAuthProxyClient,
  getLoginPromptState,
  getStoredToken,
  parseSseEvents,
  proxyAwareFetch,
  resolveEnvProxyUrl,
  runInteractiveOAuthLogin,
  saveStoredToken,
} from '../../plugins/xiansuo-workbench/scripts/oauth-proxy-lib.mjs';
// @ts-expect-error ESM script module without .d.ts
import { probeAgyModels, resetAgyModelsProbeCache } from '../../scripts/bridge/adapters.mjs';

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

async function startMockOAuthMcpServer() {
  let validAccess = '';
  let validRefresh = '';
  let tokenSeq = 1;
  let refreshRevoked = false;
  let failNext503 = false;
  let failNextRefresh503 = false;
  let registerCount = 0;
  let refreshCallCount = 0;
  const issuedCodes = new Map<string, { clientId: string; redirectUri: string; challenge: string }>();
  let origin = '';

  const srv = createServer(async (req, res) => {
    const url = new URL(req.url || '/', origin);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString('utf8');

    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          code_challenge_methods_supported: ['S256'],
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      registerCount += 1;
      const body = JSON.parse(rawBody || '{}');
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ client_id: `client-${tokenSeq}`, redirect_uris: body.redirect_uris }));
      return;
    }
    if (url.pathname === '/oauth/authorize' && req.method === 'GET') {
      const clientId = url.searchParams.get('client_id') || '';
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      const challenge = url.searchParams.get('code_challenge') || '';
      const state = url.searchParams.get('state') || '';
      const code = `code-${tokenSeq++}`;
      issuedCodes.set(code, { clientId, redirectUri, challenge });
      const back = new URL(redirectUri);
      back.searchParams.set('code', code);
      back.searchParams.set('state', state);
      res.writeHead(302, { Location: back.toString() });
      res.end();
      return;
    }
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      const form = new URLSearchParams(rawBody);
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        const code = form.get('code') || '';
        const verifier = form.get('code_verifier') || '';
        const rec = issuedCodes.get(code);
        const computed = createHash('sha256').update(verifier).digest('base64url');
        if (!rec || rec.challenge !== computed || rec.clientId !== form.get('client_id')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        issuedCodes.delete(code);
        validAccess = `access-${tokenSeq++}`;
        validRefresh = `refresh-${tokenSeq++}`;
        refreshRevoked = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: validAccess, refresh_token: validRefresh, expires_in: 3600 }));
        return;
      }
      if (grantType === 'refresh_token') {
        refreshCallCount += 1;
        if (failNextRefresh503) {
          failNextRefresh503 = false;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'temporarily_unavailable' }));
          return;
        }
        if (refreshRevoked || form.get('refresh_token') !== validRefresh) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        validAccess = `access-${tokenSeq++}`;
        validRefresh = `refresh-${tokenSeq++}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: validAccess, refresh_token: validRefresh, expires_in: 3600 }));
        return;
      }
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
      if (failNext503) {
        failNext503 = false;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'authorization server unreachable' }));
        return;
      }
      const auth = req.headers.authorization || '';
      if (!validAccess || auth !== `Bearer ${validAccess}`) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'www-authenticate': `Bearer realm="mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const rpc = JSON.parse(rawBody || '{}');
      if (rpc.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const payload = {
        jsonrpc: '2.0',
        id: rpc.id,
        result: { tools: [{ name: 'sync_workbench_delta' }, { name: 'list_tasks' }] },
      };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  servers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bad server addr');
  origin = `http://127.0.0.1:${addr.port}`;

  return {
    mcpUrl: `${origin}/mcp`,
    expireAccessOnly: () => {
      validAccess = 'expired-on-server';
    },
    revokeAll: () => {
      validAccess = 'revoked';
      refreshRevoked = true;
    },
    injectOne503: () => {
      failNext503 = true;
    },
    injectOneRefresh503: () => {
      failNextRefresh503 = true;
    },
    getStats: () => ({ registerCount, refreshCallCount }),
  };
}

describe('MCP OAuth 自动跳转登录代理', () => {
  it('parseSseEvents 正确提取多段 SSE JSON-RPC 消息', () => {
    const raw = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\nevent: message\ndata: [DONE]\n\n';
    expect(parseSseEvents(raw)).toEqual([{ jsonrpc: '2.0', id: 1, result: { ok: true } }]);
  });

  it('401 自动发现+动态注册+PKCE+拉起浏览器回调换票+持久化，过期自动静默续期，撤销后再次自动弹登录', async () => {
    const srv = await startMockOAuthMcpServer();
    const dir = makeTempDir('xiansuo-oauth-');
    const storePath = join(dir, 'mcp-oauth-tokens.json');
    const openedUrls: string[] = [];

    const openBrowser = async (authUrl: string) => {
      openedUrls.push(authUrl);
      // 模拟用户在浏览器点同意：请求授权页拿到 302 跳转至本机回环 /callback 并触发换票
      const r1 = await fetch(authUrl, { redirect: 'manual' });
      expect(r1.status).toBe(302);
      const loc = r1.headers.get('location')!;
      expect(loc).toContain('http://127.0.0.1:');
      const r2 = await fetch(loc);
      expect(r2.status).toBe(200);
      expect(await r2.text()).toContain('已完成线索 AI 工作台授权');
    };

    const client = new McpOAuthProxyClient(srv.mcpUrl, {
      storePath,
      openBrowser,
      timeoutMs: 10_000,
      logErr: () => {},
    });

    // 1. 首次并发两次未授权调用 -> 仅弹出 1 次浏览器，两次请求均无缝成功
    const [r1, r2] = await Promise.all([
      client.sendJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      client.sendJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ]);
    expect(openedUrls).toHaveLength(1);
    expect((r1[0] as { result?: { tools?: { name: string }[] } })?.result?.tools?.map((t) => t.name)).toContain(
      'sync_workbench_delta',
    );
    expect((r2[0] as { id?: number })?.id).toBe(2);

    const saved1 = getStoredToken(srv.mcpUrl, storePath);
    expect(saved1?.['accessToken']).toBeTruthy();
    expect(saved1?.['refreshToken']).toBeTruthy();

    // 2. access_token 在服务端失效 -> 自动静默 refresh_token 续期，绝不再次弹浏览器
    srv.expireAccessOnly();
    const r3 = await client.sendJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    expect(openedUrls).toHaveLength(1);
    expect((r3[0] as { id?: number })?.id).toBe(3);
    const saved2 = getStoredToken(srv.mcpUrl, storePath);
    expect(saved2?.['refreshToken']).not.toBe(saved1?.['refreshToken']);

    // 3. 通知 (202) 透传不输出响应；ping 本地直回
    expect(await client.sendJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).toEqual([]);
    expect(await client.sendJsonRpc({ jsonrpc: '2.0', id: 9, method: 'ping' })).toEqual([
      { jsonrpc: '2.0', id: 9, result: {} },
    ]);

    // 4. 机主在设置页断开授权 (refresh_token 被撤销) -> 清缓存并自动再次弹浏览器登录
    srv.revokeAll();
    const r4 = await client.sendJsonRpc({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    expect(openedUrls).toHaveLength(2);
    expect((r4[0] as { id?: number })?.id).toBe(4);

    // 5. 若旧进程被强杀留下死 PID 锁文件 -> 毫秒级自动接管并重弹登录，不死等 4 分钟
    const lockPath = join(dir, 'mcp-oauth-login.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999, startedAt: Date.now() }));
    srv.revokeAll();
    const r5 = await client.sendJsonRpc({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
    expect(openedUrls).toHaveLength(3);
    expect((r5[0] as { id?: number })?.id).toBe(5);

    // 6. 服务端偶发瞬态 503 时自动退避重试一次并无缝成功
    srv.injectOne503();
    const r6 = await client.sendJsonRpc({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} });
    expect((r6[0] as { id?: number })?.id).toBe(6);
  });

  it('install-agy-plugin.mjs --mcp-url 自动写入代理配置（默认标准 lazy 避免 eager 过滤），且不破坏其他 MCP 项', () => {
    const dir = makeTempDir('xiansuo-install-');
    const pluginOut = join(dir, 'plugin');
    const mcpCfgPath = join(dir, 'mcp_config.json');
    writeFileSync(mcpCfgPath, JSON.stringify({ mcpServers: { memory: { command: 'node', args: ['mem.js'] } } }));

    const installer = resolve(process.cwd(), 'scripts/install-agy-plugin.mjs');
    const run = spawnSync(
      process.execPath,
      [installer, '--dir', pluginOut, '--mcp-url', 'https://example.test/mcp', '--mcp-config', mcpCfgPath],
      { encoding: 'utf8' },
    );
    expect(run.status).toBe(0);

    const cfg = JSON.parse(readFileSync(mcpCfgPath, 'utf8'));
    expect(cfg.mcpServers.memory).toEqual({ command: 'node', args: ['mem.js'] });
    expect(cfg.mcpServers['xiansuo-ai'].command).toBe('node');
    expect(cfg.mcpServers['xiansuo-ai'].args[0]).toBe(join(pluginOut, 'scripts', 'xiansuo-mcp-proxy.mjs'));
    expect(cfg.mcpServers['xiansuo-ai'].args[1]).toBe('https://example.test/mcp');
    expect(cfg.mcpServers['xiansuo-ai'].tools).toBeUndefined();

    // 验证 saveStoredToken 也能按 URL 规范化去尾斜杠读写
    const storePath = join(dir, 'tokens.json');
    saveStoredToken('https://example.test/mcp/', { accessToken: 'abc' }, storePath);
    expect(getStoredToken('https://example.test/mcp', storePath)?.['accessToken']).toBe('abc');
  });

  it('resolveEnvProxyUrl 与 proxyAwareFetch 自动识别 HTTPS_PROXY/HTTP_PROXY 且跳过回环与 NO_PROXY', async () => {
    expect(resolveEnvProxyUrl('https://work.xiansuoai.com/mcp', { HTTPS_PROXY: 'http://127.0.0.1:7890' })).toBe(
      'http://127.0.0.1:7890',
    );
    expect(resolveEnvProxyUrl('http://127.0.0.1:3300/mcp', { HTTP_PROXY: 'http://127.0.0.1:7890' })).toBe('');
    expect(
      resolveEnvProxyUrl('https://work.xiansuoai.com/mcp', {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,*.xiansuoai.com',
      }),
    ).toBe('');

    const seen: string[] = [];
    const mockProxy = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proxied: true }));
    });
    await new Promise<void>((r) => mockProxy.listen(0, '127.0.0.1', r));
    servers.push(mockProxy);
    const addr = mockProxy.address();
    if (!addr || typeof addr === 'string') throw new Error('bad proxy addr');

    const prevHttp = process.env['HTTP_PROXY'];
    const prevNo = process.env['NO_PROXY'];
    const prevFlag = process.env['NODE_USE_ENV_PROXY'];
    process.env['HTTP_PROXY'] = `http://127.0.0.1:${addr.port}`;
    process.env['NO_PROXY'] = 'localhost,127.0.0.1';
    delete process.env['NODE_USE_ENV_PROXY'];
    try {
      const res = await proxyAwareFetch('http://work.example.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ping: 1 }),
      });
      expect(res.ok).toBe(true);
      expect(await res.json()).toEqual({ proxied: true });
      expect(seen).toEqual(['POST http://work.example.test/mcp']);
    } finally {
      if (prevHttp === undefined) delete process.env['HTTP_PROXY'];
      else process.env['HTTP_PROXY'] = prevHttp;
      if (prevNo === undefined) delete process.env['NO_PROXY'];
      else process.env['NO_PROXY'] = prevNo;
      if (prevFlag === undefined) delete process.env['NODE_USE_ENV_PROXY'];
      else process.env['NODE_USE_ENV_PROXY'] = prevFlag;
    }
  });

  it('未授权且未点同意时跨进程冷却生效：重启与并发重试绝不重复注册客户端或二次弹浏览器，--login force 可显式重开', async () => {
    const srv = await startMockOAuthMcpServer();
    const dir = makeTempDir('xiansuo-oauth-cooldown-');
    const storePath = join(dir, 'mcp-oauth-tokens.json');
    const loginStatePath = join(dir, 'mcp-oauth-login-state.json');
    let openCount = 0;

    // 1. 首次未授权但用户暂未点同意 -> 超时退出，仅注册 1 次客户端、弹 1 次浏览器
    const c1 = new McpOAuthProxyClient(srv.mcpUrl, {
      storePath,
      loginStatePath,
      timeoutMs: 120,
      browserCooldownMs: 60_000,
      openBrowser: async () => {
        openCount += 1;
      },
      logErr: () => {},
    });
    await expect(
      c1.sendJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    ).rejects.toThrow(/超时/);
    expect(openCount).toBe(1);
    expect(srv.getStats().registerCount).toBe(1);
    expect(getLoginPromptState(srv.mcpUrl, loginStatePath)?.['lastOpenedAt']).toBeTruthy();

    // 2. 模拟宿主反复重启新代理进程 -> 冷却期内直接快速失败，绝不再调 /oauth/register 也不再弹浏览器
    const c2 = new McpOAuthProxyClient(srv.mcpUrl, {
      storePath,
      loginStatePath,
      timeoutMs: 5_000,
      browserCooldownMs: 60_000,
      openBrowser: async () => {
        openCount += 1;
      },
      logErr: () => {},
    });
    await expect(
      c2.sendJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ).rejects.toThrow(/不再重复弹窗/);
    expect(openCount).toBe(1);
    expect(srv.getStats().registerCount).toBe(1);

    // 3. 显式 --login (forceLogin: true) 绕过冷却并成功完成后，冷却状态自动清零
    const c3 = new McpOAuthProxyClient(srv.mcpUrl, {
      storePath,
      loginStatePath,
      timeoutMs: 5_000,
      browserCooldownMs: 60_000,
      openBrowser: async (authUrl: string) => {
        openCount += 1;
        const r1 = await fetch(authUrl, { redirect: 'manual' });
        const r2 = await fetch(r1.headers.get('location')!);
        expect(r2.status).toBe(200);
      },
      logErr: () => {},
    });
    const okRes = await c3.sendJsonRpc(
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { forceLogin: true },
    );
    expect((okRes[0] as { id?: number })?.id).toBe(3);
    expect(openCount).toBe(2);
    expect(getLoginPromptState(srv.mcpUrl, loginStatePath)).toBeNull();
  });

  it('并发等待对端登录超时后绝不链式接管补弹第二个浏览器窗口', async () => {
    const srv = await startMockOAuthMcpServer();
    const dir = makeTempDir('xiansuo-oauth-peer-');
    const storePath = join(dir, 'mcp-oauth-tokens.json');
    const lockPath = join(dir, 'mcp-oauth-login.lock');
    const loginStatePath = join(dir, 'mcp-oauth-login-state.json');
    let openCount = 0;

    const p1 = runInteractiveOAuthLogin(srv.mcpUrl, {
      storePath,
      lockPath,
      loginStatePath,
      timeoutMs: 250,
      browserCooldownMs: 60_000,
      openBrowser: async () => {
        openCount += 1;
      },
      logErr: () => {},
    });
    // 稍微错开 40ms 模拟第二个并发代理撞上已占用的登录锁
    await new Promise((r) => setTimeout(r, 40));
    const p2 = runInteractiveOAuthLogin(srv.mcpUrl, {
      storePath,
      lockPath,
      loginStatePath,
      timeoutMs: 1_500,
      browserCooldownMs: 60_000,
      openBrowser: async () => {
        openCount += 1;
      },
      logErr: () => {},
    });

    const settled = await Promise.allSettled([p1, p2]);
    expect(settled[0].status).toBe('rejected');
    expect(settled[1].status).toBe('rejected');
    expect(openCount).toBe(1);
    expect(srv.getStats().registerCount).toBe(1);
  });

  it('XIANSUO_NO_AUTO_BROWSER=1 静默模式下 401 绝不注册客户端也不弹浏览器', async () => {
    const srv = await startMockOAuthMcpServer();
    const dir = makeTempDir('xiansuo-oauth-silent-');
    const storePath = join(dir, 'mcp-oauth-tokens.json');
    let openCount = 0;

    const client = new McpOAuthProxyClient(srv.mcpUrl, {
      storePath,
      env: { XIANSUO_NO_AUTO_BROWSER: '1' },
      openBrowser: async () => {
        openCount += 1;
      },
      logErr: () => {},
    });
    await expect(
      client.sendJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    ).rejects.toThrow(/静默模式/);
    expect(openCount).toBe(0);
    expect(srv.getStats().registerCount).toBe(0);
  });

  it('刷新令牌遇到瞬态 503 不清本地有效凭证且不弹浏览器，双客户端并发轮换只刷一次不互相销毁', async () => {
    const srv = await startMockOAuthMcpServer();
    const dir = makeTempDir('xiansuo-oauth-refresh-');
    const storePath = join(dir, 'mcp-oauth-tokens.json');
    let openCount = 0;

    const initClient = new McpOAuthProxyClient(srv.mcpUrl, {
      storePath,
      timeoutMs: 5_000,
      openBrowser: async (authUrl: string) => {
        openCount += 1;
        const r1 = await fetch(authUrl, { redirect: 'manual' });
        await fetch(r1.headers.get('location')!);
      },
      logErr: () => {},
    });
    await initClient.sendJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(openCount).toBe(1);

    // 1. 瞬态 503 刷新失败：保留本地 refreshToken，绝不弹浏览器
    const before503 = getStoredToken(srv.mcpUrl, storePath)!;
    saveStoredToken(srv.mcpUrl, { ...before503, expiresAt: Date.now() - 5_000 }, storePath);
    srv.injectOneRefresh503();
    await expect(
      initClient.sendJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ).rejects.toThrow(/暂时失败/);
    expect(openCount).toBe(1);
    expect(getStoredToken(srv.mcpUrl, storePath)?.['refreshToken']).toBe(before503['refreshToken']);

    // 2. 两个独立代理实例同时拿同一个过期令牌并发续期 -> 跨进程锁串联 + 重读磁盘，单次轮换双双成功、零弹窗
    const peerA = new McpOAuthProxyClient(srv.mcpUrl, {
      storePath,
      openBrowser: async () => {
        openCount += 1;
      },
      logErr: () => {},
    });
    const peerB = new McpOAuthProxyClient(srv.mcpUrl, {
      storePath,
      openBrowser: async () => {
        openCount += 1;
      },
      logErr: () => {},
    });
    const beforeCount = srv.getStats().refreshCallCount;
    const [resA, resB] = await Promise.all([
      peerA.sendJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      peerB.sendJsonRpc({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
    ]);
    expect((resA[0] as { id?: number })?.id).toBe(3);
    expect((resB[0] as { id?: number })?.id).toBe(4);
    expect(openCount).toBe(1);
    expect(srv.getStats().refreshCallCount - beforeCount).toBe(1);
    expect(getStoredToken(srv.mcpUrl, storePath)?.['refreshToken']).toBeTruthy();
  });

  it('probeAgyModels 注入 XIANSUO_NO_AUTO_BROWSER=1 且对失败与成功均做冷却缓存，杜绝 15s 反复重拉 MCP 代理', async () => {
    resetAgyModelsProbeCache();
    let calls = 0;
    let lastExtraEnv: Record<string, string> | undefined;
    let lastTimeout = 0;
    let shouldFail = true;

    const stubRunner = async (spec: { extraEnv?: Record<string, string>; timeoutMs?: number }) => {
      calls += 1;
      lastExtraEnv = spec.extraEnv;
      lastTimeout = spec.timeoutMs ?? 0;
      if (shouldFail) return { code: 1, stdout: '', stderr: 'timeout' };
      return {
        code: 0,
        stdout: 'Fetching...\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n',
        stderr: '',
      };
    };

    const optsBase = {
      resolveExecutableImpl: async () => '/usr/local/bin/agy',
      runSubprocessImpl: stubRunner,
      failureCooldownMs: 60_000,
      successCacheMs: 30 * 60_000,
    };

    // 1. 首次失败：记录失败冷却并注入静默环境变量
    expect(await probeAgyModels({ ...optsBase, now: 1_000 })).toEqual([]);
    expect(calls).toBe(1);
    expect(lastExtraEnv?.['XIANSUO_NO_AUTO_BROWSER']).toBe('1');
    expect(lastTimeout).toBeGreaterThanOrEqual(20_000);

    // 2. 15 秒后再次心跳探测：命中失败冷却，绝不再起子进程
    expect(await probeAgyModels({ ...optsBase, now: 16_000 })).toEqual([]);
    expect(calls).toBe(1);

    // 3. 冷却过后成功探测：过滤 hydrogen 并缓存 30 分钟
    shouldFail = false;
    const models = await probeAgyModels({ ...optsBase, now: 70_000 });
    expect(models.map((m: { id: string }) => m.id)).toEqual(['gemini-4-neon-xhigh']);
    expect(calls).toBe(2);

    // 4. 5 分钟内再探测：直接命中缓存
    const cached = await probeAgyModels({ ...optsBase, now: 370_000 });
    expect(cached).toEqual(models);
    expect(calls).toBe(2);
    resetAgyModelsProbeCache();
  });
});
