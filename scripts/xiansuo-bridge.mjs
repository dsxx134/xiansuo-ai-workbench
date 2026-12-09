#!/usr/bin/env node
// 线索 AI 工作台 · 跨设备 CLI 桥 v2（零第三方依赖，macOS / Windows / Linux 通用）
// - 设备端主动出站 HTTPS 长轮询工作台域名，绝不在本地开放公网端口。
// - 支持一次性短效安装令牌（register --install-token）换取 0600 本机凭据、Antigravity 官方 Sidecar + agentapi 可见会话（agy-app）、
//   Git Worktree 并行隔离、以及基于允许列表的 DeepSeek / Claude / Codex / Hermes / agy / ffmpeg 录屏执行。
import { spawn } from 'node:child_process';
import { constants as fsConst } from 'node:fs';
import { access, copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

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
  const dirs = [path.join(home, '.gemini', 'antigravity', 'bin')];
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

async function isDirectory(p) {
  try {
    const st = await stat(p);
    return st.isDirectory();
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

async function readJsonSafe(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function inAntigravitySidecar() {
  return Boolean(process.env['ANTIGRAVITY_LS_ADDRESS'] && process.env['ANTIGRAVITY_CSRF_TOKEN']);
}

let cachedAgyModels = { at: 0, items: [] };

async function probeAgyModels() {
  const now = Date.now();
  if (now - cachedAgyModels.at < 10 * 60_000 && cachedAgyModels.items.length) {
    return cachedAgyModels.items;
  }
  const agyExe = await resolveExecutable('agy');
  if (!agyExe) return cachedAgyModels.items;
  try {
    const res = await runSubprocess({
      exe: agyExe,
      args: ['models'],
      cwd: os.homedir(),
      timeoutMs: 8000,
    });
    if (res.code !== 0) return cachedAgyModels.items;
    const parsed = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^Fetching\b/i.test(line)) continue;
      const parts = line.split(/\t+/);
      const id = (parts[0] || '').trim().slice(0, 120);
      if (!id || /\s/.test(id)) continue;
      const label = (parts[1] || id).trim().slice(0, 160);
      parsed.push({ id, label });
    }
    if (parsed.length) {
      cachedAgyModels = { at: now, items: parsed.slice(0, 60) };
    }
    return cachedAgyModels.items;
  } catch {
    return cachedAgyModels.items;
  }
}

async function detectAdapters(localCfg) {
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

  // 2. Claude Code / Codex / Hermes / Antigravity CLI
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
      args: (p, job) => [
        ...(job?.resumeConversationId ? ['--conversation', job.resumeConversationId] : []),
        '-p',
        p,
        '--output-format',
        'text',
      ],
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

  const publicAgents = [...found.values()].map(({ id, label, kind, available, status, detail, loginHint, version, supportsResume, models }) => ({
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
  }));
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

async function stageContextImages(context, jobsDir, jobId) {
  const images = Array.isArray(context?.images) ? context.images : [];
  if (!images.length) return [];
  const saved = [];
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(String(img?.dataUrl || ''));
    if (!m) continue;
    const rawExt = m[1].toLowerCase().replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
    const ext = rawExt || 'png';
    const filePath = path.join(jobsDir, `${jobId}-img-${i + 1}.${ext}`);
    await writeFile(filePath, Buffer.from(m[2], 'base64'), { mode: 0o600 }).catch(() => undefined);
    saved.push(`${img.name || `附图${i + 1}`} -> ${filePath}`);
  }
  return saved;
}

function buildStepPrompt(job, context, taskFile, { mcpAsync = false, imagePaths = [] } = {}) {
  if (job.kind === 'probe' || !context) return job.prompt || '请执行本机检查任务并给出结果摘要。';

  if (job.kind === 'task_understand') {
    const mats = Array.isArray(context.materials)
      ? context.materials.slice(0, 20).map((m) => `- ${m.id} [${m.kind}${m.folder ? `/${m.folder}` : ''}] ${m.title}: ${String(m.opening || '').slice(0, 120)}`).join('\n')
      : '';
    const ownSops = Array.isArray(context.own_sops)
      ? context.own_sops.map((p) => `- ${p.id}「${p.title}」(${p.status}): ${p.purpose || ''}`).join('\n')
      : '';
    const refSops = Array.isArray(context.reference_sops)
      ? context.reference_sops.map((p) => `- ${p.id}「${p.title}」: ${p.purpose || ''}`).join('\n')
      : '';
    return [
      `你正在通过官方 Sidecar 接管线索 AI 工作台的「对齐理解」阶段。`,
      `【任务】${job.taskTitle}（task_id: ${context.task_id || job.taskId}, revision: ${context.revision}）`,
      `【机主原始需求】${context.request || job.prompt || ''}`,
      context.answer ? `【补充背景】${context.answer}` : '',
      ownSops ? `【机主已有业务 SOP（优先选用）】\n${ownSops}` : '',
      refSops ? `【参考草稿 SOP】\n${refSops}` : '',
      mats ? `【工作台资料清单】\n${mats}` : '',
      `【完整上下文文件】${taskFile}`,
      mcpAsync
        ? `【交回方式（必须遵守）】任务已预先认领理解（task_id=${context.task_id || job.taskId}, revision=${context.revision}）。分析完毕后请直接调用 xiansuo-ai MCP 工具 submit_task_understanding 提交理解、目标、已知清单和 SOP 匹配/拟定；遇到阻断请调用 fail_task_work。绝不代机主确认开始或固化 SOP。`
        : '请先给出清晰的理解、已知信息、待补问题和推荐步骤。',
    ].filter(Boolean).join('\n\n');
  }

  if (job.kind === 'task_revise') {
    return [
      `你正在通过官方 Sidecar 接管工作台「单卡改稿」任务。`,
      `【任务】${job.taskTitle}（task_id: ${context.task_id || job.taskId}, revision: ${context.revision}, step_id: ${context.step_id || job.stepId}, item_id: ${context.item_id}）`,
      `【目标卡片标题】${context.item_title || ''}`,
      `【当前草稿正文】\n${String(context.current_body || '').slice(0, 6000)}`,
      job.prompt ? `【机主修改要求与引用资料】\n${job.prompt}` : '',
      imagePaths.length ? `【机主附带截图（可用 read_file 查看）】\n${imagePaths.join('\n')}` : '',
      `【完整上下文文件】${taskFile}`,
      mcpAsync
        ? `【交回方式（必须遵守）】改好后请直接调用 xiansuo-ai MCP 工具 update_draft_item（task_id=${context.task_id || job.taskId}, revision=${context.revision}, step_id=${context.step_id || job.stepId}, item_id=${context.item_id}）更新卡片正文；若认为值得沉淀为长期规则或含新业务口径，同时反问一次 WHY 并调用 sync_workbench_delta / propose_tuning_note，并在末尾附工作台同步回执。`
        : '请直接输出修改后的完整卡片正文。',
    ].filter(Boolean).join('\n\n');
  }

  if (job.kind === 'chat_turn') {
    const hist = Array.isArray(context.history) && context.history.length
      ? context.history.map((h) => `${h.role === 'user' ? '机主' : '助手'}：${h.content}`).join('\n')
      : '';
    const cited = Array.isArray(context.citedMaterials) && context.citedMaterials.length
      ? context.citedMaterials.map((m) => `【引用资料：${m.title}】\n${String(m.content || '').slice(0, 4000)}`).join('\n\n')
      : '';
    const sops = Array.isArray(context.playbooks) && context.playbooks.length
      ? context.playbooks.map((p) => `- ${p.id}「${p.title}」(${p.status}): ${p.purpose || ''}`).join('\n')
      : '';
    return [
      `你正在通过官方 Sidecar 接管线索 AI 工作台右侧对话（板块：${context.surface || job.stepTitle}，scope：${context.scope || job.chatScope}）。`,
      `【本轮待回写任务】job_id=${job.id}`,
      context.task ? `【当前任务】${context.task.title}（task_id=${context.task.id}, 状态=${context.task.status}, 目标=${context.task.goal || ''}）` : '',
      sops ? `【工作台现有 SOP】\n${sops}` : '',
      hist ? `【本会话最近对话】\n${hist}` : '',
      `【机主本次发言】\n${job.prompt}`,
      cited,
      imagePaths.length ? `【机主附带截图（可用 read_file 查看）】\n${imagePaths.join('\n')}` : '',
      `【完整上下文文件】${taskFile}`,
      mcpAsync
        ? `【回复交回方式（必须遵守）】如有需要可先调用只读 MCP 工具（list_tasks / get_task / search_knowledge / list_sops / list_skills / list_tuning_notes）核实上下文；若机主本轮提供了增量业务事实、改稿偏好或排期，务必随 post_workbench_reply 的 deltas 参数（或单独调用 sync_workbench_delta）同步入库，并在回复末尾附「工作台同步回执」；最后**必须调用 xiansuo-ai MCP 工具 post_workbench_reply**（传 job_id="${job.id}" 与 reply，以及可选 suggestions / task_proposal / sop_proposal / layout / task_plan / kb_categories / deltas）把回复和待确认提案推回工作台右侧对话框。所有提案仅作展示、绝不代点确认。`
        : '请用简洁大白话回答机主的问题或给出方案建议。',
    ].filter(Boolean).join('\n\n');
  }

  const s = context.step || {};
  const mats = Array.isArray(context.materials)
    ? context.materials.map((m, i) => `${i + 1}. [${m.kind}] ${m.title}\n${String(m.content || '').slice(0, 1500)}`).join('\n\n')
    : '';
  const prev = Array.isArray(context.previous_outputs)
    ? context.previous_outputs.map((p) => `- ${p.title}: ${String(p.content || '').slice(0, 1200)}`).join('\n')
    : '';
  const sups = context.supplements?.current?.length ? context.supplements.current.join('\n') : '';
  const lines = [
    `你正在执行线索 AI 工作台派发的跨设备任务步骤。`,
    `【任务】${job.taskTitle}（task_id: ${context.task_id || job.taskId}, revision: ${context.revision}, step_id: ${s.id || job.stepId}）`,
    `【目标】${context.goal || context.request || ''}`,
    `【当前步骤】${s.title || job.stepTitle}`,
    s.detail ? `【步骤要求】${s.detail}` : '',
    job.prompt ? `【机主本次补充指令】${job.prompt}` : '',
    sups ? `【本步已有补充】\n${sups}` : '',
    context.skill ? `【必须遵守的 Skill：${context.skill.title}】\n${String(context.skill.text || '').slice(0, 4000)}` : '',
    prev ? `【前面已完成步骤产出】\n${prev}` : '',
    mats ? `【参考资料】\n${mats}` : '',
    imagePaths.length ? `【附带截图（可用 read_file 查看）】\n${imagePaths.join('\n')}` : '',
    `【完整任务上下文文件】${taskFile}`,
  ];
  if (mcpAsync) {
    lines.push(
      `【完成交回方式（必须遵守）】当前已由工作台预先认领这一步（task_id=${context.task_id || job.taskId}, step_id=${s.id || job.stepId}）。完成后请调用 xiansuo-ai MCP 工具 submit_step_output 提交步骤成果（items 至少 1 条非空正文；materialIds 仅填参考资料 id），若本步沉淀了新业务规则/偏好请一并调用 sync_workbench_delta / propose_tuning_note 并附工作台同步回执；遇到无法解决的阻塞请调用 fail_task_work。绝不替机主点击确认、固化 SOP 或对外发布。`,
    );
  } else {
    lines.push(`请直接给出清晰、可交付的执行结果正文（不要空话；如果有实际写入或变更的文件路径，请写明）。`);
  }
  return lines.filter(Boolean).join('\n\n');
}

async function prepareWorktree(baseDir, job, homeDir, onLog) {
  const gitExe = await resolveExecutable('git');
  if (!gitExe) return { cwd: baseDir, note: '未检测到 git，回退直接目录执行' };
  const top = await runSubprocess({
    exe: gitExe,
    args: ['-C', baseDir, 'rev-parse', '--show-toplevel'],
    cwd: baseDir,
    timeoutMs: 10_000,
  }).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  const gitRoot = top.code === 0 ? top.stdout.trim() : '';
  if (!gitRoot) return { cwd: baseDir, note: '所选目录不是 Git 仓库，直接在该目录执行' };

  const safeAgent = job.agentId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'agent';
  const shortId = job.id.slice(0, 8);
  const branch = `xiansuo-agent/${safeAgent}/${shortId}`;
  const wtDir = path.join(homeDir, 'worktrees', `${safeAgent}-${shortId}`);
  await mkdir(path.dirname(wtDir), { recursive: true });
  onLog?.(`正在创建隔离 Worktree 分支 ${branch}…`);
  const add = await runSubprocess({
    exe: gitExe,
    args: ['-C', gitRoot, 'worktree', 'add', '-b', branch, wtDir, 'HEAD'],
    cwd: gitRoot,
    timeoutMs: 30_000,
  });
  if (add.code !== 0) {
    return { cwd: baseDir, note: `创建 Worktree 失败（${add.stderr.trim().slice(0, 120)}），回退原目录执行` };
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

const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildAgyAppArgs({ resumeConversationId, model, title, prompt }) {
  const cleanModel = String(model || '').trim();
  const modelArgs = cleanModel ? [`--model=${cleanModel}`] : [];
  const cleanResume = String(resumeConversationId || '').trim();
  if (cleanResume) {
    // agentapi send-message --as-user 不允许同时传 --title
    return ['send-message', '--as-user', ...modelArgs, cleanResume, prompt];
  }
  return ['new-conversation', ...modelArgs, `--title=${title}`, prompt];
}

export function extractAgyConversationId(stdout, excludeIds = []) {
  const text = String(stdout || '').trim();
  if (!text) return '';
  const excluded = new Set(
    excludeIds
      .map((x) => String(x || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const accept = (v) => {
    const s = String(v || '').trim();
    return UUID_EXACT_RE.test(s) && !excluded.has(s.toLowerCase()) ? s : '';
  };

  // 1. 优先解析 agentapi JSON 响应里的明确会话字段
  const jsonCandidates = [text];
  const braceStart = text.indexOf('{');
  const braceEnd = text.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    jsonCandidates.push(text.slice(braceStart, braceEnd + 1));
  }
  for (const raw of jsonCandidates) {
    try {
      const obj = JSON.parse(raw);
      const picks = [
        obj?.response?.conversationId,
        obj?.response?.conversation_id,
        obj?.response?.cascadeId,
        obj?.response?.cascade_id,
        obj?.response?.id,
        obj?.conversationId,
        obj?.conversation_id,
        obj?.cascadeId,
        obj?.cascade_id,
        obj?.id,
      ];
      for (const p of picks) {
        const ok = accept(p);
        if (ok) return ok;
      }
    } catch {
      // not JSON
    }
  }

  // 2. 次优匹配带 conversation / cascade 标签的 UUID
  const labeled = text.match(/(?:conversation|cascade)[_\s-]*id["']?\s*[:=]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (labeled?.[1]) {
    const ok = accept(labeled[1]);
    if (ok) return ok;
  }

  // 3. 兜底取最后一个未被排除的 UUID（跳过 prompt 回显里夹带的 task_id / job_id）
  const all = text.match(UUID_GLOBAL_RE) || [];
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const ok = accept(all[i]);
    if (ok) return ok;
  }
  return '';
}

async function runAgyAppSidecar({ exe, job, prompt, signal, onLog }) {
  const rawResume = String(job.resumeConversationId || '').trim();
  // 防御历史脏数据把 taskId 误写为 conversationId
  let resumeId = rawResume && rawResume !== job.taskId && rawResume !== job.id ? rawResume : '';
  let isResume = Boolean(resumeId);
  const model = String(job.model || '').trim();
  const title = `[线索AI] ${(job.stepTitle || job.taskTitle || '跨设备执行').slice(0, 60)}`;

  onLog(isResume ? `正在向原 Antigravity 会话 ${resumeId.slice(0, 8)} 续发指令…` : '正在 Antigravity App 拉起新可见会话…');
  let res = await runSubprocess({
    exe,
    args: buildAgyAppArgs({ resumeConversationId: resumeId, model, title, prompt }),
    cwd: os.homedir(),
    timeoutMs: 30_000,
    signal,
  });

  // 若续发旧会话失败（会话已删除/失效/不兼容），自动降级拉起一条新可见会话，不让改卡或对话任务直接死掉
  if (res.code !== 0 && isResume) {
    const errText = `${res.stderr || ''}\n${res.stdout || ''}`;
    onLog(`原会话 ${resumeId.slice(0, 8)} 无法续发（${errText.trim().slice(0, 120)}），改为拉起新可见会话…`);
    resumeId = '';
    isResume = false;
    res = await runSubprocess({
      exe,
      args: buildAgyAppArgs({ resumeConversationId: '', model, title, prompt }),
      cwd: os.homedir(),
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
    return {
      mcpAsync: true,
      conversationId,
      progress: conversationId
        ? `已在 Antigravity App ${isResume ? '续发' : '拉起'}可见会话（${conversationId.slice(0, 8)}），等待经 MCP 自动回传…`
        : '已在 Antigravity App 拉起可见会话，等待经 MCP 自动回传…',
    };
  }

  return {
    title: `Antigravity App 可见会话${isResume ? '续跑' : '已拉起'}`,
    summary: conversationId ? `已在 Antigravity App 拉起可见会话 ${conversationId}` : 'agentapi 已返回成功',
    items: [{ title: 'Antigravity App 可见会话', body: `会话 ID：${conversationId || '(未匹配 UUID)'}\n\n${res.stdout.trim()}` }],
    artifacts: [],
    conversationId,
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
  const imagePaths = await stageContextImages(context, jobsDir, job.id);

  if (runner.type === 'agy_app') {
    const mcpAsync =
      job.kind === 'task_understand' ||
      job.kind === 'task_step' ||
      job.kind === 'task_revise' ||
      job.kind === 'chat_turn';
    const prompt = buildStepPrompt(job, context, taskFile, { mcpAsync, imagePaths });
    return runAgyAppSidecar({ exe: runner.exe, job, prompt, signal, onLog });
  }

  let cwd = job.cwd || runner.cwd || defaultCwd || os.homedir();
  let worktreeNote = '';
  const extraArtifacts = [];
  if (job.cwdMode === 'worktree' && (await isDirectory(cwd))) {
    const wt = await prepareWorktree(cwd, job, homeDir, onLog);
    cwd = wt.cwd;
    worktreeNote = wt.note;
    if (wt.branch) {
      extraArtifacts.push({ kind: 'file', name: `worktree:${wt.branch}`, localPath: wt.cwd });
    }
  }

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
      args: runner.buildArgs(prompt, job),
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

  const body = worktreeNote ? `[${worktreeNote}]\n\n${outputText || '已完成执行（无标准输出）'}` : outputText || '已完成执行（无标准输出）';
  const trimmed = body.slice(0, MAX_OUTPUT_CHARS);
  return {
    title: `${job.stepTitle || adapter.label}（${os.hostname()}）`,
    summary: trimmed.split(/\r?\n/).find((l) => l.trim())?.slice(0, 200) || `${adapter.label} 已完成`,
    items: [{ title: `${adapter.label} 执行结果`, body: trimmed }],
    artifacts: extraArtifacts,
  };
}

async function apiJson(baseUrl, token, routePath, method = 'GET', body) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${routePath}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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

async function collectTelemetry(localCfg, defaultCwd) {
  const candidates = [defaultCwd, ...(Array.isArray(localCfg.dirs) ? localCfg.dirs.map(String) : [])].filter(Boolean);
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

async function runDoctor(configPath) {
  const cfg = await readJsonSafe(configPath);
  const { publicAgents } = await detectAdapters(cfg);
  const telemetry = await collectTelemetry(cfg, process.cwd());
  console.log(JSON.stringify({ hostname: os.hostname(), platform: `${process.platform}-${os.arch()}`, configPath, ...telemetry, agents: publicAgents }, null, 2));
}

function sanitizePeerName(raw) {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 40);
}

async function runRegister({ baseUrl, installToken, homeDir, peer }) {
  if (!baseUrl || !installToken) {
    console.error('用法：node scripts/xiansuo-bridge.mjs register --url <工作台地址> --install-token <xbi_...> [--home <目录>] [--peer <别名>]');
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
  console.log(`[bridge] 已完成设备「${res.json.deviceName}」注册，凭据已以 0600 权限存入 ${credPath}（尾号 ${String(res.json.token).slice(-4)}）`);
}

async function runSetupSidecar({ sidecarId, projectId, enable, homeDir }) {
  const scriptPath = path.resolve(fileURLToPath(import.meta.url));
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
    console.log(`[bridge] 提示：加 --enable 可自动写入 ~/.gemini/config/config.json 并启用该 Sidecar。`);
  }
}

async function loadConnections({ baseUrl, token, homeDir }) {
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

async function readSidecarPreloadJs() {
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

async function probeUrlOnline(baseUrl) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/public/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function resolveWorkbenchTargets({ baseUrl, token, homeDir }) {
  const conns = await loadConnections({ baseUrl, token, homeDir });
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

function renderSidecarWorkbenchHtml() {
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

async function startSidecarWebUi({ baseUrl, token, homeDir }) {
  const webPort = Number(process.env['ANTIGRAVITY_SIDECAR_WEB_PORT'] || 0);
  if (!Number.isInteger(webPort) || webPort <= 0 || webPort > 65535) return null;
  const preloadJs = await readSidecarPreloadJs();
  const shellHtml = renderSidecarWorkbenchHtml();

  const srv = createServer((req, res) => {
    const u = new URL(req.url || '/', `http://127.0.0.1:${webPort}`);
    if (req.method === 'GET' && u.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(preloadJs);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/__sidecar_api/targets') {
      void resolveWorkbenchTargets({ baseUrl, token, homeDir })
        .then((targets) => {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ targets }));
        })
        .catch(() => {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ targets: [] }));
        });
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(shellHtml);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(webPort, '127.0.0.1', () => {
      console.log(`[sidecar] listening on 127.0.0.1:${webPort}`);
      resolve();
    });
  }).catch((err) => {
    console.error('[sidecar] Web UI 启动失败：', err instanceof Error ? err.message : String(err));
  });
  return srv;
}

async function runDaemon({ baseUrl, token, defaultCwd, homeDir, configPath }) {
  await startSidecarWebUi({ baseUrl, token, homeDir });
  const initialConns = await loadConnections({ baseUrl, token, homeDir });
  if (!initialConns.length) {
    console.error('缺少连接凭据。请先运行 register --url <地址> --install-token <xbi_...>，或传 --url 与 --token。');
    process.exit(1);
  }
  await mkdir(homeDir, { recursive: true, mode: 0o700 });
  const platform = `${process.platform}-${os.arch()}`;
  const hostname = os.hostname();

  let shared = { at: 0, map: new Map(), publicAgents: [], telemetry: {} };
  let inflightRefresh = null;
  const refreshShared = async (force = false) => {
    if (!force && shared.at && Date.now() - shared.at < 5_000) return shared;
    if (inflightRefresh) return inflightRefresh;
    inflightRefresh = (async () => {
      const freshCfg = await readJsonSafe(configPath);
      const detected = await detectAdapters(freshCfg);
      const telemetry = await collectTelemetry(freshCfg, defaultCwd);
      shared = { at: Date.now(), map: detected.map, publicAgents: detected.publicAgents, telemetry };
      return shared;
    })().finally(() => {
      inflightRefresh = null;
    });
    return inflightRefresh;
  };

  const firstState = await refreshShared(true);
  console.log(
    `[bridge] 已启动${inAntigravitySidecar() ? '（官方 Sidecar 模式）' : ''}：${hostname} (${platform}) -> ${initialConns.map((c) => `${c.label}:${c.baseUrl}`).join(', ')}`,
  );
  console.log(`[bridge] 可用适配器：${firstState.publicAgents.filter((a) => a.available).map((a) => a.id).join(', ') || '无'}`);

  const activeTargets = new Map();
  const revokedSigs = new Set();

  const startTarget = (conn) => {
    if (activeTargets.has(conn.sig) || revokedSigs.has(conn.sig)) return;
    let stopped = false;
    const activeControllers = new Map();
    const tag = `[bridge:${conn.label}]`;

    const stopTarget = (reason, markRevoked = false) => {
      if (stopped) return;
      stopped = true;
      clearInterval(hbTimer);
      for (const c of activeControllers.values()) c.abort();
      activeTargets.delete(conn.sig);
      if (markRevoked) revokedSigs.add(conn.sig);
      console.error(`${tag} ${reason}`);
      if (activeTargets.size === 0 && markRevoked) {
        process.exit(2);
      }
    };

    const sendHeartbeat = async () => {
      if (stopped) return;
      try {
        const snap = await refreshShared(false);
        const r = await apiJson(conn.baseUrl, conn.token, '/api/bridge/heartbeat', 'POST', {
          platform,
          hostname,
          agents: snap.publicAgents,
          ...snap.telemetry,
        });
        if (r.status === 401) {
          stopTarget('凭据已被工作台断开或登录失效，停止该连接。', true);
          return;
        }
        if (r.ok && Array.isArray(r.json?.cancelJobIds)) {
          for (const jid of r.json.cancelJobIds) activeControllers.get(jid)?.abort();
        }
      } catch (e) {
        console.error(`${tag} 心跳失败：`, e instanceof Error ? e.message : String(e));
      }
    };

    const hbTimer = setInterval(() => {
      void sendHeartbeat();
    }, HEARTBEAT_MS);
    hbTimer.unref?.();

    const loopPromise = (async () => {
      await sendHeartbeat();
      while (!stopped) {
        try {
          const pollRes = await apiJson(conn.baseUrl, conn.token, `/api/bridge/poll?wait=${POLL_WAIT_SEC}`, 'GET');
          if (pollRes.status === 401) {
            stopTarget('凭据已被撤销或失效，停止该连接。', true);
            return;
          }
          if (!pollRes.ok) {
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }
          const { job, context } = pollRes.json || {};
          if (!job) continue;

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

          try {
            const snap = await refreshShared(false);
            const adapter = snap.map.get(job.agentId);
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
            if (payload?.mcpAsync) {
              await apiJson(conn.baseUrl, conn.token, '/api/bridge/progress', 'POST', {
                jobId: job.id,
                deliveryMode: 'mcp_async',
                ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
                progress: payload.progress,
                logLine: payload.progress,
              });
              console.log(`${tag} 任务 ${job.id} 已在 Antigravity App 拉起可见会话 (${payload.conversationId || 'pending'})，等待 MCP 自动交回`);
            } else {
              const doneRes = await apiJson(conn.baseUrl, conn.token, '/api/bridge/complete', 'POST', {
                jobId: job.id,
                ...payload,
              });
              if (!doneRes.ok) throw new Error(doneRes.json?.error || `回传失败 HTTP ${doneRes.status}`);
              console.log(`${tag} 任务 ${job.id} 已完成并回传`);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`${tag} 任务 ${job.id} 失败：`, msg);
            await apiJson(conn.baseUrl, conn.token, '/api/bridge/fail', 'POST', { jobId: job.id, message: msg }).catch(() => undefined);
          } finally {
            clearInterval(progTimer);
            activeControllers.delete(job.id);
          }
        } catch (e) {
          console.error(`${tag} 轮询异常：`, e instanceof Error ? e.message : String(e));
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    })();

    activeTargets.set(conn.sig, { stop: () => stopTarget('配置已移除，停止该连接。', false), loopPromise });
  };

  for (const conn of initialConns) startTarget(conn);

  // 定期扫描 peers/ 目录，新增本机或云端节点时免重启 Antigravity 即可热接入。
  const scanTimer = setInterval(() => {
    void loadConnections({ baseUrl, token, homeDir })
      .then((latest) => {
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

  await new Promise(() => {});
}

const isDirectEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  const { cmd, flags } = parseCliArgs(process.argv.slice(2));
  const homeDir = flags['home'] || process.env['XIANSUO_BRIDGE_HOME'] || DEFAULT_HOME;
  const configPath = flags['config'] || path.join(homeDir, 'config.json');

  if (cmd === 'doctor') {
    await runDoctor(configPath);
  } else if (cmd === 'register') {
    await runRegister({
      baseUrl: flags['url'] || process.env['XIANSUO_BRIDGE_URL'] || '',
      installToken: flags['install-token'] || process.env['XIANSUO_INSTALL_TOKEN'] || '',
      homeDir,
      peer: flags['peer'] || '',
    });
  } else if (cmd === 'setup-sidecar') {
    await runSetupSidecar({
      sidecarId: flags['name'] || 'xiansuo-bridge',
      projectId: flags['project-id'] || '',
      enable: flags['enable'] === 'true',
      homeDir,
    });
  } else {
    await runDaemon({
      baseUrl: flags['url'] || process.env['XIANSUO_BRIDGE_URL'] || '',
      token: flags['token'] || process.env['XIANSUO_BRIDGE_TOKEN'] || '',
      defaultCwd: flags['cwd'] || process.cwd(),
      homeDir,
      configPath,
    });
  }
}
