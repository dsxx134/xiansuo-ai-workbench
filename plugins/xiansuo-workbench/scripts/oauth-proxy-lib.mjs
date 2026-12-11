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
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function matchesNoProxy(hostname, noProxyRaw) {
  if (!noProxyRaw) return false;
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  for (const part of String(noProxyRaw).split(',')) {
    const rule = part.trim().toLowerCase().replace(/:\d+$/, '');
    if (!rule) continue;
    if (rule === '*') return true;
    const clean = rule.startsWith('*.') ? rule.slice(1) : rule;
    if (clean.startsWith('.')) {
      if (host.endsWith(clean) || host === clean.slice(1)) return true;
    } else if (host === clean || host.endsWith(`.${clean}`)) {
      return true;
    }
  }
  return false;
}

export function resolveEnvProxyUrl(targetUrl, env = process.env) {
  const u = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  if (isLoopbackHost(u.hostname)) return '';
  if (matchesNoProxy(u.hostname, env['NO_PROXY'] || env['no_proxy'] || '')) return '';
  const raw =
    u.protocol === 'https:'
      ? env['HTTPS_PROXY'] || env['https_proxy'] || env['HTTP_PROXY'] || env['http_proxy'] || ''
      : env['HTTP_PROXY'] || env['http_proxy'] || '';
  const trimmed = String(raw).trim();
  if (!/^https?:\/\//i.test(trimmed)) return '';
  return trimmed;
}

function normalizeHeadersObject(headersInit) {
  const out = {};
  if (!headersInit) return out;
  const h = new Headers(headersInit);
  for (const [k, v] of h.entries()) out[k] = v;
  return out;
}

function buildWebResponse(res, chunks) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, String(v));
    }
  }
  const status = res.statusCode ?? 500;
  const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
  return new Response(body, { status, statusText: res.statusMessage || '', headers });
}

export async function proxyAwareFetch(input, init = {}) {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const proxyRaw = resolveEnvProxyUrl(urlStr);
  if (!proxyRaw || process.env['NODE_USE_ENV_PROXY'] === '1') {
    return fetch(input, init);
  }

  const target = new URL(urlStr);
  const proxy = new URL(proxyRaw);
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
  const method = String(init.method || 'GET').toUpperCase();
  const headers = normalizeHeadersObject(init.headers);
  const bodyBuf =
    init.body == null
      ? null
      : Buffer.isBuffer(init.body)
        ? init.body
        : typeof init.body === 'string'
          ? Buffer.from(init.body, 'utf8')
          : Buffer.from(String(init.body), 'utf8');
  if (bodyBuf && !headers['content-length']) {
    headers['content-length'] = String(bodyBuf.byteLength);
  }
  const proxyAuth =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : '';

  if (target.protocol === 'http:') {
    if (proxyAuth) headers['proxy-authorization'] = proxyAuth;
    headers['host'] = target.host;
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: proxy.hostname, port: proxyPort, method, path: target.toString(), headers },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => resolve(buildWebResponse(res, chunks)));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  const targetPort = Number(target.port) || 443;
  const connectPath = `${target.hostname}:${targetPort}`;
  const connectHeaders = { Host: connectPath };
  if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;

  return new Promise((resolve, reject) => {
    const tunnelReq = httpRequest({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: connectPath,
      headers: connectHeaders,
    });
    tunnelReq.on('error', reject);
    tunnelReq.on('connect', (tunnelRes, socket) => {
      if (tunnelRes.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`HTTP 代理 CONNECT 失败 (HTTP ${tunnelRes.statusCode})`));
        return;
      }
      const tlsSocket = tlsConnect({ socket, servername: target.hostname });
      tlsSocket.on('error', reject);
      const req = httpsRequest(
        {
          host: target.hostname,
          port: targetPort,
          method,
          path: `${target.pathname}${target.search}`,
          headers: { ...headers, host: target.host },
          createConnection: () => tlsSocket,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => resolve(buildWebResponse(res, chunks)));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
    tunnelReq.end();
  });
}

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

export const DEFAULT_BROWSER_COOLDOWN_MS = 10 * 60_000;

export function defaultLoginLockPath(dataDir = defaultDataDir()) {
  return join(dataDir, 'mcp-oauth-login.lock');
}

export function defaultLoginStatePath(dataDir = defaultDataDir()) {
  return join(dataDir, 'mcp-oauth-login-state.json');
}

export function defaultRefreshLockPath(dataDir = defaultDataDir()) {
  return join(dataDir, 'mcp-oauth-refresh.lock');
}

export function isAutoBrowserDisabled(env = process.env) {
  const raw = String(env?.['XIANSUO_NO_AUTO_BROWSER'] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function readLoginPromptStore(statePath = defaultLoginStatePath()) {
  try {
    if (!existsSync(statePath)) return {};
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeLoginPromptStore(store, statePath = defaultLoginStatePath()) {
  writeTokenStore(store, statePath);
}

export function getLoginPromptState(serverUrl, statePath = defaultLoginStatePath()) {
  const key = normalizeServerUrl(serverUrl);
  const store = readLoginPromptStore(statePath);
  const entry = store[key];
  return entry && typeof entry === 'object' ? entry : null;
}

export function recordLoginPromptOpened(serverUrl, info = {}, statePath = defaultLoginStatePath()) {
  const key = normalizeServerUrl(serverUrl);
  const store = readLoginPromptStore(statePath);
  store[key] = {
    lastOpenedAt: Date.now(),
    pid: process.pid,
    ...info,
  };
  writeLoginPromptStore(store, statePath);
}

export function clearLoginPromptState(serverUrl, statePath = defaultLoginStatePath()) {
  const key = normalizeServerUrl(serverUrl);
  const store = readLoginPromptStore(statePath);
  if (key in store) {
    delete store[key];
    writeLoginPromptStore(store, statePath);
  }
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
  if (entry?.accessToken) {
    try {
      clearLoginPromptState(serverUrl, defaultLoginStatePath(dirname(storePath)));
    } catch {
      // 忽略清理冷却状态异常
    }
  }
}

export function clearStoredToken(serverUrl, storePath = defaultTokenStorePath()) {
  const key = normalizeServerUrl(serverUrl);
  const store = readTokenStore(storePath);
  if (key in store) {
    delete store[key];
    writeTokenStore(store, storePath);
  }
}

function clearStoredTokenIfUnchanged(serverUrl, expectedRefreshToken, storePath = defaultTokenStorePath()) {
  const current = getStoredToken(serverUrl, storePath);
  if (!current) return;
  if (expectedRefreshToken && current.refreshToken && current.refreshToken !== expectedRefreshToken) {
    return;
  }
  clearStoredToken(serverUrl, storePath);
}

export function parseResourceMetadataUrl(wwwAuthenticate) {
  const raw = String(wwwAuthenticate ?? '');
  const m = /resource_metadata="([^"]+)"/i.exec(raw);
  return m?.[1]?.trim() || '';
}

export async function discoverOAuthMetadata(mcpUrl, wwwAuthenticate = '', fetchImpl = proxyAwareFetch) {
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

async function acquireRefreshLock(refreshLockPath, maxWaitMs = 5_000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (tryAcquireLock(refreshLockPath, 15_000)) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

export async function refreshAccessTokenWithStatus(serverUrl, entry, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? proxyAwareFetch;
  const storePath = opts.storePath ?? defaultTokenStorePath();
  const refreshLockPath = opts.refreshLockPath ?? defaultRefreshLockPath(dirname(storePath));
  if (!entry?.refreshToken || !entry?.tokenEndpoint) {
    return { status: 'revoked', statusCode: 0 };
  }

  const locked = await acquireRefreshLock(refreshLockPath, opts.refreshLockWaitMs ?? 5_000);
  try {
    // 拿到跨进程刷新锁后先重读磁盘：若同机其他进程已成功轮换出新票，直接复用，避免把新 refresh_token 刷废
    const currentOnDisk = getStoredToken(serverUrl, storePath);
    if (
      currentOnDisk?.accessToken &&
      (currentOnDisk.accessToken !== entry.accessToken || currentOnDisk.refreshToken !== entry.refreshToken) &&
      (!currentOnDisk.expiresAt || currentOnDisk.expiresAt > Date.now())
    ) {
      return { status: 'ok', entry: currentOnDisk };
    }

    const activeEntry = currentOnDisk?.refreshToken ? currentOnDisk : entry;
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: activeEntry.refreshToken,
      ...(activeEntry.clientId ? { client_id: activeEntry.clientId } : {}),
      ...(activeEntry.resource ? { resource: activeEntry.resource } : {}),
    });

    let res;
    try {
      res = await fetchImpl(activeEntry.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
      });
    } catch (error) {
      return { status: 'transient', statusCode: 0, error };
    }

    if (!res.ok) {
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        // 再次核对磁盘：若未能及时抢到刷新锁且对端刚刚完成了轮换，直接复用对端新票
        const afterFail = getStoredToken(serverUrl, storePath);
        if (
          afterFail?.accessToken &&
          afterFail.refreshToken !== activeEntry.refreshToken &&
          (!afterFail.expiresAt || afterFail.expiresAt > Date.now())
        ) {
          return { status: 'ok', entry: afterFail };
        }
        return { status: 'revoked', statusCode: res.status };
      }
      // 5xx / 429 / 408 等瞬态错误：绝不清掉本地有效 refresh_token，避免无端触发浏览器弹窗
      return { status: 'transient', statusCode: res.status };
    }

    let data;
    try {
      data = await res.json();
    } catch (error) {
      return { status: 'transient', statusCode: res.status, error };
    }
    if (!data?.access_token) {
      return { status: 'transient', statusCode: res.status };
    }

    const expiresIn = Number(data.expires_in ?? 3600);
    const next = {
      ...activeEntry,
      accessToken: String(data.access_token),
      refreshToken: data.refresh_token ? String(data.refresh_token) : activeEntry.refreshToken,
      expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
    };
    saveStoredToken(serverUrl, next, storePath);
    return { status: 'ok', entry: next };
  } finally {
    if (locked) releaseLock(refreshLockPath);
  }
}

export async function refreshAccessToken(serverUrl, entry, opts = {}) {
  const result = await refreshAccessTokenWithStatus(serverUrl, entry, opts);
  return result.status === 'ok' ? result.entry : null;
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
  const fetchImpl = opts.fetchImpl ?? proxyAwareFetch;
  const openBrowser = opts.openBrowser ?? openBrowserUrl;
  const storePath = opts.storePath ?? defaultTokenStorePath();
  const lockPath = opts.lockPath ?? defaultLoginLockPath(dirname(storePath));
  const loginStatePath = opts.loginStatePath ?? defaultLoginStatePath(dirname(storePath));
  const timeoutMs = opts.timeoutMs ?? 240_000;
  const browserCooldownMs = opts.browserCooldownMs ?? DEFAULT_BROWSER_COOLDOWN_MS;
  const force = Boolean(opts.force);
  const env = opts.env ?? process.env;
  const failedAccessToken = typeof opts.failedAccessToken === 'string' ? opts.failedAccessToken : '';
  const logErr = opts.logErr ?? ((msg) => process.stderr.write(`${msg}\n`));
  const clientName = opts.clientName ?? 'Antigravity (线索 AI 工作台)';
  const wwwAuthenticate = opts.wwwAuthenticate ?? '';

  if (!force && isAutoBrowserDisabled(env)) {
    throw new Error('未授权且当前处于静默模式（XIANSUO_NO_AUTO_BROWSER=1），不自动拉起浏览器');
  }

  const prev = getStoredToken(serverUrl, storePath);
  if (
    !force &&
    prev?.accessToken &&
    prev.accessToken !== failedAccessToken &&
    (!prev.expiresAt || prev.expiresAt > Date.now())
  ) {
    return prev;
  }

  // 跨进程冷却护栏：未授权期间即使被宿主反复杀进程重启，冷却期内绝不再注册客户端、绝不重复弹浏览器抢焦点
  if (!force && browserCooldownMs > 0) {
    const promptState = getLoginPromptState(serverUrl, loginStatePath);
    const lastOpenedAt = Number(promptState?.lastOpenedAt ?? 0);
    if (lastOpenedAt > 0 && Date.now() - lastOpenedAt < browserCooldownMs) {
      if (existsSync(lockPath) && !isLockOwnerDead(lockPath)) {
        const peerToken = await waitForPeerLogin(serverUrl, storePath, lockPath, prev?.updatedAt ?? '', timeoutMs);
        if (peerToken) return peerToken;
      }
      const remainSec = Math.max(1, Math.ceil((browserCooldownMs - (Date.now() - lastOpenedAt)) / 1000));
      throw new Error(
        `已在浏览器打开过授权页，等待完成确认（${remainSec} 秒内不再重复弹窗；如误关页面可运行 --login 手动重新打开）`,
      );
    }
  }

  const acquired = tryAcquireLock(lockPath, Math.max(timeoutMs, 120_000));
  if (!acquired) {
    const peerToken = await waitForPeerLogin(serverUrl, storePath, lockPath, prev?.updatedAt ?? '', timeoutMs);
    if (peerToken) return peerToken;
    // 禁止链式接管补弹浏览器：对端未完成或超时后直接返回提示，避免并发等待者轮番刷屏弹窗
    throw new Error('已有登录流程在浏览器中打开但尚未完成授权，不再重复弹窗；请完成授权后重试，或运行 --login 重新发起');
  }

  let callbackServer = null;
  try {
    // 抢到锁后再做一次双重检查：防止排队期间对端刚完成登录或刚打开过浏览器
    const afterLockToken = getStoredToken(serverUrl, storePath);
    if (
      !force &&
      afterLockToken?.accessToken &&
      afterLockToken.accessToken !== failedAccessToken &&
      (!afterLockToken.expiresAt || afterLockToken.expiresAt > Date.now())
    ) {
      return afterLockToken;
    }
    if (!force && browserCooldownMs > 0) {
      const promptState = getLoginPromptState(serverUrl, loginStatePath);
      const lastOpenedAt = Number(promptState?.lastOpenedAt ?? 0);
      if (lastOpenedAt > 0 && Date.now() - lastOpenedAt < browserCooldownMs) {
        const remainSec = Math.max(1, Math.ceil((browserCooldownMs - (Date.now() - lastOpenedAt)) / 1000));
        throw new Error(
          `已在浏览器打开过授权页，等待完成确认（${remainSec} 秒内不再重复弹窗；如误关页面可运行 --login 手动重新打开）`,
        );
      }
    }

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
    // 拉起浏览器前先落盘冷却时间戳：即便当前进程几秒后被宿主强杀，后续重启也不会再刷屏弹新标签页
    recordLoginPromptOpened(serverUrl, { authUrl: authUrlStr }, loginStatePath);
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
    clearLoginPromptState(serverUrl, loginStatePath);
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
    this.fetchImpl = opts.fetchImpl ?? proxyAwareFetch;
    this.openBrowser = opts.openBrowser ?? openBrowserUrl;
    this.storePath = opts.storePath ?? defaultTokenStorePath();
    this.lockPath = opts.lockPath ?? defaultLoginLockPath(dirname(this.storePath));
    this.loginStatePath = opts.loginStatePath ?? defaultLoginStatePath(dirname(this.storePath));
    this.refreshLockPath = opts.refreshLockPath ?? defaultRefreshLockPath(dirname(this.storePath));
    this.timeoutMs = opts.timeoutMs ?? 240_000;
    this.browserCooldownMs = opts.browserCooldownMs ?? DEFAULT_BROWSER_COOLDOWN_MS;
    this.env = opts.env ?? process.env;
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
    const refreshed = await refreshAccessTokenWithStatus(this.serverUrl, entry, {
      fetchImpl: this.fetchImpl,
      storePath: this.storePath,
      refreshLockPath: this.refreshLockPath,
    });
    if (refreshed.status === 'ok') return refreshed.entry;
    if (refreshed.status === 'transient') {
      throw new Error(
        `刷新 OAuth 凭证暂时失败${refreshed.statusCode ? ` (HTTP ${refreshed.statusCode})` : ''}，已保留本地凭证，请稍后重试`,
      );
    }
    clearStoredTokenIfUnchanged(this.serverUrl, entry.refreshToken, this.storePath);
    return null;
  }

  async ensureAuthenticated(wwwAuthenticate = '', opts = {}) {
    if (!this.pendingLogin) {
      this.pendingLogin = runInteractiveOAuthLogin(this.serverUrl, {
        fetchImpl: this.fetchImpl,
        openBrowser: this.openBrowser,
        storePath: this.storePath,
        lockPath: this.lockPath,
        loginStatePath: this.loginStatePath,
        timeoutMs: this.timeoutMs,
        browserCooldownMs: this.browserCooldownMs,
        force: Boolean(opts.force),
        failedAccessToken: opts.failedAccessToken ?? '',
        env: this.env,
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

  async sendJsonRpc(msg, opts = {}) {
    if (!msg || typeof msg !== 'object') return [];
    if (msg.method === 'ping' && msg.id !== undefined) {
      return [{ jsonrpc: '2.0', id: msg.id, result: {} }];
    }
    if (msg.method === 'initialize' && typeof msg.params?.protocolVersion === 'string') {
      this.protocolVersion = msg.params.protocolVersion;
    }

    let entry = await this.ensureFreshTokenIfStored();
    const firstAccessToken = entry?.accessToken ?? '';
    let res = await this.postOnce(msg, firstAccessToken);

    if (res.status === 401) {
      const wwwAuth = res.headers.get('www-authenticate') ?? '';
      // 先检查同机其他进程是否已经写入更新后的有效凭证
      const latestOnDisk = getStoredToken(this.serverUrl, this.storePath);
      if (
        latestOnDisk?.accessToken &&
        latestOnDisk.accessToken !== firstAccessToken &&
        (!latestOnDisk.expiresAt || latestOnDisk.expiresAt > Date.now())
      ) {
        entry = latestOnDisk;
        res = await this.postOnce(msg, entry.accessToken);
      }

      // 仍为 401：尝试用已有 refresh_token 静默续期（跨进程加锁，瞬态故障不清本地凭证）
      if (res.status === 401) {
        const latest = getStoredToken(this.serverUrl, this.storePath);
        if (latest?.refreshToken) {
          const refreshed = await refreshAccessTokenWithStatus(this.serverUrl, latest, {
            fetchImpl: this.fetchImpl,
            storePath: this.storePath,
            refreshLockPath: this.refreshLockPath,
          });
          if (refreshed.status === 'ok' && refreshed.entry?.accessToken) {
            entry = refreshed.entry;
            res = await this.postOnce(msg, entry.accessToken);
          } else if (refreshed.status === 'transient') {
            throw new Error(
              `刷新 OAuth 凭证暂时失败${refreshed.statusCode ? ` (HTTP ${refreshed.statusCode})` : ''}，已保留本地凭证，请稍后重试`,
            );
          } else {
            clearStoredTokenIfUnchanged(this.serverUrl, latest.refreshToken, this.storePath);
          }
        }
      }

      // 仍未授权：走带冷却护栏的单飞浏览器授权（冷却期内绝不重复弹窗抢焦点）
      if (res.status === 401) {
        entry = await this.ensureAuthenticated(wwwAuth, {
          force: Boolean(opts.forceLogin),
          failedAccessToken: entry?.accessToken ?? firstAccessToken,
        });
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
