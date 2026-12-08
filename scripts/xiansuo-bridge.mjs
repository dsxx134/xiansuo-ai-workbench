#!/usr/bin/env node
// 线索 AI 工作台 · 跨设备 CLI 桥（零第三方依赖，macOS / Windows / Linux 通用）
// 设备端主动出站 HTTPS 长轮询工作台域名，绝不在本地开放公网端口，仅运行本机允许列表里的 Agent 与录屏适配器。
import { spawn } from 'node:child_process';
import { constants as fsConst } from 'node:fs';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_HOME = path.join(os.homedir(), '.xiansuo-bridge');
const HEARTBEAT_MS = 15_000;
const POLL_WAIT_SEC = 20;
const PROGRESS_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_CHARS = 50_000;
const MAX_PREVIEW_BYTES = 75_000; // base64 后约 100KB，小于服务端 ITEM_IMAGE_MAX_URL(110_000)

function parseCliArgs(argv) {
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

function extraSearchDirs() {
  const home = os.homedir();
  const dirs = [];
  if (process.platform === 'win32') {
    if (process.env['APPDATA']) dirs.push(path.join(process.env['APPDATA'], 'npm'));
    if (process.env['LOCALAPPDATA']) dirs.push(path.join(process.env['LOCALAPPDATA'], 'Programs', 'nodejs'));
    dirs.push(path.join(home, '.local', 'bin'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin'));
  }
  return [...new Set([...(process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean), ...dirs])];
}

async function isExecutableFile(p) {
  try {
    const st = await stat(p);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') await access(p, fsConst.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveExecutable(name) {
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

async function readLocalConfig(configPath) {
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function detectAdapters(localCfg) {
  const configured = localCfg.agents && typeof localCfg.agents === 'object' ? localCfg.agents : {};
  const found = new Map();

  // 1. DeepSeek：优先读本地 config.json 自定义配置，其次 dsh CLI，其次环境变量直连
  const dsCfg = configured['deepseek'];
  if (dsCfg && Array.isArray(dsCfg.command) && dsCfg.command.length) {
    const exe = await resolveExecutable(String(dsCfg.command[0]));
    found.set('deepseek', {
      id: 'deepseek',
      label: String(dsCfg.label || 'DeepSeek（本机配置）'),
      kind: 'agent',
      available: !!exe,
      detail: exe ? `自定义入口：${path.basename(exe)}` : `未找到可执行文件：${dsCfg.command[0]}`,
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
        detail: `已检测到 ${dshExe}`,
        runner: { type: 'dsh', exe: dshExe },
      });
    } else if (apiKey) {
      found.set('deepseek', {
        id: 'deepseek',
        label: 'DeepSeek（本机直连）',
        kind: 'agent',
        available: true,
        detail: `已配置 ${process.env['DEEPSEEK_MODEL'] || process.env['LLM_MODEL'] || 'deepseek-chat'}`,
        runner: { type: 'deepseek_http' },
      });
    } else {
      found.set('deepseek', {
        id: 'deepseek',
        label: 'DeepSeek（自动化）',
        kind: 'agent',
        available: false,
        detail: '未检测到 dsh、DEEPSEEK_API_KEY 或 config.json agents.deepseek',
        runner: null,
      });
    }
  }

  // 2. Claude Code / Codex / Hermes / Antigravity CLI
  const builtinCli = [
    { id: 'claude', bin: 'claude', label: 'Claude Code', args: (p) => ['-p', p, '--output-format', 'text'] },
    { id: 'codex', bin: 'codex', label: 'Codex', args: (p) => ['exec', '--skip-git-repo-check', p] },
    { id: 'hermes', bin: 'hermes', label: 'Hermes', args: (p) => ['chat', '-Q', '-q', p] },
    { id: 'agy', bin: 'agy', label: 'Antigravity CLI', args: (p) => ['-p', p, '--output-format', 'text'] },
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
        detail: exe ? `自定义入口：${path.basename(exe)}` : `未找到 ${custom.command[0]}`,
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
      detail: exe ? path.basename(exe) : `未检测到 ${item.bin}`,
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
    detail: ffmpegExe ? `${process.platform === 'win32' ? 'gdigrab' : 'avfoundation'} 桌面录屏` : '未安装 ffmpeg',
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
      detail: exe ? `自定义：${path.basename(exe)}` : `未找到 ${spec.command[0]}`,
      runner: exe ? { type: 'command', command: [exe, ...spec.command.slice(1).map(String)], env: spec.env, cwd: spec.cwd } : null,
    });
  }

  const publicAgents = [...found.values()].map(({ id, label, kind, available, detail }) => ({ id, label, kind, available, detail }));
  return { map: found, publicAgents };
}

function buildSpawnSpec(exe, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
    return {
      bin: process.env['ComSpec'] || 'cmd.exe',
      argv: ['/d', '/s', '/c', exe, ...args],
    };
  }
  return { bin: exe, argv: args };
}

function runSubprocess({ exe, args, cwd, extraEnv, timeoutMs, signal, onOutput }) {
  return new Promise((resolve, reject) => {
    const { bin, argv } = buildSpawnSpec(exe, args);
    const child = spawn(bin, argv, {
      cwd: cwd || os.homedir(),
      shell: false,
      windowsHide: true,
      env: { ...process.env, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}), NO_COLOR: '1' },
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

function buildStepPrompt(job, context, taskFile) {
  if (job.kind === 'probe' || !context) return job.prompt || '请执行本机检查任务并给出结果摘要。';
  const s = context.step || {};
  const mats = Array.isArray(context.materials)
    ? context.materials.map((m, i) => `${i + 1}. [${m.kind}] ${m.title}\n${String(m.content || '').slice(0, 1500)}`).join('\n\n')
    : '';
  const prev = Array.isArray(context.previous_outputs)
    ? context.previous_outputs.map((p) => `- ${p.title}: ${String(p.content || '').slice(0, 1200)}`).join('\n')
    : '';
  const sups = context.supplements?.current?.length ? context.supplements.current.join('\n') : '';
  return [
    `你正在执行线索 AI 工作台派发的跨设备任务步骤。`,
    `【任务】${job.taskTitle}`,
    `【目标】${context.goal || context.request || ''}`,
    `【当前步骤】${s.title || job.stepTitle}`,
    s.detail ? `【步骤要求】${s.detail}` : '',
    job.prompt ? `【机主本次补充指令】${job.prompt}` : '',
    sups ? `【本步已有补充】\n${sups}` : '',
    context.skill ? `【必须遵守的 Skill：${context.skill.title}】\n${String(context.skill.text || '').slice(0, 4000)}` : '',
    prev ? `【前面已完成步骤产出】\n${prev}` : '',
    mats ? `【参考资料】\n${mats}` : '',
    `【完整任务上下文文件】${taskFile}`,
    `请直接给出清晰、可交付的执行结果正文（不要空话；如果有实际写入或变更的文件路径，请写明）。`,
  ]
    .filter(Boolean)
    .join('\n\n');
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

async function runScreenRecorder({ ffmpegExe, job, homeDir, signal, onLog }) {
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

  // 抽 1 帧缩略图方便工作台和手机端直接查看画面
  let previewImage;
  const thumbSs = sec >= 2 ? '1' : '0';
  const thumbRes = await runSubprocess({
    exe: ffmpegExe,
    args: ['-y', '-ss', thumbSs, '-i', videoPath, '-vframes', '1', '-vf', 'scale=640:-2', '-q:v', '7', thumbPath],
    cwd: recDir,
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
    `已完成桌面操作视频录制。`,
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

async function runDeepSeekHttp(prompt, signal) {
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
        { role: 'system', content: '你是执行在机主本机上的自动化执行助手，请按工作台任务要求直接给出结构化、可落地的结果。' },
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

async function executeAdapterJob({ adapter, job, context, homeDir, defaultCwd, signal, onLog }) {
  const runner = adapter.runner;
  if (!runner) throw new Error(`适配器「${adapter.label}」在本机不可用：${adapter.detail}`);

  if (runner.type === 'ffmpeg') {
    return runScreenRecorder({ ffmpegExe: runner.exe, job, homeDir, signal, onLog });
  }

  const jobsDir = path.join(homeDir, 'jobs');
  await mkdir(jobsDir, { recursive: true });
  const taskFile = path.join(jobsDir, `${job.id}.json`);
  await writeFile(taskFile, JSON.stringify({ job, context }, null, 2), { encoding: 'utf8', mode: 0o600 });

  const cwd = job.cwd || runner.cwd || defaultCwd || os.homedir();
  const prompt = buildStepPrompt(job, context, taskFile);
  onLog(`正在唤醒 ${adapter.label} 执行…`);

  let outputText = '';
  if (runner.type === 'deepseek_http') {
    outputText = await runDeepSeekHttp(prompt, signal);
  } else if (runner.type === 'dsh') {
    const res = await runSubprocess({
      exe: runner.exe,
      args: ['headless', prompt],
      cwd,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
      onOutput: onLog,
    });
    if (res.code !== 0) throw new Error(`dsh 退出码 ${res.code}：${res.stderr.slice(-400)}`);
    outputText = res.stdout.trim() || res.stderr.trim();
  } else if (runner.type === 'cli') {
    const res = await runSubprocess({
      exe: runner.exe,
      args: runner.buildArgs(prompt),
      cwd,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
      onOutput: onLog,
    });
    if (res.code !== 0) throw new Error(`${adapter.label} 退出码 ${res.code}：${(res.stderr || res.stdout).slice(-400)}`);
    outputText = res.stdout.trim() || res.stderr.trim();
  } else if (runner.type === 'command') {
    const [exe, ...rawArgs] = runner.command;
    const args = rawArgs.map((a) => a.replaceAll('{prompt}', prompt).replaceAll('{cwd}', cwd).replaceAll('{taskFile}', taskFile));
    const res = await runSubprocess({
      exe,
      args,
      cwd,
      extraEnv: runner.env,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      signal,
      onOutput: onLog,
    });
    if (res.code !== 0) throw new Error(`命令退出码 ${res.code}：${(res.stderr || res.stdout).slice(-400)}`);
    outputText = res.stdout.trim() || res.stderr.trim();
  }

  const trimmed = (outputText || '已完成执行（无标准输出）').slice(0, MAX_OUTPUT_CHARS);
  return {
    title: `${job.stepTitle || adapter.label}（${os.hostname()}）`,
    summary: trimmed.split(/\r?\n/).find((l) => l.trim())?.slice(0, 200) || `${adapter.label} 已完成`,
    items: [{ title: `${adapter.label} 执行结果`, body: trimmed }],
    artifacts: [],
  };
}

async function apiJson(baseUrl, token, routePath, method = 'GET', body) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${routePath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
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

async function runDoctor(configPath) {
  const cfg = await readLocalConfig(configPath);
  const { publicAgents } = await detectAdapters(cfg);
  console.log(JSON.stringify({ hostname: os.hostname(), platform: `${process.platform}-${os.arch()}`, configPath, agents: publicAgents }, null, 2));
}

async function runDaemon({ baseUrl, token, defaultCwd, homeDir, configPath }) {
  if (!baseUrl || !token) {
    console.error('用法：node scripts/xiansuo-bridge.mjs start --url <工作台地址> --token <设备凭据>');
    process.exit(1);
  }
  await mkdir(homeDir, { recursive: true });
  const cfg = await readLocalConfig(configPath);
  let { map, publicAgents } = await detectAdapters(cfg);
  const platform = `${process.platform}-${os.arch()}`;
  const hostname = os.hostname();
  const activeControllers = new Map();

  console.log(`[bridge] 已启动：${hostname} (${platform}) -> ${baseUrl}`);
  console.log(`[bridge] 可用适配器：${publicAgents.filter((a) => a.available).map((a) => a.id).join(', ') || '无'}`);

  const sendHeartbeat = async () => {
    try {
      const freshCfg = await readLocalConfig(configPath);
      const detected = await detectAdapters(freshCfg);
      map = detected.map;
      publicAgents = detected.publicAgents;
      const r = await apiJson(baseUrl, token, '/api/bridge/heartbeat', 'POST', { platform, hostname, agents: publicAgents });
      if (r.status === 401) {
        console.error('[bridge] 凭据已被工作台断开或登录失效，桥接退出。');
        process.exit(2);
      }
      if (r.ok && Array.isArray(r.json?.cancelJobIds)) {
        for (const jid of r.json.cancelJobIds) activeControllers.get(jid)?.abort();
      }
    } catch (e) {
      console.error('[bridge] 心跳失败：', e instanceof Error ? e.message : String(e));
    }
  };

  await sendHeartbeat();
  const hbTimer = setInterval(() => {
    void sendHeartbeat();
  }, HEARTBEAT_MS);
  hbTimer.unref?.();

  while (true) {
    try {
      const pollRes = await apiJson(baseUrl, token, `/api/bridge/poll?wait=${POLL_WAIT_SEC}`, 'GET');
      if (pollRes.status === 401) {
        console.error('[bridge] 凭据已被撤销或失效，退出。');
        process.exit(2);
      }
      if (!pollRes.ok) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      const { job, context } = pollRes.json || {};
      if (!job) continue;

      console.log(`[bridge] 收到任务 ${job.id} (${job.agentId} · ${job.kind})`);
      const ctrl = new AbortController();
      activeControllers.set(job.id, ctrl);
      const pendingLogs = [];
      let lastProgress = '';
      const flushProgress = async () => {
        if (!pendingLogs.length && !lastProgress) return;
        const line = pendingLogs.shift();
        const r = await apiJson(baseUrl, token, '/api/bridge/progress', 'POST', {
          jobId: job.id,
          ...(lastProgress ? { progress: lastProgress } : {}),
          ...(line ? { logLine: line } : {}),
        }).catch(() => null);
        if (r?.json?.cancelled) ctrl.abort();
      };
      const progTimer = setInterval(() => {
        void flushProgress();
      }, PROGRESS_MS);

      try {
        const adapter = map.get(job.agentId);
        if (!adapter) throw new Error(`未知适配器：${job.agentId}`);
        const payload = await executeAdapterJob({
          adapter,
          job,
          context,
          homeDir,
          defaultCwd,
          signal: ctrl.signal,
          onLog: (line) => {
            lastProgress = line;
            pendingLogs.push(line);
          },
        });
        await flushProgress();
        const doneRes = await apiJson(baseUrl, token, '/api/bridge/complete', 'POST', {
          jobId: job.id,
          ...payload,
        });
        if (!doneRes.ok) throw new Error(doneRes.json?.error || `回传失败 HTTP ${doneRes.status}`);
        console.log(`[bridge] 任务 ${job.id} 已完成并回传`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[bridge] 任务 ${job.id} 失败：`, msg);
        await apiJson(baseUrl, token, '/api/bridge/fail', 'POST', { jobId: job.id, message: msg }).catch(() => undefined);
      } finally {
        clearInterval(progTimer);
        activeControllers.delete(job.id);
      }
    } catch (e) {
      console.error('[bridge] 轮询异常：', e instanceof Error ? e.message : String(e));
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

const { cmd, flags } = parseCliArgs(process.argv.slice(2));
const homeDir = flags['home'] || process.env['XIANSUO_BRIDGE_HOME'] || DEFAULT_HOME;
const configPath = flags['config'] || path.join(homeDir, 'config.json');

if (cmd === 'doctor') {
  await runDoctor(configPath);
} else {
  await runDaemon({
    baseUrl: flags['url'] || process.env['XIANSUO_BRIDGE_URL'] || '',
    token: flags['token'] || process.env['XIANSUO_BRIDGE_TOKEN'] || '',
    defaultCwd: flags['cwd'] || process.cwd(),
    homeDir,
    configPath,
  });
}
