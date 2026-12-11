// 线索 AI 工作台 · Bridge Sidecar 面板、临时附件 (0600)、目录检测与本地状态格式化（零第三方依赖）
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_STALE_JOB_ARTIFACT_MS = 24 * 60 * 60 * 1000;
const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i;
const LOOPBACK_ORIGIN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function safeArtifactJobId(jobId) {
  const clean = String(jobId ?? '').trim();
  if (!clean || clean === '.' || clean === '..' || /[\\/\0]/.test(clean) || clean.includes('..')) {
    throw new Error('非法的任务 ID，拒绝读写暂存目录');
  }
  return clean;
}

function isArtifactForJob(fileName, jobId) {
  return (
    fileName === `${jobId}.json` ||
    fileName === `${jobId}-schema.json` ||
    fileName === `${jobId}-target.json` ||
    fileName === `${jobId}-result.json` ||
    fileName.startsWith(`${jobId}-img-`)
  );
}

export async function isDirectory(p) {
  try {
    const st = await stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export async function readJsonSafe(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function inAntigravitySidecar() {
  return Boolean(process.env['ANTIGRAVITY_LS_ADDRESS'] && process.env['ANTIGRAVITY_CSRF_TOKEN']);
}

export async function stageContextImages(context, jobsDir, jobId) {
  const safeId = safeArtifactJobId(jobId);
  const images = Array.isArray(context?.images) ? context.images : [];
  if (!images.length) return [];
  await mkdir(jobsDir, { recursive: true, mode: 0o700 });
  const saved = [];
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(String(img?.dataUrl || ''));
    if (!m) continue;
    const rawExt = m[1].toLowerCase().replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
    const ext = rawExt || 'png';
    const filePath = path.join(jobsDir, `${safeId}-img-${i + 1}.${ext}`);
    await writeFile(filePath, Buffer.from(m[2], 'base64'), { mode: 0o600 }).catch(() => undefined);
    saved.push(`${img.name || `附图${i + 1}`} -> ${filePath}`);
  }
  return saved;
}

export async function writeJobContextFile(jobsDir, jobId, job, context) {
  const safeId = safeArtifactJobId(jobId);
  await mkdir(jobsDir, { recursive: true, mode: 0o700 });
  const taskFile = path.join(jobsDir, `${safeId}.json`);
  await writeFile(taskFile, JSON.stringify({ job, context }, null, 2), { encoding: 'utf8', mode: 0o600 });
  return taskFile;
}

export async function writeSchemaFile(jobsDir, jobId, schema) {
  const safeId = safeArtifactJobId(jobId);
  await mkdir(jobsDir, { recursive: true, mode: 0o700 });
  const schemaFile = path.join(jobsDir, `${safeId}-schema.json`);
  await writeFile(schemaFile, JSON.stringify(schema), { encoding: 'utf8', mode: 0o600 });
  return schemaFile;
}

export async function writeJobTargetFile(jobsDir, jobId, targetMeta) {
  const safeId = safeArtifactJobId(jobId);
  await mkdir(jobsDir, { recursive: true, mode: 0o700 });
  const targetFile = path.join(jobsDir, `${safeId}-target.json`);
  // 仅写入来源工作台 URL 与任务元信息，绝不写入任何 Bearer Token
  const payload = {
    jobId: safeId,
    baseUrl: String(targetMeta?.baseUrl || '').trim().replace(/\/+$/, ''),
    peerLabel: String(targetMeta?.peerLabel || ''),
    kind: String(targetMeta?.kind || ''),
    taskId: String(targetMeta?.taskId || ''),
    stepId: String(targetMeta?.stepId || ''),
    createdAt: new Date().toISOString(),
  };
  await writeFile(targetFile, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  return targetFile;
}

export async function cleanupJobArtifacts(jobsDir, jobId) {
  let safeId;
  try {
    safeId = safeArtifactJobId(jobId);
  } catch {
    return { removed: [] };
  }
  const resolvedDir = path.resolve(jobsDir);
  let entries;
  try {
    entries = await readdir(resolvedDir);
  } catch {
    return { removed: [] };
  }
  const removed = [];
  for (const name of entries) {
    if (!isArtifactForJob(name, safeId)) continue;
    const fullPath = path.join(resolvedDir, name);
    try {
      const st = await lstat(fullPath);
      if (st.isDirectory()) continue;
      await rm(fullPath, { force: true });
      removed.push(name);
    } catch {
      // 忽略并发已被移除的文件
    }
  }
  return { removed };
}

export async function cleanupStaleJobArtifacts(
  jobsDir,
  { jobId, jobIds, maxAgeMs = DEFAULT_STALE_JOB_ARTIFACT_MS, nowMs = Date.now() } = {},
) {
  const resolvedDir = path.resolve(jobsDir);
  let entries;
  try {
    entries = await readdir(resolvedDir);
  } catch {
    return { removed: [] };
  }
  const explicitIds = [];
  if (jobId) {
    try {
      explicitIds.push(safeArtifactJobId(jobId));
    } catch {
      // 忽略非法 jobId
    }
  }
  if (Array.isArray(jobIds)) {
    for (const id of jobIds) {
      try {
        explicitIds.push(safeArtifactJobId(id));
      } catch {
        // 忽略非法 jobId
      }
    }
  }
  const cutoff = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? nowMs - maxAgeMs : Number.NEGATIVE_INFINITY;
  const removed = [];
  for (const name of entries) {
    const fullPath = path.join(resolvedDir, name);
    try {
      const st = await lstat(fullPath);
      if (st.isDirectory()) continue;
      const matchesJob = explicitIds.some((id) => isArtifactForJob(name, id));
      const isStale = st.mtimeMs < cutoff;
      if (!matchesJob && !isStale) continue;
      await rm(fullPath, { force: true });
      removed.push(name);
    } catch {
      // 忽略单文件异常，继续清理其余遗留文件
    }
  }
  return { removed };
}

export async function collectTelemetry(localCfg, defaultCwd) {
  const candidates = [defaultCwd, ...(Array.isArray(localCfg?.dirs) ? localCfg.dirs.map(String) : [])].filter(Boolean);
  const recentDirs = [];
  for (const dir of [...new Set(candidates)]) {
    if (await isDirectory(dir)) recentDirs.push(dir);
    if (recentDirs.length >= 10) break;
  }
  const load = os.loadavg?.()[0] ?? 0;
  const freeMemMb = Math.round(os.freemem() / (1024 * 1024));
  return {
    sidecarMode: inAntigravitySidecar(),
    defaultCwd,
    recentDirs,
    loadAvg: Number(Number.isFinite(load) ? load.toFixed(2) : '0'),
    freeMemMb,
  };
}

export function formatDoctorReport({ hostname, platform, configPath, telemetry, publicAgents }) {
  return JSON.stringify(
    {
      hostname,
      platform,
      configPath,
      ...telemetry,
      agents: publicAgents,
    },
    null,
    2,
  );
}

export function formatDaemonStartupLines({ hostname, platform, initialConns, publicAgents, sidecarMode }) {
  const connText = initialConns.map((c) => `${c.label}:${c.baseUrl}`).join(', ');
  const availableText =
    publicAgents
      .filter((a) => a.available)
      .map((a) => a.id)
      .join(', ') || '无';
  return [
    `[bridge] 已启动${sidecarMode ? '（官方 Sidecar 模式）' : ''}：${hostname} (${platform}) -> ${connText}`,
    `[bridge] 可用适配器：${availableText}`,
  ];
}

export async function readSidecarPreloadJs() {
  const candidates = [
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  for (const p of candidates) {
    try {
      return await readFile(p, 'utf8');
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return '/* sidecar preload unavailable */\n';
}

export async function probeUrlOnline(baseUrl) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/public/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function readLocalPeerConnections({ baseUrl, token, homeDir }) {
  const list = [];
  const seen = new Set();
  const push = (label, rawUrl, rawToken) => {
    const cleanUrl = String(rawUrl || '').trim().replace(/\/+$/, '');
    const cleanToken = String(rawToken || '').trim();
    if (!cleanUrl || !cleanToken) return;
    const sig = `${cleanUrl}\0${cleanToken}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    list.push({ label, sig, baseUrl: cleanUrl, token: cleanToken });
  };

  const cred = await readJsonSafe(path.join(homeDir, 'credentials.json'));
  push('primary', baseUrl || cred.baseUrl, token || cred.token);

  const peersDir = path.join(homeDir, 'peers');
  try {
    const entries = (await readdir(peersDir)).filter((f) => f.endsWith('.json')).sort();
    for (const file of entries) {
      const peerCred = await readJsonSafe(path.join(peersDir, file));
      push(file.replace(/\.json$/, ''), peerCred.baseUrl, peerCred.token);
    }
  } catch {
    // 无 peers 目录时忽略
  }
  return list;
}

export async function resolveWorkbenchTargets({ baseUrl, token, homeDir, loadConnectionsFn }) {
  const conns = loadConnectionsFn
    ? await loadConnectionsFn({ baseUrl, token, homeDir })
    : await readLocalPeerConnections({ baseUrl, token, homeDir });
  const map = new Map();
  for (const c of conns) {
    const u = c.baseUrl.replace(/\/+$/, '');
    const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(u);
    const id = isLocal ? 'local' : 'cloud';
    if (!map.has(id)) {
      map.set(id, { id, label: isLocal ? '本机工作台' : '云端工作台', url: u, isLocal });
    }
  }
  if (!map.has('local')) {
    map.set('local', { id: 'local', label: '本机工作台', url: 'http://localhost:3300', isLocal: true });
  }
  if (!map.has('cloud')) {
    map.set('cloud', { id: 'cloud', label: '云端工作台', url: 'https://work.xiansuoai.com', isLocal: false });
  }
  const ordered = [map.get('local'), map.get('cloud')].filter(Boolean);
  const localOnline = await probeUrlOnline(ordered[0].url);
  return ordered.map((t) => ({
    ...t,
    online: t.isLocal ? localOnline : true,
  }));
}

export function renderSidecarWorkbenchHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>线索 AI 工作台</title>
<script src="/preload.js"></script>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif); background: var(--color-background-primary, #f8fafc); color: var(--color-text-primary, #0f172a); }
  .shell { display: flex; flex-direction: column; width: 100%; height: 100%; }
  .bar { display: flex; align-items: center; gap: 6px; padding: 5px 8px; height: 40px; border-bottom: 1px solid var(--color-border-primary, #e2e8f0); background: var(--color-background-secondary, #ffffff); flex-shrink: 0; overflow-x: auto; }
  .seg { display: inline-flex; background: var(--color-background-tertiary, #f1f5f9); border-radius: 8px; padding: 2px; gap: 2px; flex-shrink: 0; }
  .btn { border: 0; background: transparent; color: var(--color-text-secondary, #475569); font-size: 12px; padding: 4px 8px; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
  .btn:hover { background: var(--color-background-tertiary, #e2e8f0); color: var(--color-text-primary, #0f172a); }
  .btn.active { background: var(--color-background-primary, #ffffff); color: var(--color-text-primary, #0f172a); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,0.08); }
  .dot { width: 7px; height: 7px; border-radius: 999px; background: #94a3b8; display: inline-block; }
  .dot.on { background: #10b981; }
  .nav { display: inline-flex; gap: 2px; margin-left: 2px; }
  .spacer { flex: 1; }
  .frame-wrap { position: relative; flex: 1; width: 100%; min-height: 0; }
  iframe { width: 100%; height: 100%; border: 0; display: block; background: #ffffff; }
  .banner { display: none; position: absolute; inset: 12px; margin: auto; max-width: 360px; height: fit-content; padding: 16px; border-radius: 12px; border: 1px solid var(--color-border-primary, #e2e8f0); background: var(--color-background-secondary, #ffffff); text-align: center; box-shadow: 0 8px 24px rgba(15,23,42,0.12); }
  .banner h3 { margin: 0 0 6px; font-size: 14px; }
  .banner p { margin: 0 0 12px; font-size: 12px; color: var(--color-text-secondary, #64748b); line-height: 1.5; }
  .banner .primary { background: #2563eb; color: #fff; padding: 6px 12px; border-radius: 8px; border: 0; font-size: 12px; cursor: pointer; }
</style>
</head>
<body>
<div class="shell">
  <div class="bar">
    <div class="seg" id="targets"></div>
    <div class="nav" id="nav"></div>
    <span class="spacer"></span>
    <button class="btn" id="btn-reload" title="刷新当前页面">刷新</button>
    <a class="btn" id="btn-ext" target="_blank" rel="noopener" style="text-decoration:none" title="在外部浏览器打开">↗</a>
  </div>
  <div class="frame-wrap">
    <iframe id="wb-frame" allow="clipboard-read; clipboard-write"></iframe>
    <div class="banner" id="offline-banner">
      <h3>本机工作台未启动</h3>
      <p>当前检测不到 http://localhost:3300，可以先切到云端工作台直接使用，或启动本机服务后点刷新。</p>
      <button class="primary" id="btn-switch-cloud">切换到云端工作台</button>
    </div>
  </div>
</div>
<script>
(async function() {
  const ROUTES = [
    { path: '/', label: '首页' },
    { path: '/tasks', label: '任务' },
    { path: '/playbooks', label: 'SOP' },
    { path: '/materials', label: '知识库' },
    { path: '/skills', label: 'Skill' },
    { path: '/settings', label: '设置' },
  ];
  const f = (window.sidecar && typeof window.sidecar.fetch === 'function')
    ? window.sidecar.fetch.bind(window.sidecar)
    : window.fetch.bind(window);
  let targets = [
    { id: 'local', label: '本机', url: 'http://localhost:3300', isLocal: true, online: true },
    { id: 'cloud', label: '云端', url: 'https://work.xiansuoai.com', isLocal: false, online: true },
  ];
  try {
    const res = await f('/__sidecar_api/targets');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.targets) && data.targets.length) targets = data.targets;
    }
  } catch {}
  let activeId = (targets.find((t) => t.id === 'local' && t.online) || targets.find((t) => t.id === 'cloud') || targets[0]).id;
  let activePath = '/tasks';
  const frame = document.getElementById('wb-frame');
  const banner = document.getElementById('offline-banner');
  const extLink = document.getElementById('btn-ext');

  function currentTarget() {
    return targets.find((t) => t.id === activeId) || targets[0];
  }
  function render() {
    const tBox = document.getElementById('targets');
    tBox.innerHTML = '';
    for (const t of targets) {
      const b = document.createElement('button');
      b.className = 'btn' + (t.id === activeId ? ' active' : '');
      b.innerHTML = '<span class="dot ' + (t.online ? 'on' : '') + '"></span>' + (t.isLocal ? '本机' : '云端');
      b.onclick = () => { activeId = t.id; loadFrame(); };
      tBox.appendChild(b);
    }
    const nBox = document.getElementById('nav');
    nBox.innerHTML = '';
    for (const r of ROUTES) {
      const b = document.createElement('button');
      b.className = 'btn' + (r.path === activePath ? ' active' : '');
      b.textContent = r.label;
      b.onclick = () => { activePath = r.path; loadFrame(); };
      nBox.appendChild(b);
    }
  }
  function loadFrame() {
    render();
    const t = currentTarget();
    const full = t.url + activePath;
    extLink.href = full;
    if (t.isLocal && !t.online) {
      banner.style.display = 'block';
      frame.src = 'about:blank';
    } else {
      banner.style.display = 'none';
      frame.src = full;
    }
  }
  document.getElementById('btn-reload').onclick = async () => {
    try {
      const res = await f('/__sidecar_api/targets');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.targets) && data.targets.length) targets = data.targets;
      }
    } catch {}
    loadFrame();
  };
  document.getElementById('btn-switch-cloud').onclick = () => {
    activeId = 'cloud';
    loadFrame();
  };
  loadFrame();
})();
</script>
</body>
</html>`;
}

export function validateSidecarHttpRequest(headers = {}) {
  const rawHost = String(headers['host'] ?? headers['Host'] ?? '').trim();
  const hostMatch = LOOPBACK_HOST_RE.exec(rawHost);
  if (!hostMatch) {
    return { ok: false, reason: 'invalid_host' };
  }
  if (hostMatch[2] !== undefined) {
    const portNum = Number(hostMatch[2]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, reason: 'invalid_host_port' };
    }
  }

  const secFetchSite = String(headers['sec-fetch-site'] ?? headers['Sec-Fetch-Site'] ?? '')
    .trim()
    .toLowerCase();
  if (secFetchSite === 'cross-site') {
    return { ok: false, reason: 'cross_site_fetch' };
  }

  const rawOrigin = String(headers['origin'] ?? headers['Origin'] ?? '').trim();
  if (rawOrigin) {
    let parsed;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      return { ok: false, reason: 'invalid_origin' };
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !LOOPBACK_ORIGIN_HOSTS.has(parsed.hostname.toLowerCase())) {
      return { ok: false, reason: 'cross_site_origin' };
    }
  }

  return { ok: true, reason: '' };
}

export async function startSidecarWebUi({ baseUrl, token, homeDir, loadConnectionsFn, port } = {}) {
  const explicitPort = port !== undefined && port !== null;
  const webPort = explicitPort ? Number(port) : Number(process.env['ANTIGRAVITY_SIDECAR_WEB_PORT'] || 0);
  if (!Number.isInteger(webPort) || webPort < 0 || webPort > 65535 || (!explicitPort && webPort === 0)) return null;
  const preloadJs = await readSidecarPreloadJs();
  const shellHtml = renderSidecarWorkbenchHtml();

  const srv = createServer((req, res) => {
    const guard = validateSidecarHttpRequest(req.headers);
    if (!guard.ok) {
      res.writeHead(403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('Forbidden');
      return;
    }
    const baseHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    const u = new URL(req.url || '/', `http://127.0.0.1:${webPort || 80}`);
    if (req.method === 'GET' && u.pathname === '/preload.js') {
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/__sidecar_api/targets') {
      void resolveWorkbenchTargets({ baseUrl, token, homeDir, loadConnectionsFn })
        .then((targets) => {
          res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ targets }));
        })
        .catch(() => {
          res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ targets: [] }));
        });
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(shellHtml);
      return;
    }
    res.writeHead(404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(webPort, '127.0.0.1', () => {
      const addr = srv.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : webPort;
      console.log(`[sidecar] listening on 127.0.0.1:${boundPort}`);
      resolve();
    });
  }).catch((err) => {
    console.error('[sidecar] Web UI 启动失败：', err instanceof Error ? err.message : String(err));
  });
  return srv;
}

export async function runSetupSidecar({ sidecarId, projectId, enable, homeDir, entryScriptPath }) {
  const scriptPath = path.resolve(
    entryScriptPath || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'xiansuo-bridge.mjs'),
  );
  const gemCfgDir = path.join(os.homedir(), '.gemini', 'config');
  const sidecarDir = path.join(gemCfgDir, 'sidecars', sidecarId);
  await mkdir(sidecarDir, { recursive: true });
  const sidecarJsonPath = path.join(sidecarDir, 'sidecar.json');
  const sidecarSpec = {
    display_name: '线索 AI 工作台',
    description: '在 Antigravity 右侧辅助栏直嵌完整工作台，同时负责本机 Agent 与 Antigravity 可见会话调度（官方 Sidecar）',
    command: process.execPath,
    args: [scriptPath, 'start', '--home', homeDir],
    restart_policy: 'always',
    has_web_ui: true,
    ui_config: {
      display_name: '线索 AI 工作台',
      views: [
        {
          path: '/',
          entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
          title: '线索 AI 工作台',
        },
      ],
    },
  };
  await writeFile(sidecarJsonPath, `${JSON.stringify(sidecarSpec, null, 2)}\n`, 'utf8');
  console.log(`[bridge] 已写入官方 Sidecar 描述：${sidecarJsonPath}`);

  if (enable) {
    const mainCfgPath = path.join(gemCfgDir, 'config.json');
    const existing = await readJsonSafe(mainCfgPath);
    if (Object.keys(existing).length) {
      await copyFile(mainCfgPath, `${mainCfgPath}.bak-xiansuo`).catch(() => undefined);
    }
    const sidecars = existing.sidecars && typeof existing.sidecars === 'object' ? { ...existing.sidecars } : {};
    const prevEntry = sidecars[sidecarId] && typeof sidecars[sidecarId] === 'object' ? sidecars[sidecarId] : {};
    const resolvedProject = projectId || process.env['ANTIGRAVITY_PROJECT_ID'] || prevEntry.projectId || '';
    sidecars[sidecarId] = {
      ...prevEntry,
      enabled: true,
      ...(resolvedProject ? { projectId: resolvedProject } : {}),
    };
    const next = { ...existing, sidecars };
    await writeFile(mainCfgPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    console.log(`[bridge] 已在 ${mainCfgPath} 启用 Sidecar「${sidecarId}」${resolvedProject ? `（projectId=${resolvedProject}）` : ''}`);
  } else {
    console.log('[bridge] 提示：加 --enable 可自动写入 ~/.gemini/config/config.json 并启用该 Sidecar。');
  }
}
