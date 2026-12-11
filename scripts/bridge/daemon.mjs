// 线索 AI 工作台 · Bridge 守护进程：长轮询、心跳、并发作业池、退避重试与优雅退出（零第三方依赖）
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectAdapters, executeAdapterJob } from './adapters.mjs';
import { deliverNotification, detectFeishuReady } from './notify.mjs';
import { isSameWorkbenchOrigin, resolveBridgeDeliveryTarget } from './prompts.mjs';
import {
  cleanupJobArtifacts,
  cleanupStaleJobArtifacts,
  collectTelemetry,
  formatDaemonStartupLines,
  formatDoctorReport,
  inAntigravitySidecar,
  readJsonSafe,
  startSidecarWebUi,
  writeJobTargetFile,
} from './sidecar-ui.mjs';
import {
  DEFAULT_IDLE_GRACE_MS,
  detectConfiguredMcpBaseUrl,
  detectConversationIdleState,
  latestTraceProgressText,
  parseTranscriptLines,
  resolveTranscriptPath,
} from './transcript-watcher.mjs';

export const DEFAULT_HOME = path.join(os.homedir(), '.xiansuo-bridge');
export const HEARTBEAT_MS = 15_000;
export const POLL_WAIT_SEC = 20;
export const PROGRESS_MS = 5_000;
export const WATCH_POLL_FAST_MS = 1_200;
export const WATCH_POLL_MS = 2_500;
const WATCH_MAX_MS = 32 * 60_000;
const POLL_BACKOFF_MS = [2000, 4000, 8000, 15_000];
const BRIDGE_ENTRY_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'xiansuo-bridge.mjs');

export function parseCliArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'start';
  const rest = cmd === argv[0] ? argv.slice(1) : argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < rest.length && !rest[i + 1].startsWith('--')) {
      flags[a.slice(2)] = rest[i + 1];
      i += 1;
    } else {
      flags[a.slice(2)] = 'true';
    }
  }
  return { cmd, flags };
}

export async function apiJson(baseUrl, token, routePath, method = 'GET', body, signal) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${routePath}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, json };
}

export async function postBridgeWithRetry(
  baseUrl,
  token,
  routePath,
  body,
  { retries = 3, delays = [1000, 3000, 7000], signal } = {},
) {
  let lastRes = null;
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const res = await apiJson(baseUrl, token, routePath, 'POST', body, signal);
      lastRes = res;
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) return res;
    } catch (e) {
      lastErr = e;
      if (signal?.aborted) throw e;
    }
    if (attempt + 1 < retries) {
      await new Promise((r) => setTimeout(r, delays[attempt] ?? 3000));
    }
  }
  if (lastRes) return lastRes;
  throw lastErr || new Error(`回调 ${routePath} 失败`);
}

export function sanitizePeerName(raw) {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 40);
}

export async function loadConnections({ baseUrl, token, homeDir }) {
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

export async function runDoctor(configPath) {
  const cfg = await readJsonSafe(configPath);
  const { publicAgents } = await detectAdapters(cfg);
  const telemetry = await collectTelemetry(cfg, process.cwd());
  console.log(
    formatDoctorReport({
      hostname: os.hostname(),
      platform: `${process.platform}-${os.arch()}`,
      configPath,
      telemetry,
      publicAgents,
    }),
  );
}

export async function runRegister({ baseUrl, installToken, homeDir, peer }) {
  if (!baseUrl || !installToken) {
    console.error(
      '用法：node scripts/xiansuo-bridge.mjs register --url <工作台地址> --install-token <xbi_...> [--home <目录>] [--peer <别名>]',
    );
    process.exit(1);
  }
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const res = await apiJson(cleanUrl, '', '/api/bridge/register', 'POST', { installToken });
  if (!res.ok || !res.json?.token) {
    console.error(`[bridge] 注册失败（HTTP ${res.status}）：${res.json?.error || '安装令牌无效或已过期'}`);
    process.exit(1);
  }
  const safePeer = sanitizePeerName(peer);
  const targetDir = safePeer ? path.join(homeDir, 'peers') : homeDir;
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const credPath = safePeer ? path.join(targetDir, `${safePeer}.json`) : path.join(homeDir, 'credentials.json');
  await writeFile(
    credPath,
    JSON.stringify(
      {
        baseUrl: cleanUrl,
        deviceId: res.json.deviceId,
        deviceName: res.json.deviceName,
        token: res.json.token,
        registeredAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    { encoding: 'utf8', mode: 0o600 },
  );
  console.log(
    `[bridge] 已完成设备「${res.json.deviceName}」注册，凭据已以 0600 权限存入 ${credPath}（尾号 ${String(res.json.token).slice(-4)}）`,
  );
}

async function resolveConnectionForJob({ homeDir, jobId, targetUrl }) {
  const jobsDir = path.join(homeDir, 'jobs');
  const targetMeta = jobId ? await readJsonSafe(path.join(jobsDir, `${jobId}-target.json`)) : {};
  const desiredUrl = String(targetUrl || targetMeta.baseUrl || '').trim().replace(/\/+$/, '');
  const conns = await loadConnections({ homeDir });
  if (!conns.length) throw new Error('未找到任何已注册工作台凭据');
  let conn = desiredUrl ? conns.find((c) => isSameWorkbenchOrigin(c.baseUrl, desiredUrl)) : null;
  if (!conn && !desiredUrl) conn = conns[0];
  if (!conn) throw new Error(`未找到匹配目标工作台（${desiredUrl}）的桥接凭据`);
  return { conn, targetMeta, jobsDir };
}

function normalizeSubmitPayload(rawObj, jobId, targetMeta) {
  const obj = rawObj && typeof rawObj === 'object' ? rawObj : {};
  const kind = String(targetMeta?.kind || '');
  const base = {
    jobId,
    ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim() } : {}),
    summary: typeof obj.summary === 'string' ? obj.summary : '',
    items: Array.isArray(obj.items) ? obj.items : [],
    questions: Array.isArray(obj.questions) ? obj.questions : [],
    artifacts: Array.isArray(obj.artifacts) ? obj.artifacts : [],
    ...(typeof obj.conversationId === 'string' && obj.conversationId.trim()
      ? { conversationId: obj.conversationId.trim() }
      : {}),
    ...(typeof obj.rotatedFromConversationId === 'string' && obj.rotatedFromConversationId.trim()
      ? { rotatedFromConversationId: obj.rotatedFromConversationId.trim() }
      : {}),
    ...(Array.isArray(obj.agentTrace) ? { agentTrace: obj.agentTrace } : {}),
  };
  if (obj.understanding && typeof obj.understanding === 'object') {
    base.understanding = obj.understanding;
  } else if (kind === 'task_understand' && (typeof obj.goal === 'string' || Array.isArray(obj.steps))) {
    base.understanding = obj;
  }
  if (obj.chatReply && typeof obj.chatReply === 'object') {
    base.chatReply = obj.chatReply;
  } else if (kind === 'chat_turn' && typeof obj.reply === 'string') {
    base.chatReply = obj;
  }
  return base;
}

export async function runSubmitJob({ homeDir, jobId, filePath, targetUrl = '' }) {
  if (!jobId || !filePath) {
    console.error('用法：node scripts/xiansuo-bridge.mjs submit --home <目录> --job <jobId> --file <result.json> [--url <工作台地址>]');
    process.exit(1);
  }
  const { conn, targetMeta, jobsDir } = await resolveConnectionForJob({ homeDir, jobId, targetUrl });
  const rawText = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(rawText);
  const body = normalizeSubmitPayload(parsed, jobId, targetMeta);
  const res = await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/complete', body);
  if (!res.ok) {
    console.error(`[bridge:submit] 提交失败（HTTP ${res.status}）：${res.json?.error || '未知错误'}`);
    process.exit(1);
  }
  await cleanupJobArtifacts(jobsDir, jobId).catch(() => undefined);
  console.log(JSON.stringify({ ok: true, baseUrl: conn.baseUrl, jobId, status: res.json?.status || 'done' }));
}

export async function runFailJob({ homeDir, jobId, message, targetUrl = '' }) {
  if (!jobId) {
    console.error('用法：node scripts/xiansuo-bridge.mjs fail --home <目录> --job <jobId> --message "<原因>" [--url <工作台地址>]');
    process.exit(1);
  }
  const { conn, jobsDir } = await resolveConnectionForJob({ homeDir, jobId, targetUrl });
  const res = await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/fail', {
    jobId,
    message: String(message || '外部会话执行阻塞').slice(0, 500),
  });
  if (!res.ok) {
    console.error(`[bridge:fail] 上报失败（HTTP ${res.status}）：${res.json?.error || '未知错误'}`);
    process.exit(1);
  }
  await cleanupJobArtifacts(jobsDir, jobId).catch(() => undefined);
  console.log(JSON.stringify({ ok: true, baseUrl: conn.baseUrl, jobId, status: 'failed' }));
}

export async function runDaemon({ baseUrl, token, defaultCwd, homeDir, configPath }) {
  const webUiServer = await startSidecarWebUi({ baseUrl, token, homeDir, loadConnectionsFn: loadConnections });
  const initialConns = await loadConnections({ baseUrl, token, homeDir });
  if (!initialConns.length) {
    console.error('缺少连接凭据。请先运行 register --url <地址> --install-token <xbi_...>，或传 --url 与 --token。');
    process.exit(1);
  }
  await mkdir(homeDir, { recursive: true, mode: 0o700 });
  const swept = await cleanupStaleJobArtifacts(path.join(homeDir, 'jobs')).catch(() => ({ removed: [] }));
  if (swept.removed.length > 0) {
    console.log(`[bridge] 启动清理过期暂存文件 ${swept.removed.length} 个`);
  }
  const platform = `${process.platform}-${os.arch()}`;
  const hostname = os.hostname();

  let shared = { at: 0, map: new Map(), publicAgents: [], telemetry: {}, maxConcurrency: 3 };
  let inflightRefresh = null;
  const refreshShared = async (force = false) => {
    if (!force && shared.at && Date.now() - shared.at < 5_000) return shared;
    if (inflightRefresh) return inflightRefresh;
    inflightRefresh = (async () => {
      const freshCfg = await readJsonSafe(configPath);
      const detected = await detectAdapters(freshCfg);
      const telemetry = await collectTelemetry(freshCfg, defaultCwd);
      const rawMax = Number(freshCfg.maxConcurrency);
      const maxConcurrency = Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 8 ? rawMax : 3;
      shared = { at: Date.now(), map: detected.map, publicAgents: detected.publicAgents, telemetry, maxConcurrency };
      return shared;
    })().finally(() => {
      inflightRefresh = null;
    });
    return inflightRefresh;
  };

  const firstState = await refreshShared(true);
  for (const line of formatDaemonStartupLines({
    hostname,
    platform,
    initialConns,
    publicAgents: firstState.publicAgents,
    sidecarMode: inAntigravitySidecar(),
  })) {
    console.log(line);
  }

  const activeTargets = new Map();
  const revokedSigs = new Set();
  let shuttingDown = false;

  const startTarget = (conn) => {
    if (shuttingDown || activeTargets.has(conn.sig) || revokedSigs.has(conn.sig)) return;
    let stopped = false;
    const activeControllers = new Map();
    const activeWatchers = new Map();
    const backfilledTraceIds = new Set();
    const inflightNotificationIds = new Set();
    const targetAbort = new AbortController();
    const tag = `[bridge:${conn.label}]`;

    const processPendingNotifications = async (items) => {
      const batch = items.filter((it) => it && typeof it.id === 'string' && it.id && !inflightNotificationIds.has(it.id));
      if (!batch.length) return;
      for (const it of batch) inflightNotificationIds.add(it.id);
      const results = [];
      try {
        for (const it of batch) {
          try {
            const delivered = await deliverNotification(it, { baseUrl: conn.baseUrl });
            results.push({
              id: it.id,
              status: delivered.status,
              channels: Array.isArray(delivered.channels) ? delivered.channels : [],
              error: String(delivered.error || '').slice(0, 240),
            });
          } catch (err) {
            results.push({
              id: it.id,
              status: 'failed',
              channels: [],
              error: String(err instanceof Error ? err.message : err).slice(0, 240),
            });
          }
        }
        if (results.length > 0 && !stopped && !shuttingDown) {
          await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/notify-ack', { results }, {
            signal: targetAbort.signal,
          }).catch(() => undefined);
          const sentCount = results.filter((r) => r.status === 'sent').length;
          console.log(`${tag} 已处理老板通知 ${results.length} 条（成功 ${sentCount} 条）`);
        }
      } finally {
        for (const it of batch) inflightNotificationIds.delete(it.id);
      }
    };

    const stopTarget = (reason, markRevoked = false) => {
      if (stopped) return;
      stopped = true;
      clearInterval(hbTimer);
      targetAbort.abort();
      for (const c of activeControllers.values()) c.abort();
      for (const c of activeWatchers.values()) c.abort();
      activeWatchers.clear();
      activeTargets.delete(conn.sig);
      if (markRevoked) revokedSigs.add(conn.sig);
      console.error(`${tag} ${reason}`);
      if (!shuttingDown && activeTargets.size === 0 && markRevoked) {
        process.exit(2);
      }
    };

    const sendHeartbeat = async () => {
      if (stopped) return;
      try {
        const snap = await refreshShared(false);
        const feishu = await detectFeishuReady().catch(() => ({ ready: false }));
        const r = await apiJson(
          conn.baseUrl,
          conn.token,
          '/api/bridge/heartbeat',
          'POST',
          {
            platform,
            hostname,
            agents: snap.publicAgents,
            feishuReady: Boolean(feishu.ready),
            ...snap.telemetry,
          },
          targetAbort.signal,
        );
        if (r.status === 401) {
          stopTarget('凭据已被工作台断开或登录失效，停止该连接。', true);
          return;
        }
        if (r.ok && Array.isArray(r.json?.cancelJobIds)) {
          for (const jid of r.json.cancelJobIds) {
            activeControllers.get(jid)?.abort();
            activeWatchers.get(jid)?.abort();
          }
        }
        // 进程重启/重连后自动重新接管运行中的 mcp_async 会话，并补传历史会话缺失的思考轨迹
        if (r.ok && Array.isArray(r.json?.watchJobs)) {
          for (const wj of r.json.watchJobs) {
            if (wj?.id && wj?.conversationId && !activeWatchers.has(wj.id)) {
              console.log(`${tag} 心跳重新接管运行中会话 ${wj.id} (${String(wj.conversationId).slice(0, 8)})`);
              void watchMcpAsyncJob({ job: wj, conversationId: wj.conversationId }).catch(() => undefined);
            }
          }
        }
        if (r.ok && Array.isArray(r.json?.backfillTraceJobs)) {
          for (const bj of r.json.backfillTraceJobs) {
            if (!bj?.id || !bj?.conversationId || backfilledTraceIds.has(bj.id)) continue;
            backfilledTraceIds.add(bj.id);
            const tPath = resolveTranscriptPath(bj.conversationId);
            if (!tPath) continue;
            void readFile(tPath, 'utf8')
              .then((raw) => {
                const trace = parseTranscriptLines(raw);
                if (!trace.length) return;
                return apiJson(conn.baseUrl, conn.token, '/api/bridge/progress', 'POST', {
                  jobId: bj.id,
                  conversationId: bj.conversationId,
                  agentTrace: trace,
                });
              })
              .catch(() => undefined);
          }
        }
      } catch (e) {
        if (stopped || targetAbort.signal.aborted) return;
        console.error(`${tag} 心跳失败：`, e instanceof Error ? e.message : String(e));
      }
    };

    const hbTimer = setInterval(() => {
      void sendHeartbeat();
    }, HEARTBEAT_MS);
    hbTimer.unref?.();

    const activeJobs = new Set();

    const watchMcpAsyncJob = async ({ job, conversationId }) => {
      const cid = String(conversationId || '').trim();
      if (!cid) return;
      const watchCtrl = new AbortController();
      activeWatchers.set(job.id, watchCtrl);
      const jobsDir = path.join(homeDir, 'jobs');
      const resultFile = path.join(jobsDir, `${job.id}-result.json`);
      const transcriptPath = resolveTranscriptPath(cid);
      const startedAt = Date.now();
      let lastSig = '';
      let lastPushAt = 0;
      let lastActiveMtime = Date.now();

      try {
        while (!stopped && !shuttingDown && !watchCtrl.signal.aborted && !targetAbort.signal.aborted) {
          if (Date.now() - startedAt > WATCH_MAX_MS) break;
          const waitMs = Date.now() - lastActiveMtime < 20_000 ? WATCH_POLL_FAST_MS : WATCH_POLL_MS;
          await new Promise((r) => setTimeout(r, waitMs));
          if (stopped || shuttingDown || watchCtrl.signal.aborted || targetAbort.signal.aborted) break;

          let rawTranscript = '';
          let fileMtimeMs = 0;
          if (transcriptPath) {
            try {
              const [raw, st] = await Promise.all([readFile(transcriptPath, 'utf8'), stat(transcriptPath)]);
              rawTranscript = raw;
              fileMtimeMs = st.mtimeMs;
              if (fileMtimeMs > lastActiveMtime) lastActiveMtime = fileMtimeMs;
            } catch {
              // 会话刚拉起，transcript 尚未落盘
            }
          }

          const trace = rawTranscript ? parseTranscriptLines(rawTranscript) : [];
          const progressHint = latestTraceProgressText(trace);
          const sig = JSON.stringify(trace);
          const now = Date.now();

          if (sig !== lastSig || now - lastPushAt >= 15_000) {
            const progRes = await apiJson(
              conn.baseUrl,
              conn.token,
              '/api/bridge/progress',
              'POST',
              {
                jobId: job.id,
                conversationId: cid,
                ...(progressHint ? { progress: progressHint } : {}),
                ...(trace.length ? { agentTrace: trace } : {}),
              },
              watchCtrl.signal,
            ).catch(() => null);
            lastSig = sig;
            lastPushAt = now;
            if (progRes?.json?.settled || progRes?.json?.cancelled) {
              await cleanupJobArtifacts(jobsDir, job.id).catch(() => undefined);
              return;
            }
          }

          if (!rawTranscript) continue;
          const idle = detectConversationIdleState(rawTranscript, {
            nowMs: now,
            fileMtimeMs,
            idleGraceMs: DEFAULT_IDLE_GRACE_MS,
          });
          if (!idle.finished) continue;

          // 先看 Agent 是否已写好 resultFile，自动代为提交
          const stagedResult = await readFile(resultFile, 'utf8').catch(() => '');
          if (stagedResult.trim()) {
            try {
              const parsed = JSON.parse(stagedResult);
              const submitBody = normalizeSubmitPayload(
                { ...parsed, conversationId: cid, ...(trace.length ? { agentTrace: trace } : {}) },
                job.id,
                { kind: job.kind },
              );
              const doneRes = await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/complete', submitBody);
              if (doneRes.ok) {
                console.log(`${tag} 任务 ${job.id} 已自动接管交回暂存结果文件`);
                await cleanupJobArtifacts(jobsDir, job.id).catch(() => undefined);
                return;
              }
            } catch {
              // 暂存结果无法解析时继续走下方收敛逻辑
            }
          }

          // 若是对话轮次且 Agent 已在会话里给出回复，但忘记调 post_workbench_reply，自动代为回传
          if (job.kind === 'chat_turn' && idle.lastReply) {
            const chatRes = await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/complete', {
              jobId: job.id,
              conversationId: cid,
              ...(trace.length ? { agentTrace: trace } : {}),
              chatReply: { reply: idle.lastReply },
            });
            if (chatRes.ok) {
              console.log(`${tag} 对话任务 ${job.id} 已从 Antigravity 会话自动回传回复`);
              await cleanupJobArtifacts(jobsDir, job.id).catch(() => undefined);
              return;
            }
          }

          // 最后一次探测服务端是否已由 MCP 结算，避免误报失败
          const checkRes = await apiJson(conn.baseUrl, conn.token, '/api/bridge/progress', 'POST', {
            jobId: job.id,
            conversationId: cid,
            ...(trace.length ? { agentTrace: trace } : {}),
          }).catch(() => null);
          if (checkRes?.json?.settled || checkRes?.json?.cancelled) {
            await cleanupJobArtifacts(jobsDir, job.id).catch(() => undefined);
            return;
          }

          const failReason = idle.lastReply
            ? `Antigravity 会话（${cid.slice(0, 8)}）已结束但未提交结果：${idle.lastReply.slice(0, 200)}`
            : `Antigravity 会话（${cid.slice(0, 8)}）已停止且未回传结果，已释放等待锁`;
          console.warn(`${tag} ${failReason}`);
          await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/fail', {
            jobId: job.id,
            message: failReason.slice(0, 500),
          }).catch(() => undefined);
          await cleanupJobArtifacts(jobsDir, job.id).catch(() => undefined);
          return;
        }
      } finally {
        activeWatchers.delete(job.id);
      }
    };

    const runOneJob = async (job, context) => {
      console.log(`${tag} 收到任务 ${job.id} (${job.agentId} · ${job.kind})`);
      const ctrl = new AbortController();
      activeControllers.set(job.id, ctrl);
      const pendingLogs = [];
      let lastProgress = '';
      const flushProgress = async () => {
        if (!pendingLogs.length && !lastProgress) return;
        const line = pendingLogs.shift();
        const r = await apiJson(conn.baseUrl, conn.token, '/api/bridge/progress', 'POST', {
          jobId: job.id,
          ...(lastProgress ? { progress: lastProgress } : {}),
          ...(line ? { logLine: line } : {}),
        }).catch(() => null);
        if (r?.json?.cancelled) ctrl.abort();
      };
      const progTimer = setInterval(() => {
        void flushProgress();
      }, PROGRESS_MS);

      let keepArtifactsForMcpAsync = false;
      try {
        const snap = await refreshShared(false);
        const adapter = snap.map.get(job.agentId);
        if (!adapter) throw new Error(`未知适配器：${job.agentId}`);
        const mcpBaseUrl = job.agentId === 'agy-app' ? await detectConfiguredMcpBaseUrl() : '';
        const deliveryTarget =
          job.agentId === 'agy-app'
            ? resolveBridgeDeliveryTarget({
                connBaseUrl: conn.baseUrl,
                mcpBaseUrl,
                bridgeScriptPath: BRIDGE_ENTRY_SCRIPT,
                homeDir,
                jobId: job.id,
              })
            : null;
        if (job.agentId === 'agy-app') {
          await writeJobTargetFile(path.join(homeDir, 'jobs'), job.id, {
            baseUrl: conn.baseUrl,
            peerLabel: conn.label,
            kind: job.kind,
            taskId: job.taskId,
            stepId: job.stepId,
          }).catch(() => undefined);
        }
        const payload = await executeAdapterJob({
          adapter,
          adaptersMap: snap.map,
          job,
          context,
          homeDir,
          defaultCwd,
          signal: ctrl.signal,
          deliveryTarget,
          onLog: (line) => {
            lastProgress = line;
            pendingLogs.push(line);
          },
        });
        await flushProgress();
        if (payload?.mcpAsync) {
          keepArtifactsForMcpAsync = true;
          const progRes = await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/progress', {
            jobId: job.id,
            deliveryMode: 'mcp_async',
            ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
            ...(payload.rotatedFromConversationId
              ? { rotatedFromConversationId: payload.rotatedFromConversationId }
              : {}),
            progress: payload.progress,
            logLine: payload.progress,
          });
          if (!progRes.ok) {
            keepArtifactsForMcpAsync = false;
            throw new Error(progRes.json?.error || `上报 mcp_async 失败 HTTP ${progRes.status}`);
          }
          console.log(
            `${tag} 任务 ${job.id} 已在 Antigravity App 拉起可见会话 (${payload.conversationId || 'pending'})，启动后台轨迹追踪与防僵死监护`,
          );
          if (payload.conversationId) {
            void watchMcpAsyncJob({ job, conversationId: payload.conversationId }).catch(() => undefined);
          }
        } else {
          const doneRes = await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/complete', {
            jobId: job.id,
            ...payload,
          });
          if (!doneRes.ok) throw new Error(doneRes.json?.error || `回传失败 HTTP ${doneRes.status}`);
          console.log(`${tag} 任务 ${job.id} 已完成并回传`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${tag} 任务 ${job.id} 失败：`, msg);
        await postBridgeWithRetry(conn.baseUrl, conn.token, '/api/bridge/fail', { jobId: job.id, message: msg }).catch(
          () => undefined,
        );
      } finally {
        clearInterval(progTimer);
        activeControllers.delete(job.id);
        if (!keepArtifactsForMcpAsync) {
          await cleanupJobArtifacts(path.join(homeDir, 'jobs'), job.id).catch(() => undefined);
        }
      }
    };

    const loopPromise = (async () => {
      await sendHeartbeat();
      let errStreak = 0;
      while (!stopped && !shuttingDown) {
        try {
          const snap = await refreshShared(false);
          const cap = snap.maxConcurrency || 3;
          if (activeJobs.size >= cap) {
            await Promise.race([...activeJobs, new Promise((r) => setTimeout(r, 1000))]);
            continue;
          }
          const pollRes = await apiJson(
            conn.baseUrl,
            conn.token,
            `/api/bridge/poll?wait=${POLL_WAIT_SEC}`,
            'GET',
            undefined,
            targetAbort.signal,
          );
          if (pollRes.status === 401) {
            stopTarget('凭据已被撤销或失效，停止该连接。', true);
            return;
          }
          if (!pollRes.ok) {
            const delay = POLL_BACKOFF_MS[Math.min(errStreak, POLL_BACKOFF_MS.length - 1)] ?? 3000;
            errStreak += 1;
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          errStreak = 0;
          const { job, context, pendingNotifications } = pollRes.json || {};
          if (Array.isArray(pendingNotifications) && pendingNotifications.length > 0) {
            void processPendingNotifications(pendingNotifications).catch(() => undefined);
          }
          if (!job) continue;

          // 非阻塞并发工作池：释放轮询循环，按 maxConcurrency 并行接单并及时响应取消与心跳
          const taskPromise = runOneJob(job, context).finally(() => {
            activeJobs.delete(taskPromise);
          });
          activeJobs.add(taskPromise);
        } catch (e) {
          if (stopped || shuttingDown || targetAbort.signal.aborted) break;
          const delay = POLL_BACKOFF_MS[Math.min(errStreak, POLL_BACKOFF_MS.length - 1)] ?? 3000;
          errStreak += 1;
          console.error(`${tag} 轮询异常：`, e instanceof Error ? e.message : String(e));
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    })();

    activeTargets.set(conn.sig, {
      stop: (reason = '配置已移除，停止该连接。') => stopTarget(reason, false),
      loopPromise,
      activeJobs,
    });
  };

  for (const conn of initialConns) startTarget(conn);

  // 定期扫描 peers/ 目录，新增本机或云端节点时免重启 Antigravity 即可热接入。
  const scanTimer = setInterval(() => {
    if (shuttingDown) return;
    void loadConnections({ baseUrl, token, homeDir })
      .then((latest) => {
        if (shuttingDown) return;
        const latestSigs = new Set(latest.map((c) => c.sig));
        for (const conn of latest) {
          if (!activeTargets.has(conn.sig) && !revokedSigs.has(conn.sig)) {
            console.log(`[bridge] 发现新工作台连接 ${conn.label}:${conn.baseUrl}，开始热接入`);
            startTarget(conn);
          }
        }
        for (const [sig, handle] of activeTargets.entries()) {
          if (!latestSigs.has(sig)) handle.stop();
        }
      })
      .catch(() => undefined);
  }, HEARTBEAT_MS);
  scanTimer.unref?.();

  await new Promise((resolveDone) => {
    const shutdown = (sigName) => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(scanTimer);
      console.log(`[bridge] 收到 ${sigName}，正在优雅退出…`);
      const handles = [...activeTargets.values()];
      for (const h of handles) h.stop(`进程退出（${sigName}）`);
      const waitJobs = handles.flatMap((h) => [...h.activeJobs]);
      const closeWeb = webUiServer
        ? new Promise((r) => {
            webUiServer.closeAllConnections?.();
            webUiServer.close(() => r());
          })
        : Promise.resolve();
      void Promise.race([
        Promise.allSettled([...waitJobs, closeWeb]),
        new Promise((r) => setTimeout(r, 3000)),
      ]).finally(() => {
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
        resolveDone();
      });
    };
    const onSigint = () => shutdown('SIGINT');
    const onSigterm = () => shutdown('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  });
}
