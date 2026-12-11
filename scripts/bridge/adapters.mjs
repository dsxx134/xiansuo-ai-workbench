// 线索 AI 工作台 · 本机 Agent CLI 适配器探测、模型探测、执行与输出/错误分类（零第三方依赖）
import { spawn } from 'node:child_process';
import { constants as fsConst, realpathSync } from 'node:fs';
import { access, mkdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertNeonModelAllowed,
  buildAgyAppArgs,
  buildStepPrompt,
  DEFAULT_NEON_MODEL,
  extractAgyConversationId,
  filterSafeAgyModels,
  resolveL3Context,
  SYSTEM_SAFETY_INSTRUCTIONS,
} from './prompts.mjs';
import {
  cleanupJobArtifacts,
  inAntigravitySidecar,
  isDirectory,
  stageContextImages,
  writeJobContextFile,
  writeSchemaFile,
} from './sidecar-ui.mjs';

export const DEFAULT_TIMEOUT_MS = 30 * 60_000;
export const MAX_OUTPUT_CHARS = 50_000;
export const MAX_PREVIEW_BYTES = 75_000; // base64 后约 100KB，小于服务端 ITEM_IMAGE_MAX_URL(110_000)

export const SENSITIVE_ENV_KEY_RE =
  /^(LLM_API_KEY|LOVABLE_API_KEY|SUPABASE_.*|SESSION_SECRET|INTERNAL_DRAIN_SECRET|NEW_API_ADMIN_TOKEN|AWS_SECRET.*|AWS_SESSION.*|GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY|DEEPSEEK_API_KEY|ANTHROPIC_API_KEY|XIANSUO_BRIDGE_TOKEN|XIANSUO_INSTALL_TOKEN|XIANSHUO_SECRET_KEY)$/i;

export const WINDOWS_CMD_META_RE = /[&|<>^%\r\n\0]/;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const POSIX_FORBIDDEN_DIRS = ['/etc', '/private/etc', '/System', '/usr', '/bin', '/sbin'];
const HOME_CREDENTIAL_SUBDIRS = ['.ssh', '.aws', '.gnupg', '.kube'];
const WINDOWS_FORBIDDEN_SUBDIRS = ['windows', 'program files', 'program files (x86)'];

function stripTrailingSep(p, sep) {
  if (p.length <= 1) return p;
  if (sep === '\\' && /^[a-zA-Z]:\\$/.test(p)) return p;
  let out = p;
  while (out.length > 1 && out.endsWith(sep)) {
    if (sep === '\\' && /^[a-zA-Z]:\\$/.test(out)) break;
    out = out.slice(0, -1);
  }
  return out;
}

function isPathWithin(target, base, sep, caseInsensitive = false) {
  const normTarget = stripTrailingSep(caseInsensitive ? target.toLowerCase() : target, sep);
  const normBase = stripTrailingSep(caseInsensitive ? base.toLowerCase() : base, sep);
  if (normTarget === normBase) return true;
  const prefix = normBase.endsWith(sep) ? normBase : `${normBase}${sep}`;
  return normTarget.startsWith(prefix);
}

function resolveRealPathOrAncestor(targetPath) {
  const normalized = path.resolve(targetPath);
  const pending = [];
  let cur = normalized;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return pending.length ? path.join(real, ...pending.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return normalized;
      pending.push(path.basename(cur));
      cur = parent;
    }
  }
}

function expandTilde(raw, homeDir, pathMod) {
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return pathMod.join(homeDir, raw.slice(2));
  }
  return raw;
}

function splitAllowedRootsString(raw, platform) {
  const text = String(raw || '').trim();
  if (!text) return [];
  if (platform === 'win32') {
    return text.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
  }
  const out = [];
  for (const part of text.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (WINDOWS_DRIVE_RE.test(trimmed)) {
      out.push(trimmed);
    } else {
      for (const piece of trimmed.split(':')) {
        const clean = piece.trim();
        if (clean) out.push(clean);
      }
    }
  }
  return out;
}

function resolveAllowedRoots(opts, homeDir, env, platform) {
  if (Array.isArray(opts.allowedRoots) && opts.allowedRoots.length > 0) {
    return opts.allowedRoots.map((r) => String(r || '').trim()).filter(Boolean);
  }
  if (typeof opts.allowedRoots === 'string' && opts.allowedRoots.trim()) {
    const parsed = splitAllowedRootsString(opts.allowedRoots, platform);
    if (parsed.length > 0) return parsed;
  }
  const rawEnv = String(env?.['XIANSUO_BRIDGE_ALLOWED_ROOTS'] || '').trim();
  if (rawEnv) {
    const parsed = splitAllowedRootsString(rawEnv, platform);
    if (parsed.length > 0) return parsed;
  }
  return [homeDir];
}

function checkWindowsForbiddenPath(winResolved, homeDirs) {
  const drive = winResolved.slice(0, 2);
  for (const sub of WINDOWS_FORBIDDEN_SUBDIRS) {
    const forbidden = `${drive}\\${sub}`;
    if (isPathWithin(winResolved, forbidden, '\\', true)) {
      throw new Error(`工作目录命中受保护系统目录，已拒绝执行：${winResolved}`);
    }
  }
  for (const h of homeDirs) {
    if (!h) continue;
    for (const cred of HOME_CREDENTIAL_SUBDIRS) {
      const forbidden = path.win32.join(h, cred);
      if (isPathWithin(winResolved, forbidden, '\\', true)) {
        throw new Error(`工作目录命中受保护凭据目录（${cred}），已拒绝执行`);
      }
    }
  }
}

export function validateBridgeCwd(rawCwd, opts = {}) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    throw new Error('工作目录不能为空');
  }
  if (CONTROL_CHAR_RE.test(rawCwd)) {
    throw new Error('工作目录包含空字节或非法控制字符，已拒绝执行');
  }
  const trimmed = rawCwd.trim();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homeDir = String(opts.homeDir || os.homedir());

  if (WINDOWS_DRIVE_RE.test(trimmed) || platform === 'win32') {
    const expandedWin = expandTilde(trimmed, homeDir, path.win32);
    const resolvedWin = path.win32.resolve(expandedWin);
    const winHomeCandidates = [homeDir, os.homedir()].filter((h) => WINDOWS_DRIVE_RE.test(String(h || '')));
    checkWindowsForbiddenPath(resolvedWin, winHomeCandidates);

    if (platform !== 'win32') {
      throw new Error(`工作目录位于允许的工作区根目录之外：${trimmed}`);
    }

    const realWin = resolveRealPathOrAncestor(resolvedWin);
    checkWindowsForbiddenPath(realWin, winHomeCandidates);

    const roots = resolveAllowedRoots(opts, homeDir, env, platform);
    const resolvedRoots = [];
    for (const root of roots) {
      const expRoot = path.win32.resolve(expandTilde(root, homeDir, path.win32));
      resolvedRoots.push(expRoot, resolveRealPathOrAncestor(expRoot));
    }
    const allowed = resolvedRoots.some((root) => isPathWithin(realWin, root, '\\', true));
    if (!allowed) {
      throw new Error(`工作目录位于允许的工作区根目录之外：${resolvedWin}`);
    }
    return realWin;
  }

  const expanded = expandTilde(trimmed, homeDir, path.posix);
  const absPath = path.resolve(expanded);
  const realPath = resolveRealPathOrAncestor(absPath);
  const caseInsensitive = platform === 'darwin';

  const checkPosixForbidden = (candidate) => {
    for (const sysDir of POSIX_FORBIDDEN_DIRS) {
      if (isPathWithin(candidate, sysDir, '/', caseInsensitive || sysDir === '/System')) {
        throw new Error(`工作目录命中受保护系统目录，已拒绝执行：${sysDir}`);
      }
    }
    const homeCandidates = new Set([
      path.resolve(homeDir),
      resolveRealPathOrAncestor(homeDir),
      path.resolve(os.homedir()),
      resolveRealPathOrAncestor(os.homedir()),
    ]);
    for (const h of homeCandidates) {
      for (const cred of HOME_CREDENTIAL_SUBDIRS) {
        const credDir = path.join(h, cred);
        if (isPathWithin(candidate, credDir, '/', caseInsensitive)) {
          throw new Error(`工作目录命中受保护凭据目录（${cred}），已拒绝执行`);
        }
      }
    }
  };

  checkPosixForbidden(absPath);
  checkPosixForbidden(realPath);

  const roots = resolveAllowedRoots(opts, homeDir, env, platform);
  const resolvedRoots = [];
  for (const root of roots) {
    if (WINDOWS_DRIVE_RE.test(root)) continue;
    const expRoot = path.resolve(expandTilde(root, homeDir, path.posix));
    resolvedRoots.push(expRoot, resolveRealPathOrAncestor(expRoot));
  }

  const insideAllowed = resolvedRoots.some((root) => isPathWithin(realPath, root, '/', caseInsensitive));
  if (!insideAllowed) {
    throw new Error(`工作目录位于允许的工作区根目录之外：${absPath}`);
  }
  return realPath;
}

export function buildSanitizedChildEnv(baseEnv = process.env) {
  const out = {};
  if (!baseEnv || typeof baseEnv !== 'object') return out;
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEY_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function assertSafeWindowsCmdArgs(args) {
  if (!Array.isArray(args)) {
    throw new TypeError('Windows 命令参数必须是数组');
  }
  const normalized = [];
  for (const raw of args) {
    const s = String(raw ?? '');
    if (WINDOWS_CMD_META_RE.test(s)) {
      throw new Error('Windows 批处理命令参数包含危险 Shell 元字符，已拒绝执行');
    }
    normalized.push(s);
  }
  return normalized;
}

export function extraSearchDirs() {
  const home = os.homedir();
  const dirs = [path.join(home, '.gemini', 'antigravity', 'bin')];
  if (process.platform === 'win32') {
    if (process.env['APPDATA']) dirs.push(path.join(process.env['APPDATA'], 'npm'));
    if (process.env['LOCALAPPDATA']) dirs.push(path.join(process.env['LOCALAPPDATA'], 'Programs', 'nodejs'));
    dirs.push(path.join(home, '.local', 'bin'));
  } else {
    dirs.push(
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(home, '.local', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.bun', 'bin'),
    );
  }
  return [...new Set([...(process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean), ...dirs])];
}

export async function isExecutableFile(p) {
  try {
    const st = await stat(p);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') await access(p, fsConst.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveExecutable(name) {
  if (!name) return null;
  if (path.isAbsolute(name)) return (await isExecutableFile(name)) ? name : null;
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of extraSearchDirs()) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function buildSpawnSpec(exe, args, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(String(exe || ''))) {
    const safeList = assertSafeWindowsCmdArgs([exe, ...(Array.isArray(args) ? args : [])]);
    return {
      bin: process.env['ComSpec'] || 'cmd.exe',
      argv: ['/d', '/v:off', '/s', '/c', ...safeList],
    };
  }
  return { bin: exe, argv: args };
}

export function runSubprocess({ exe, args, cwd, extraEnv, timeoutMs, signal, onOutput, allowedRoots }) {
  return new Promise((resolve, reject) => {
    let safeCwd;
    let spawnSpec;
    try {
      safeCwd = validateBridgeCwd(cwd || os.homedir(), allowedRoots ? { allowedRoots } : undefined);
      spawnSpec = buildSpawnSpec(exe, args);
    } catch (err) {
      reject(err);
      return;
    }
    const sanitizedEnv = {
      ...buildSanitizedChildEnv(process.env),
      ...(extraEnv && typeof extraEnv === 'object' ? buildSanitizedChildEnv(extraEnv) : {}),
      NO_COLOR: '1',
    };
    const child = spawn(spawnSpec.bin, spawnSpec.argv, {
      cwd: safeCwd,
      shell: false,
      windowsHide: true,
      env: sanitizedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`执行超时（已超过 ${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      reject(new Error('已被工作台取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const append = (chunk, isErr) => {
      const s = chunk.toString('utf8');
      if (isErr) stderr = (stderr + s).slice(-16_000);
      else stdout = (stdout + s).slice(-MAX_OUTPUT_CHARS * 2);
      const lastLine = s.trim().split(/\r?\n/).filter(Boolean).pop();
      if (lastLine) onOutput?.(lastLine.slice(0, 240));
    };
    child.stdout?.on('data', (c) => append(c, false));
    child.stderr?.on('data', (c) => append(c, true));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr });
    });
  });
}

function extractStreamEventText(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (typeof ev.result === 'string' && (ev.type === 'result' || ev.is_error === false)) return ev.result;
  if (typeof ev.text === 'string' && (ev.type === 'text' || ev.type === 'assistant')) return ev.text;
  if (typeof ev.delta?.text === 'string') return ev.delta.text;
  if (typeof ev.content === 'string' && ev.role === 'assistant') return ev.content;
  if (Array.isArray(ev.message?.content)) {
    return ev.message.content
      .map((c) => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('');
  }
  if (Array.isArray(ev.content)) {
    return ev.content
      .map((c) => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('');
  }
  if (ev.item && typeof ev.item === 'object' && typeof ev.item.text === 'string') return ev.item.text;
  return '';
}

export function parseStdoutOrJsonl(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return '';
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';

  // 仅当全部非空行均为 JSON 对象且命中流式事件字段时才解包 JSONL，避免破坏用户要求输出的 JSON 正文
  const parsed = [];
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) return raw;
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj !== 'object') return raw;
      parsed.push(obj);
    } catch {
      return raw;
    }
  }

  const looksLikeStream = parsed.some(
    (ev) =>
      typeof ev.type === 'string' &&
      /^(assistant|message|text|result|content_block_delta|item\.completed|session)/i.test(ev.type),
  );
  if (!looksLikeStream) return raw;

  const chunks = [];
  let finalResult = '';
  for (const ev of parsed) {
    if (ev.type === 'result' && typeof ev.result === 'string' && ev.result.trim()) {
      finalResult = ev.result.trim();
    } else {
      const piece = extractStreamEventText(ev);
      if (piece) chunks.push(piece);
    }
  }
  return (finalResult || chunks.join('') || raw).trim();
}

export function classifyAdapterError(errOrRes, adapterLabel = '适配器') {
  const msg =
    errOrRes instanceof Error
      ? errOrRes.message
      : typeof errOrRes === 'string'
        ? errOrRes
        : String(errOrRes?.stderr || errOrRes?.stdout || errOrRes?.message || '');
  const trimmed = msg.trim();
  if (/已被工作台取消|aborted/i.test(trimmed)) {
    return { kind: 'cancelled', message: trimmed || '已被工作台取消' };
  }
  if (/执行超时|timed?\s*out/i.test(trimmed)) {
    return { kind: 'timeout', message: trimmed };
  }
  if (/hydrogen|flash|Neon 锁定策略/i.test(trimmed)) {
    return { kind: 'model_policy', message: trimmed };
  }
  if (/not authenticated|unauthorized|login|api key|401|未登录|凭据/i.test(trimmed)) {
    return { kind: 'auth', message: `${adapterLabel} 未完成登录或凭据失效：${trimmed.slice(-240)}` };
  }
  if (/rate limit|429|quota|too many requests/i.test(trimmed)) {
    return { kind: 'rate_limit', message: `${adapterLabel} 触发限流：${trimmed.slice(-240)}` };
  }
  if (/ENOENT|not found|未检测到|不可用/i.test(trimmed)) {
    return { kind: 'missing_binary', message: trimmed };
  }
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network/i.test(trimmed)) {
    return { kind: 'network', message: `${adapterLabel} 网络请求失败：${trimmed.slice(-240)}` };
  }
  return { kind: 'exit_error', message: trimmed || `${adapterLabel} 执行失败` };
}

const AGY_MODELS_SUCCESS_CACHE_MS = 30 * 60_000;
const AGY_MODELS_FAILURE_COOLDOWN_MS = 5 * 60_000;
const AGY_MODELS_PROBE_TIMEOUT_MS = 25_000;

let cachedAgyModels = { at: 0, failedAt: 0, items: [] };
let inflightAgyModelsProbe = null;

export function resetAgyModelsProbeCache() {
  cachedAgyModels = { at: 0, failedAt: 0, items: [] };
  inflightAgyModelsProbe = null;
}

export async function probeAgyModels(opts = {}) {
  const stamp = () => opts.now ?? Date.now();
  const now = stamp();
  const successTtl = opts.successCacheMs ?? AGY_MODELS_SUCCESS_CACHE_MS;
  const failureTtl = opts.failureCooldownMs ?? AGY_MODELS_FAILURE_COOLDOWN_MS;
  if (cachedAgyModels.items.length && now - cachedAgyModels.at < successTtl) {
    return cachedAgyModels.items;
  }
  if (cachedAgyModels.failedAt && now - cachedAgyModels.failedAt < failureTtl) {
    return cachedAgyModels.items;
  }
  if (inflightAgyModelsProbe) return inflightAgyModelsProbe;

  const runner = opts.runSubprocessImpl ?? runSubprocess;
  const resolveExe = opts.resolveExecutableImpl ?? resolveExecutable;

  inflightAgyModelsProbe = (async () => {
    const agyExe = await resolveExe('agy');
    if (!agyExe) {
      cachedAgyModels = { ...cachedAgyModels, failedAt: stamp() };
      return cachedAgyModels.items;
    }
    try {
      const res = await runner({
        exe: agyExe,
        args: ['models'],
        cwd: os.homedir(),
        extraEnv: { XIANSUO_NO_AUTO_BROWSER: '1' },
        timeoutMs: opts.timeoutMs ?? AGY_MODELS_PROBE_TIMEOUT_MS,
      });
      if (res.code !== 0) {
        cachedAgyModels = { ...cachedAgyModels, failedAt: stamp() };
        return cachedAgyModels.items;
      }
      const rawItems = [];
      for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /^Fetching\b/i.test(line)) continue;
        const parts = line.split(/\t+/);
        const id = (parts[0] || '').trim().slice(0, 120);
        if (!id || /\s/.test(id)) continue;
        const label = (parts[1] || id).trim().slice(0, 160);
        rawItems.push({ id, label });
      }
      const parsed = filterSafeAgyModels(rawItems);
      if (parsed.length) {
        cachedAgyModels = { at: stamp(), failedAt: 0, items: parsed };
      } else {
        cachedAgyModels = { ...cachedAgyModels, failedAt: stamp() };
      }
      return cachedAgyModels.items;
    } catch {
      cachedAgyModels = { ...cachedAgyModels, failedAt: stamp() };
      return cachedAgyModels.items;
    }
  })().finally(() => {
    inflightAgyModelsProbe = null;
  });

  return inflightAgyModelsProbe;
}

export async function detectAdapters(localCfg = {}) {
  const configured = localCfg.agents && typeof localCfg.agents === 'object' ? localCfg.agents : {};
  const found = new Map();

  // 0. Antigravity App 可见会话（官方 Sidecar + agentapi，不抽凭据、不反代）
  const agentapiExe = await resolveExecutable('agentapi');
  const sidecarActive = inAntigravitySidecar();
  const agyModels = await probeAgyModels();
  if (sidecarActive && agentapiExe) {
    found.set('agy-app', {
      id: 'agy-app',
      label: 'Antigravity App（可见会话）',
      kind: 'agent',
      available: true,
      status: 'available',
      detail: '官方 Sidecar + agentapi（可拉起可见会话与原会话续跑）',
      loginHint: '',
      version: '',
      supportsResume: true,
      models: agyModels,
      runner: { type: 'agy_app', exe: agentapiExe },
    });
  } else if (agentapiExe) {
    found.set('agy-app', {
      id: 'agy-app',
      label: 'Antigravity App（可见会话）',
      kind: 'agent',
      available: false,
      status: 'offline',
      detail: '已检测到 agentapi，需在 Antigravity 官方 Sidecar 模式下运行才可拉起可见会话',
      loginHint: '运行 node scripts/xiansuo-bridge.mjs setup-sidecar --enable',
      version: '',
      supportsResume: true,
      models: agyModels,
      runner: null,
    });
  } else {
    found.set('agy-app', {
      id: 'agy-app',
      label: 'Antigravity App（可见会话）',
      kind: 'agent',
      available: false,
      status: 'missing',
      detail: '未检测到 Antigravity App / agentapi',
      loginHint: '安装 Antigravity App 后运行 node scripts/xiansuo-bridge.mjs setup-sidecar --enable',
      version: '',
      supportsResume: true,
      models: agyModels,
      runner: null,
    });
  }

  // 1. DeepSeek：优先读本地 config.json 自定义配置，其次 dsh CLI，其次环境变量直连
  const dsCfg = configured['deepseek'];
  if (dsCfg && Array.isArray(dsCfg.command) && dsCfg.command.length) {
    const exe = await resolveExecutable(String(dsCfg.command[0]));
    found.set('deepseek', {
      id: 'deepseek',
      label: String(dsCfg.label || 'DeepSeek（本机配置）'),
      kind: 'agent',
      available: !!exe,
      status: exe ? 'available' : 'missing',
      detail: exe ? `自定义入口：${path.basename(exe)}` : `未找到可执行文件：${dsCfg.command[0]}`,
      loginHint: exe ? '' : '检查 ~/.xiansuo-bridge/config.json 中的 agents.deepseek.command',
      version: '',
      supportsResume: false,
      runner: exe ? { type: 'command', command: [exe, ...dsCfg.command.slice(1).map(String)], env: dsCfg.env, cwd: dsCfg.cwd } : null,
    });
  } else {
    const dshExe = await resolveExecutable('dsh');
    const apiKey = process.env['DEEPSEEK_API_KEY'] || process.env['LLM_API_KEY'] || '';
    if (dshExe) {
      found.set('deepseek', {
        id: 'deepseek',
        label: 'DeepSeek（dsh）',
        kind: 'agent',
        available: true,
        status: 'available',
        detail: `已检测到 ${dshExe}`,
        loginHint: '',
        version: '',
        supportsResume: false,
        runner: { type: 'dsh', exe: dshExe },
      });
    } else if (apiKey) {
      found.set('deepseek', {
        id: 'deepseek',
        label: 'DeepSeek（本机直连）',
        kind: 'agent',
        available: true,
        status: 'available',
        detail: `已配置 ${process.env['DEEPSEEK_MODEL'] || process.env['LLM_MODEL'] || 'deepseek-chat'}`,
        loginHint: '',
        version: '',
        supportsResume: false,
        runner: { type: 'deepseek_http' },
      });
    } else {
      found.set('deepseek', {
        id: 'deepseek',
        label: 'DeepSeek（自动化）',
        kind: 'agent',
        available: false,
        status: 'missing',
        detail: '未检测到 dsh、DEEPSEEK_API_KEY 或 config.json agents.deepseek',
        loginHint: '安装 dsh 或在启动环境中设置 DEEPSEEK_API_KEY',
        version: '',
        supportsResume: false,
        runner: null,
      });
    }
  }

  // 2. 主流本机 Agent CLI（claude / codex / cursor / opencode / gemini / kimi / grok / hermes / agy）
  const builtinCli = [
    {
      id: 'claude',
      bin: 'claude',
      label: 'Claude Code',
      supportsResume: false,
      loginHint: '在目标设备终端运行 claude login 完成授权',
      args: (p) => ['-p', p, '--output-format', 'text'],
    },
    {
      id: 'codex',
      bin: 'codex',
      label: 'Codex',
      supportsResume: false,
      loginHint: '在目标设备终端运行 codex login 或配置 OPENAI_API_KEY',
      args: (p) => ['exec', '--skip-git-repo-check', p],
    },
    {
      id: 'cursor',
      bin: 'cursor-agent',
      label: 'Cursor Agent',
      supportsResume: false,
      loginHint: '在目标设备安装并登录 cursor-agent CLI',
      args: (p, job) => [
        ...(job?.model ? ['--model', String(job.model)] : []),
        '-p',
        p,
        '--output-format',
        'text',
      ],
    },
    {
      id: 'opencode',
      bin: 'opencode',
      label: 'OpenCode',
      supportsResume: false,
      loginHint: '在目标设备安装并配置 opencode CLI',
      args: (p, job) => [...(job?.model ? ['-m', String(job.model)] : []), 'run', p],
    },
    {
      id: 'gemini',
      bin: 'gemini',
      label: 'Gemini CLI',
      supportsResume: false,
      loginHint: '在目标设备登录 gemini CLI',
      args: (p, job) => {
        const model = job?.model ? assertNeonModelAllowed(job.model) : '';
        return [...(model ? ['-m', model] : []), '-p', p];
      },
    },
    {
      id: 'kimi',
      bin: 'kimi',
      label: 'Kimi CLI',
      supportsResume: true,
      loginHint: '在目标设备终端运行 kimi login 完成授权',
      args: (p, job) => [
        ...(job?.resumeConversationId ? ['-S', String(job.resumeConversationId)] : []),
        ...(job?.model ? ['-m', String(job.model)] : []),
        '-p',
        p,
      ],
    },
    {
      id: 'grok',
      bin: 'grok',
      label: 'Grok CLI',
      supportsResume: true,
      loginHint: '在目标设备终端运行 grok login 完成授权',
      args: (p, job) => [
        ...(job?.resumeConversationId ? ['-r', String(job.resumeConversationId)] : []),
        ...(job?.model ? ['-m', String(job.model)] : []),
        '-p',
        p,
      ],
    },
    {
      id: 'hermes',
      bin: 'hermes',
      label: 'Hermes',
      supportsResume: false,
      loginHint: '在目标设备检查 hermes CLI 登录配置',
      args: (p) => ['chat', '-Q', '-q', p],
    },
    {
      id: 'agy',
      bin: 'agy',
      label: 'Antigravity CLI',
      supportsResume: true,
      loginHint: '在目标设备运行 agy 登录授权',
      args: (p, job) => {
        const model = assertNeonModelAllowed(job?.model || '', DEFAULT_NEON_MODEL);
        return [
          ...(job?.resumeConversationId ? ['--conversation', job.resumeConversationId] : []),
          '--model',
          model,
          '-p',
          p,
          '--output-format',
          'text',
        ];
      },
    },
  ];
  for (const item of builtinCli) {
    const custom = configured[item.id];
    if (custom && Array.isArray(custom.command) && custom.command.length) {
      const exe = await resolveExecutable(String(custom.command[0]));
      found.set(item.id, {
        id: item.id,
        label: String(custom.label || item.label),
        kind: 'agent',
        available: !!exe,
        status: exe ? 'available' : 'missing',
        detail: exe ? `自定义入口：${path.basename(exe)}` : `未找到 ${custom.command[0]}`,
        loginHint: exe ? '' : item.loginHint,
        version: '',
        supportsResume: item.supportsResume,
        runner: exe ? { type: 'command', command: [exe, ...custom.command.slice(1).map(String)], env: custom.env, cwd: custom.cwd } : null,
      });
      continue;
    }
    const exe = await resolveExecutable(item.bin);
    found.set(item.id, {
      id: item.id,
      label: item.label,
      kind: 'agent',
      available: !!exe,
      status: exe ? 'available' : 'missing',
      detail: exe ? path.basename(exe) : `未检测到 ${item.bin}`,
      loginHint: item.loginHint,
      version: '',
      supportsResume: item.supportsResume,
      ...(item.id === 'agy' ? { models: agyModels } : {}),
      runner: exe ? { type: 'cli', exe, buildArgs: item.args } : null,
    });
  }

  // 3. 软件操作录屏（ffmpeg）
  const ffmpegExe = await resolveExecutable('ffmpeg');
  found.set('screen-record', {
    id: 'screen-record',
    label: '软件操作录屏（ffmpeg）',
    kind: 'recorder',
    available: !!ffmpegExe,
    status: ffmpegExe ? 'available' : 'missing',
    detail: ffmpegExe ? `${process.platform === 'win32' ? 'gdigrab' : 'avfoundation'} 桌面录屏` : '未安装 ffmpeg',
    loginHint: ffmpegExe ? '' : '安装 ffmpeg 并加入 PATH（macOS 首次录屏需授予终端屏幕录制权限）',
    version: '',
    supportsResume: false,
    runner: ffmpegExe ? { type: 'ffmpeg', exe: ffmpegExe } : null,
  });

  // 4. 其他用户在 config.json 显式注册的本机自定义脚本适配器
  for (const [id, spec] of Object.entries(configured)) {
    if (found.has(id) || !spec || typeof spec !== 'object' || !Array.isArray(spec.command) || !spec.command.length) continue;
    const exe = await resolveExecutable(String(spec.command[0]));
    found.set(id, {
      id,
      label: String(spec.label || id),
      kind: spec.kind === 'recorder' ? 'recorder' : 'script',
      available: !!exe,
      status: exe ? 'available' : 'missing',
      detail: exe ? `自定义：${path.basename(exe)}` : `未找到 ${spec.command[0]}`,
      loginHint: '',
      version: '',
      supportsResume: false,
      runner: exe ? { type: 'command', command: [exe, ...spec.command.slice(1).map(String)], env: spec.env, cwd: spec.cwd } : null,
    });
  }

  const publicAgents = [...found.values()].map(
    ({ id, label, kind, available, status, detail, loginHint, version, supportsResume, models }) => ({
      id,
      label,
      kind,
      available,
      status,
      detail,
      loginHint,
      version,
      supportsResume,
      ...(Array.isArray(models) && models.length ? { models } : {}),
    }),
  );
  return { map: found, publicAgents };
}

export async function prepareWorktree(baseDir, job, homeDir, onLog) {
  const safeBaseDir = validateBridgeCwd(baseDir);
  const gitExe = await resolveExecutable('git');
  if (!gitExe) return { cwd: safeBaseDir, note: '未检测到 git，回退直接目录执行' };
  const top = await runSubprocess({
    exe: gitExe,
    args: ['-C', safeBaseDir, 'rev-parse', '--show-toplevel'],
    cwd: safeBaseDir,
    timeoutMs: 10_000,
  }).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  const rawGitRoot = top.code === 0 ? top.stdout.trim() : '';
  if (!rawGitRoot) return { cwd: safeBaseDir, note: '所选目录不是 Git 仓库，直接在该目录执行' };
  const gitRoot = validateBridgeCwd(rawGitRoot);

  const safeAgent = job.agentId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'agent';
  const shortId = job.id.slice(0, 8);
  const branch = `xiansuo-agent/${safeAgent}/${shortId}`;
  const wtDir = validateBridgeCwd(path.join(homeDir, 'worktrees', `${safeAgent}-${shortId}`), {
    allowedRoots: [os.homedir(), homeDir],
  });
  await mkdir(path.dirname(wtDir), { recursive: true });
  onLog?.(`正在创建隔离 Worktree 分支 ${branch}…`);
  const add = await runSubprocess({
    exe: gitExe,
    args: ['-C', gitRoot, 'worktree', 'add', '-b', branch, wtDir, 'HEAD'],
    cwd: gitRoot,
    timeoutMs: 30_000,
  });
  if (add.code !== 0) {
    return { cwd: safeBaseDir, note: `创建 Worktree 失败（${add.stderr.trim().slice(0, 120)}），回退原目录执行` };
  }
  return { cwd: wtDir, branch, gitRoot, note: `已在独立分支 ${branch} 的隔离工作区执行（${wtDir}）` };
}

async function resolveMacScreenIndex(ffmpegExe) {
  const res = await runSubprocess({
    exe: ffmpegExe,
    args: ['-f', 'avfoundation', '-list_devices', 'true', '-i', ''],
    cwd: os.homedir(),
    timeoutMs: 10_000,
  }).catch((e) => ({ stderr: String(e?.message || ''), stdout: '', code: 1 }));
  const text = `${res.stderr}\n${res.stdout}`;
  const m0 = /\[(\d+)\]\s+Capture screen 0/.exec(text) || /\[(\d+)\]\s+Capture screen/.exec(text);
  return m0?.[1] ?? '1';
}

export async function runScreenRecorder({ ffmpegExe, job, homeDir, signal, onLog }) {
  const sec = Math.min(300, Math.max(5, Number(job.recordSeconds || 15)));
  const recDir = path.join(homeDir, 'recordings');
  await mkdir(recDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const videoPath = path.join(recDir, `${stamp}-${job.id.slice(0, 8)}.mp4`);
  const thumbPath = path.join(recDir, `${stamp}-${job.id.slice(0, 8)}.jpg`);

  onLog(`准备录制屏幕 ${sec} 秒…`);
  let recArgs;
  if (process.platform === 'win32') {
    recArgs = ['-y', '-f', 'gdigrab', '-framerate', '15', '-t', String(sec), '-i', 'desktop', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-vf', "scale='min(1280,iw)':-2", videoPath];
  } else if (process.platform === 'darwin') {
    const idx = await resolveMacScreenIndex(ffmpegExe);
    recArgs = ['-y', '-f', 'avfoundation', '-framerate', '15', '-capture_cursor', '1', '-t', String(sec), '-i', `${idx}:none`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-vf', "scale='min(1280,iw)':-2", videoPath];
  } else {
    const display = process.env['DISPLAY'] || ':0.0';
    recArgs = ['-y', '-f', 'x11grab', '-framerate', '15', '-t', String(sec), '-i', display, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', videoPath];
  }

  const recRes = await runSubprocess({
    exe: ffmpegExe,
    args: recArgs,
    cwd: recDir,
    allowedRoots: [os.homedir(), homeDir],
    timeoutMs: (sec + 30) * 1000,
    signal,
    onOutput: (line) => {
      if (line.includes('frame=') || line.includes('time=')) onLog(`录制中：${line.slice(0, 80)}`);
    },
  });
  if (recRes.code !== 0) {
    throw new Error(`ffmpeg 录屏退出码 ${recRes.code}：${recRes.stderr.split('\n').slice(-4).join(' ').trim()}`);
  }

  const st = await stat(videoPath);
  const mb = (st.size / (1024 * 1024)).toFixed(2);
  onLog(`录制完成（${mb} MB），正在抽取预览帧…`);

  let previewImage;
  const thumbSs = sec >= 2 ? '1' : '0';
  const thumbRes = await runSubprocess({
    exe: ffmpegExe,
    args: ['-y', '-ss', thumbSs, '-i', videoPath, '-vframes', '1', '-vf', 'scale=640:-2', '-q:v', '7', thumbPath],
    cwd: recDir,
    allowedRoots: [os.homedir(), homeDir],
    timeoutMs: 15_000,
    signal,
  }).catch(() => ({ code: 1 }));

  if (thumbRes.code === 0) {
    const buf = await readFile(thumbPath).catch(() => null);
    if (buf && buf.length <= MAX_PREVIEW_BYTES) {
      previewImage = {
        name: path.basename(thumbPath),
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
      };
    }
  }

  const body = [
    '已完成桌面操作视频录制。',
    `- 设备：${os.hostname()}（${process.platform}）`,
    `- 时长：${sec} 秒`,
    `- 文件大小：${mb} MB`,
    `- 本地视频路径：${videoPath}`,
    job.prompt ? `- 录制说明：${job.prompt}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    title: `${job.stepTitle || '软件操作录屏'}（${sec}s）`,
    summary: `已录制 ${sec}s 操作视频（${mb} MB）：${path.basename(videoPath)}`,
    items: [{ title: `操作录屏 ${path.basename(videoPath)}`, body }],
    artifacts: [{ kind: 'video', name: path.basename(videoPath), localPath: videoPath, bytes: st.size, durationSec: sec }],
    ...(previewImage ? { previewImage } : {}),
  };
}

export async function runAgyAppSidecar({ exe, job, prompt, signal, onLog, deliveryTarget = null }) {
  const safeCwd = validateBridgeCwd(job.cwd || os.homedir());
  const rawResume = String(job.resumeConversationId || '').trim();
  // 防御历史脏数据把 taskId 误写为 conversationId
  let resumeId = rawResume && rawResume !== job.taskId && rawResume !== job.id ? rawResume : '';
  const originalResumeId = resumeId;
  let rotatedFromConversationId = '';
  let isResume = Boolean(resumeId);
  const model = assertNeonModelAllowed(job.model || '', DEFAULT_NEON_MODEL);
  const title = `[线索AI] ${(job.stepTitle || job.taskTitle || '跨设备执行').slice(0, 60)}`;

  onLog(isResume ? `正在向原 Antigravity 会话 ${resumeId.slice(0, 8)} 续发指令…` : '正在 Antigravity App 拉起新可见会话…');
  let res = await runSubprocess({
    exe,
    args: buildAgyAppArgs({ resumeConversationId: resumeId, model, title, prompt }),
    cwd: safeCwd,
    timeoutMs: 30_000,
    signal,
  });

  // 若续发旧会话失败（会话已删除/失效/不兼容），自动降级拉起一条新可见会话（保持同模型，绝不降级模型）
  if (res.code !== 0 && isResume) {
    const errText = `${res.stderr || ''}\n${res.stdout || ''}`;
    onLog(`原会话 ${resumeId.slice(0, 8)} 无法续发（${errText.trim().slice(0, 120)}），改为拉起新可见会话…`);
    rotatedFromConversationId = originalResumeId;
    resumeId = '';
    isResume = false;
    res = await runSubprocess({
      exe,
      args: buildAgyAppArgs({ resumeConversationId: '', model, title, prompt }),
      cwd: safeCwd,
      timeoutMs: 30_000,
      signal,
    });
  }

  if (res.code !== 0) {
    throw new Error(`agentapi 退出码 ${res.code}：${(res.stderr || res.stdout).slice(-400)}`);
  }
  const parsedId = extractAgyConversationId(res.stdout, [job.taskId, job.id, job.deviceId]);
  const conversationId = resumeId || parsedId || '';

  const isTakeoverMcp =
    job.kind === 'task_understand' ||
    job.kind === 'task_step' ||
    job.kind === 'task_revise' ||
    job.kind === 'chat_turn';
  if (isTakeoverMcp) {
    const channelHint = deliveryTarget?.channel === 'bridge_cli' ? '完成后自动回传来源工作台' : '等待经 MCP 自动回传';
    return {
      mcpAsync: true,
      conversationId,
      ...(rotatedFromConversationId ? { rotatedFromConversationId } : {}),
      progress: conversationId
        ? `已在 Antigravity App ${isResume ? '续发' : rotatedFromConversationId ? '自动换新并拉起' : '拉起'}可见会话（${conversationId.slice(0, 8)}），${channelHint}…`
        : `已在 Antigravity App 拉起可见会话，${channelHint}…`,
    };
  }

  return {
    title: `Antigravity App 可见会话${isResume ? '续跑' : '已拉起'}`,
    summary: conversationId ? `已在 Antigravity App 拉起可见会话 ${conversationId}` : 'agentapi 已返回成功',
    items: [{ title: 'Antigravity App 可见会话', body: `会话 ID：${conversationId || '(未匹配 UUID)'}\n\n${res.stdout.trim()}` }],
    artifacts: [],
    conversationId,
    ...(rotatedFromConversationId ? { rotatedFromConversationId } : {}),
  };
}

export async function runDeepSeekHttp(prompt, signal) {
  const apiKey = process.env['DEEPSEEK_API_KEY'] || process.env['LLM_API_KEY'];
  const baseUrl = (process.env['DEEPSEEK_BASE_URL'] || process.env['LLM_BASE_URL'] || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const model = process.env['DEEPSEEK_MODEL'] || process.env['LLM_MODEL'] || 'deepseek-chat';
  if (!apiKey) throw new Error('本机未配置 DEEPSEEK_API_KEY / LLM_API_KEY');
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_SAFETY_INSTRUCTIONS },
        { role: 'user', content: prompt },
      ],
    }),
    signal,
  });
  if (!res.ok) throw new Error(`DeepSeek 接口返回 HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('DeepSeek 未返回正文');
  return text;
}

export async function executeAdapterJob({ adapter, adaptersMap, job, context, homeDir, defaultCwd, signal, onLog, deliveryTarget = null }) {
  const runner = adapter.runner;
  if (!runner) throw new Error(`适配器「${adapter.label}」在本机不可用：${adapter.detail}`);

  if (runner.type === 'ffmpeg') {
    return runScreenRecorder({ ffmpegExe: runner.exe, job, homeDir, signal, onLog });
  }

  const jobsDir = path.join(homeDir, 'jobs');
  let keepStagedForMcpAsync = false;
  const taskFile = await writeJobContextFile(jobsDir, job.id, job, context);
  const imagePaths = await stageContextImages(context, jobsDir, job.id);

  try {
    if (job.kind === 'l3_json') {
      const agyCli = adaptersMap?.get('agy')?.runner;
      if (agyCli && agyCli.type === 'cli') {
        const safeL3Cwd = validateBridgeCwd(job.cwd || defaultCwd || os.homedir());
        const l3Ctx = resolveL3Context(job, context);
        const requestedModel = assertNeonModelAllowed(job.model || '', DEFAULT_NEON_MODEL);
        const prompt = buildStepPrompt(job, l3Ctx, taskFile);
        const args = ['--disable-slash-commands', '--model', requestedModel];
        if (l3Ctx?.schema && typeof l3Ctx.schema === 'object') {
          const schemaFile = await writeSchemaFile(jobsDir, job.id, l3Ctx.schema);
          args.push('--json-schema', schemaFile);
        }
        args.push('--print-timeout', '40s', '-p', prompt, '--output-format', 'text');
        onLog(`正在使用 Antigravity (${requestedModel || DEFAULT_NEON_MODEL}) 执行结构化分析…`);
        const res = await runSubprocess({
          exe: agyCli.exe,
          args,
          cwd: safeL3Cwd,
          timeoutMs: 45_000,
          signal,
          onOutput: onLog,
        });
        if (res.code !== 0) {
          const errInfo = classifyAdapterError(res, 'agy L3');
          throw new Error(`agy L3 退出码 ${res.code}（${errInfo.kind}）：${(res.stderr || res.stdout).slice(-300)}`);
        }
        const body = (res.stdout || '').trim();
        if (!body) throw new Error('Antigravity L3 返回内容为空');
        return {
          title: job.stepTitle || 'L3 结构化分析',
          summary: body.slice(0, 200),
          items: [{ title: job.stepTitle || 'L3 JSON', body: body.slice(0, MAX_OUTPUT_CHARS) }],
          artifacts: [],
        };
      }
      throw new Error('本机未检测到 agy CLI，无法无感运行 L3 结构化分析');
    }

    if (runner.type === 'agy_app') {
      if (job.cwd) validateBridgeCwd(job.cwd);
      const mcpAsync =
        job.kind === 'task_understand' ||
        job.kind === 'task_step' ||
        job.kind === 'task_revise' ||
        job.kind === 'chat_turn';
      const prompt = buildStepPrompt(job, context, taskFile, { mcpAsync, imagePaths, deliveryTarget });
      const result = await runAgyAppSidecar({ exe: runner.exe, job, prompt, signal, onLog, deliveryTarget });
      if (result?.mcpAsync) keepStagedForMcpAsync = true;
      return result;
    }

    let cwd = validateBridgeCwd(job.cwd || runner.cwd || defaultCwd || os.homedir());
    let worktreeNote = '';
    const extraArtifacts = [];
    let allowedRootsForRun;
    if (job.cwdMode === 'worktree' && (await isDirectory(cwd))) {
      const wt = await prepareWorktree(cwd, job, homeDir, onLog);
      cwd = wt.cwd;
      worktreeNote = wt.note;
      if (wt.branch) {
        allowedRootsForRun = [os.homedir(), homeDir];
        extraArtifacts.push({ kind: 'file', name: `worktree:${wt.branch}`, localPath: wt.cwd });
      }
    }

    const prompt = buildStepPrompt(job, context, taskFile);
    onLog(`正在唤醒 ${adapter.label} 执行…`);

    let outputText = '';
    try {
      if (runner.type === 'deepseek_http') {
        outputText = await runDeepSeekHttp(prompt, signal);
      } else if (runner.type === 'dsh') {
        const res = await runSubprocess({
          exe: runner.exe,
          args: ['headless', prompt],
          cwd,
          allowedRoots: allowedRootsForRun,
          timeoutMs: DEFAULT_TIMEOUT_MS,
          signal,
          onOutput: onLog,
        });
        if (res.code !== 0) throw new Error(`dsh 退出码 ${res.code}：${res.stderr.slice(-400)}`);
        outputText = parseStdoutOrJsonl(res.stdout) || res.stderr.trim();
      } else if (runner.type === 'cli') {
        const res = await runSubprocess({
          exe: runner.exe,
          args: runner.buildArgs(prompt, job),
          cwd,
          allowedRoots: allowedRootsForRun,
          timeoutMs: DEFAULT_TIMEOUT_MS,
          signal,
          onOutput: onLog,
        });
        if (res.code !== 0) throw new Error(`${adapter.label} 退出码 ${res.code}：${(res.stderr || res.stdout).slice(-400)}`);
        outputText = parseStdoutOrJsonl(res.stdout) || res.stderr.trim();
      } else if (runner.type === 'command') {
        const [exe, ...rawArgs] = runner.command;
        const args = rawArgs.map((a) => a.replaceAll('{prompt}', prompt).replaceAll('{cwd}', cwd).replaceAll('{taskFile}', taskFile));
        const res = await runSubprocess({
          exe,
          args,
          cwd,
          allowedRoots: allowedRootsForRun,
          extraEnv: runner.env,
          timeoutMs: DEFAULT_TIMEOUT_MS,
          signal,
          onOutput: onLog,
        });
        if (res.code !== 0) throw new Error(`命令退出码 ${res.code}：${(res.stderr || res.stdout).slice(-400)}`);
        outputText = parseStdoutOrJsonl(res.stdout) || res.stderr.trim();
      }
    } catch (err) {
      const info = classifyAdapterError(err, adapter.label);
      throw new Error(info.message);
    }

    const body = worktreeNote ? `[${worktreeNote}]\n\n${outputText || '已完成执行（无标准输出）'}` : outputText || '已完成执行（无标准输出）';
    const trimmed = body.slice(0, MAX_OUTPUT_CHARS);
    return {
      title: `${job.stepTitle || adapter.label}（${os.hostname()}）`,
      summary: trimmed.split(/\r?\n/).find((l) => l.trim())?.slice(0, 200) || `${adapter.label} 已完成`,
      items: [{ title: `${adapter.label} 执行结果`, body: trimmed }],
      artifacts: extraArtifacts,
    };
  } finally {
    if (!keepStagedForMcpAsync) {
      await cleanupJobArtifacts(jobsDir, job.id).catch(() => undefined);
    }
  }
}
