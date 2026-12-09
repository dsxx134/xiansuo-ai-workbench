// 零依赖跨平台 MCP OAuth 2.1 + PKCE 自动跳转登录代理库（macOS / Windows / Linux）。
// 遇到 401 未授权时自动：发现 OAuth 元数据 -> 动态注册客户端 -> 起本机回环回调端口 -> 自动打开浏览器授权页 ->
// 接收回调换取 access_token / refresh_token 并以 0600 落盘持久化（后续重启自动静默刷新，无需手动找配置页或复制授权码）。
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function normalizeServerUrl(rawUrl) {
  const u = new URL(String(rawUrl).trim());
  u.hash = '';
  const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
  u.pathname = cleanPath;
  return u.toString().replace(/\/$/, '');
}

export function defaultDataDir() {
  return (
    process.env['XIANSHUO_DATA_DIR']?.trim()
    || join(process.env['XDG_CONFIG_HOME']?.trim() || join(homedir(), '.config'), 'xiansuo-workbench')
  );
}

export function defaultTokenStorePath(dataDir = defaultDataDir()) {
  return join(dataDir, 'mcp-oauth-tokens.json');
}

export function defaultLoginLockPath(dataDir = defaultDataDir()) {
  return join(dataDir, 'mcp-oauth-login.lock');
}

export function readTokenStore(storePath = defaultTokenStorePath()) {
  try {
    if (!existsSync(storePath)) return {};
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeTokenStore(store, storePath = defaultTokenStorePath()) {
  mkdirSync(dirname(storePath), { recursive: true });
  const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Windows 忽略 POSIX chmod
  }
  renameSync(tmp, storePath);
}

export function getStoredToken(serverUrl, storePath = defaultTokenStorePath()) {
  const key = normalizeServerUrl(serverUrl);
  const store = readTokenStore(storePath);
  const entry = store[key];
  return entry && typeof entry === 'object' ? entry : null;
}

export function saveStoredToken(serverUrl, entry, storePath = defaultTokenStorePath()) {
  const key = normalizeServerUrl(serverUrl);
  const store = readTokenStore(storePath);
  store[key] = { ...entry, updatedAt: new Date().toISOString() };
  writeTokenStore(store, storePath);
}

export function clearStoredToken(serverUrl, storePath = defaultTokenStorePath()) {
  const key = normalizeServerUrl(serverUrl);
  const store = readTokenStore(storePath);
  if (key in store) {
    delete store[key];
    writeTokenStore(store, storePath);
  }
}

export function parseResourceMetadataUrl(wwwAuthenticate) {
  const raw = String(wwwAuthenticate ?? '');
  const m = /resource_metadata="([^"]+)"/i.exec(raw);
  return m?.[1]?.trim() || '';
}

export async function discoverOAuthMetadata(mcpUrl, wwwAuthenticate = '', fetchImpl = fetch) {
  const normalized = normalizeServerUrl(mcpUrl);
  const origin = new URL(normalized).origin;
  const prmUrl = parseResourceMetadataUrl(wwwAuthenticate) || `${origin}/.well-known/oauth-protected-resource`;

  let resource = normalized;
  let authServerOrigin = origin;

  try {
    const prmRes = await fetchImpl(prmUrl, { headers: { Accept: 'application/json' } });
    if (prmRes.ok) {
      const prm = await prmRes.json();
      if (typeof prm?.resource === 'string' && prm.resource.trim()) {
        resource = normalizeServerUrl(prm.resource);
      }
      if (Array.isArray(prm?.authorization_servers) && typeof prm.authorization_servers[0] === 'string') {
        authServerOrigin = prm.authorization_servers[0].replace(/\/+$/, '');
      }
    }
  } catch {
    // 回退到同源 discovery
  }

  const candidates = [
    `${authServerOrigin}/.well-known/oauth-authorization-server`,
    `${authServerOrigin}/.well-known/openid-configuration`,
  ];
  let asMeta = null;
  for (const url of candidates) {
    try {
      const r = await fetchImpl(url, { headers: { Accept: 'application/json' } });
      if (r.ok) {
        asMeta = await r.json();
        break;
      }
    } catch {
      // 尝试下一个候选地址
    }
  }
  if (!asMeta?.authorization_endpoint || !asMeta?.token_endpoint) {
    throw new Error(`无法从 ${authServerOrigin} 发现 OAuth 授权配置`);
  }
  return {
    resource,
    authorizationEndpoint: String(asMeta.authorization_endpoint),
    tokenEndpoint: String(asMeta.token_endpoint),
    registrationEndpoint: asMeta.registration_endpoint ? String(asMeta.registration_endpoint) : '',
  };
}

export function generatePkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function openBrowserUrl(url, platform = process.platform) {
  let cmd = 'xdg-open';
  let args = [url];
  if (platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (platform === 'win32') {
    cmd = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', url];
  }
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    // 浏览器打开失败时由 stderr 打印的 URL 兜底
  });
  child.unref();
}

export function parseSseEvents(rawText) {
  const messages = [];
  const blocks = String(rawText ?? '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    messages.push(JSON.parse(joined));
  }
  return messages;
}

export async function parseMcpHttpResponse(res) {
  if (res.status === 202 || res.status === 204) return [];
  const contentType = String(res.headers.get('content-type') ?? '').toLowerCase();
  const body = await res.text();
  if (!body.trim()) return [];
  if (contentType.includes('text/event-stream')) {
    return parseSseEvents(body);
  }
  const parsed = JSON.parse(body);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export async function refreshAccessToken(serverUrl, entry, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const storePath = opts.storePath ?? defaultTokenStorePath();
  if (!entry?.refreshToken || !entry?.tokenEndpoint) return null;

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: entry.refreshToken,
    ...(entry.clientId ? { client_id: entry.clientId } : {}),
    ...(entry.resource ? { resource: entry.resource } : {}),
  });
  const res = await fetchImpl(entry.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok) return null;
  const data = await res.json();
  if (!data?.access_token) return null;

  const expiresIn = Number(data.expires_in ?? 3600);
  const next = {
    ...entry,
    accessToken: String(data.access_token),
    refreshToken: data.refresh_token ? String(data.refresh_token) : entry.refreshToken,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
  };
  saveStoredToken(serverUrl, next, storePath);
  return next;
}

function htmlPage(title, body, ok) {
  const color = ok ? '#0f766e' : '#b91c1c';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}
.card{max-width:420px;padding:28px 32px;border-radius:16px;background:#fff;box-shadow:0 8px 30px rgba(15,23,42,.08);text-align:center}
h1{font-size:20px;margin:0 0 10px;color:${color}}p{font-size:14px;color:#475569;line-height:1.6;margin:0}</style></head>
<body><div class="card"><h1>${title}</h1><p>${body}</p></div></body></html>`;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function isLockOwnerDead(lockPath) {
  try {
    const info = JSON.parse(readFileSync(lockPath, 'utf8'));
    const pid = Number(info?.pid);
    return Number.isInteger(pid) && pid > 0 && !isPidAlive(pid);
  } catch {
    return false;
  }
}

function tryAcquireLock(lockPath, staleMs) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      closeSync(fd);
      return true;
    } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs || isLockOwnerDead(lockPath)) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseLock(lockPath) {
  try {
    unlinkSync(lockPath);
  } catch {
    // 忽略已清理锁文件
  }
}

async function waitForPeerLogin(serverUrl, storePath, lockPath, prevUpdatedAt, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entry = getStoredToken(serverUrl, storePath);
    if (entry?.accessToken && entry.updatedAt !== prevUpdatedAt && (!entry.expiresAt || entry.expiresAt > Date.now())) {
      return entry;
    }
    if (!existsSync(lockPath) || isLockOwnerDead(lockPath)) return null;
    await new Promise((r) => setTimeout(r, 350));
  }
  return null;
}

export async function runInteractiveOAuthLogin(serverUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const openBrowser = opts.openBrowser ?? openBrowserUrl;
  const storePath = opts.storePath ?? defaultTokenStorePath();
  const lockPath = opts.lockPath ?? defaultLoginLockPath(dirname(storePath));
  const timeoutMs = opts.timeoutMs ?? 240_000;
  const logErr = opts.logErr ?? ((msg) => process.stderr.write(`${msg}\n`));
  const clientName = opts.clientName ?? 'Antigravity (线索 AI 工作台)';
  const wwwAuthenticate = opts.wwwAuthenticate ?? '';

  const prev = getStoredToken(serverUrl, storePath);
  const acquired = tryAcquireLock(lockPath, Math.max(timeoutMs, 120_000));
  if (!acquired) {
    const peerToken = await waitForPeerLogin(serverUrl, storePath, lockPath, prev?.updatedAt ?? '', timeoutMs);
    if (peerToken) return peerToken;
    // 对端失败或超时后尝试自己接管
    if (!tryAcquireLock(lockPath, 1_000)) {
      throw new Error('已有另一个登录流程正在进行，请在浏览器完成授权后重试');
    }
  }

  let callbackServer = null;
  try {
    const meta = await discoverOAuthMetadata(serverUrl, wwwAuthenticate, fetchImpl);
    if (!meta.registrationEndpoint) {
      throw new Error('服务端未开放 OAuth 动态客户端注册 (registration_endpoint)');
    }

    const { verifier, challenge } = generatePkcePair();
    const state = randomBytes(24).toString('base64url');

    let resolveCode;
    let rejectCode;
    const codePromise = new Promise((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });

    callbackServer = createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }
        const err = reqUrl.searchParams.get('error');
        const errDesc = reqUrl.searchParams.get('error_description');
        const retState = reqUrl.searchParams.get('state');
        const code = reqUrl.searchParams.get('code');

        if (err) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(htmlPage('未完成授权', `授权已取消或失败（${errDesc || err}），可以关闭此页面。`, false));
          rejectCode(new Error(`OAuth 授权被拒绝：${errDesc || err}`));
          return;
        }
        if (!code || retState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(htmlPage('校验未通过', '回调参数校验失败，请回到 Antigravity 重试。', false));
          rejectCode(new Error('OAuth 回调 state 或 code 校验失败'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(htmlPage('✅ 已完成线索 AI 工作台授权', '凭证已安全保存到本机，请直接切回 Antigravity，现在可以关闭此标签页。', true));
        resolveCode(code);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal error');
        rejectCode(e);
      }
    });

    await new Promise((res, rej) => {
      callbackServer.once('error', rej);
      callbackServer.listen(0, '127.0.0.1', res);
    });
    const addr = callbackServer.address();
    if (!addr || typeof addr === 'string') throw new Error('无法监听本机回环回调端口');
    const redirectUri = `http://127.0.0.1:${addr.port}/callback`;

    const regRes = await fetchImpl(meta.registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    if (!regRes.ok) {
      throw new Error(`OAuth 客户端注册失败 (HTTP ${regRes.status})`);
    }
    const regData = await regRes.json();
    const clientId = String(regData?.client_id ?? '').trim();
    if (!clientId) throw new Error('OAuth 客户端注册未返回 client_id');

    const authUrl = new URL(meta.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('resource', meta.resource);

    const authUrlStr = authUrl.toString();
    logErr(`[xiansuo-mcp] 未授权，已自动打开浏览器登录授权：${authUrlStr}`);
    await openBrowser(authUrlStr);

    const timer = setTimeout(() => {
      rejectCode(new Error(`等待浏览器 OAuth 授权超时（${Math.round(timeoutMs / 1000)}s），请重试连接`));
    }, timeoutMs);

    let code;
    try {
      code = await codePromise;
    } finally {
      clearTimeout(timer);
    }

    const tokenForm = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: meta.resource,
    });
    const tokenRes = await fetchImpl(meta.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: tokenForm.toString(),
    });
    if (!tokenRes.ok) {
      const errBody = await tokenRes.text().catch(() => '');
      throw new Error(`换取 OAuth Token 失败 (HTTP ${tokenRes.status}): ${errBody.slice(0, 200)}`);
    }
    const tokenData = await tokenRes.json();
    if (!tokenData?.access_token) throw new Error('OAuth 令牌接口未返回 access_token');

    const expiresIn = Number(tokenData.expires_in ?? 3600);
    const saved = {
      clientId,
      accessToken: String(tokenData.access_token),
      refreshToken: tokenData.refresh_token ? String(tokenData.refresh_token) : '',
      expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
      resource: meta.resource,
      authorizationEndpoint: meta.authorizationEndpoint,
      tokenEndpoint: meta.tokenEndpoint,
      registrationEndpoint: meta.registrationEndpoint,
    };
    saveStoredToken(serverUrl, saved, storePath);
    logErr('[xiansuo-mcp] OAuth 授权完成，凭证已安全持久化，后续重启将自动无感续期。');
    return saved;
  } finally {
    if (callbackServer) {
      await new Promise((r) => callbackServer.close(() => r()));
    }
    releaseLock(lockPath);
  }
}

export class McpOAuthProxyClient {
  constructor(serverUrl, opts = {}) {
    this.serverUrl = normalizeServerUrl(serverUrl);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.openBrowser = opts.openBrowser ?? openBrowserUrl;
    this.storePath = opts.storePath ?? defaultTokenStorePath();
    this.lockPath = opts.lockPath ?? defaultLoginLockPath(dirname(this.storePath));
    this.timeoutMs = opts.timeoutMs ?? 240_000;
    this.logErr = opts.logErr ?? ((msg) => process.stderr.write(`${msg}\n`));
    this.clientName = opts.clientName ?? 'Antigravity (线索 AI 工作台)';
    this.sessionId = '';
    this.protocolVersion = '';
    this.pendingLogin = null;
  }

  async ensureFreshTokenIfStored() {
    const entry = getStoredToken(this.serverUrl, this.storePath);
    if (!entry?.accessToken) return null;
    if (!entry.expiresAt || entry.expiresAt > Date.now()) return entry;
    const refreshed = await refreshAccessToken(this.serverUrl, entry, {
      fetchImpl: this.fetchImpl,
      storePath: this.storePath,
    });
    if (refreshed) return refreshed;
    clearStoredToken(this.serverUrl, this.storePath);
    return null;
  }

  async ensureAuthenticated(wwwAuthenticate = '') {
    if (!this.pendingLogin) {
      this.pendingLogin = runInteractiveOAuthLogin(this.serverUrl, {
        fetchImpl: this.fetchImpl,
        openBrowser: this.openBrowser,
        storePath: this.storePath,
        lockPath: this.lockPath,
        timeoutMs: this.timeoutMs,
        logErr: this.logErr,
        clientName: this.clientName,
        wwwAuthenticate,
      }).finally(() => {
        this.pendingLogin = null;
      });
    }
    return this.pendingLogin;
  }

  async postOnce(msg, token) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;

    let res;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      res = await this.fetchImpl(this.serverUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(msg),
      });
      if (attempt === 0 && (res.status === 502 || res.status === 503 || res.status === 504)) {
        await res.text().catch(() => '');
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      break;
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    return res;
  }

  async sendJsonRpc(msg) {
    if (!msg || typeof msg !== 'object') return [];
    if (msg.method === 'ping' && msg.id !== undefined) {
      return [{ jsonrpc: '2.0', id: msg.id, result: {} }];
    }
    if (msg.method === 'initialize' && typeof msg.params?.protocolVersion === 'string') {
      this.protocolVersion = msg.params.protocolVersion;
    }

    let entry = await this.ensureFreshTokenIfStored();
    let res = await this.postOnce(msg, entry?.accessToken ?? '');

    if (res.status === 401) {
      const wwwAuth = res.headers.get('www-authenticate') ?? '';
      // 先尝试用已有 refresh_token 静默续期
      const latest = getStoredToken(this.serverUrl, this.storePath);
      if (latest?.refreshToken) {
        const refreshed = await refreshAccessToken(this.serverUrl, latest, {
          fetchImpl: this.fetchImpl,
          storePath: this.storePath,
        });
        if (refreshed?.accessToken) {
          entry = refreshed;
          res = await this.postOnce(msg, entry.accessToken);
        } else {
          clearStoredToken(this.serverUrl, this.storePath);
        }
      }

      // 仍未授权：自动打开浏览器走 OAuth 登录，完成后无缝重试当前请求
      if (res.status === 401) {
        entry = await this.ensureAuthenticated(wwwAuth);
        res = await this.postOnce(msg, entry.accessToken);
      }
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`MCP 服务端返回 HTTP ${res.status}: ${errText.slice(0, 240)}`);
    }
    return parseMcpHttpResponse(res);
  }
}
