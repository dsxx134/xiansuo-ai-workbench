#!/usr/bin/env node
// 线索 AI 工作台 · 跨设备 CLI 桥 v2（零第三方依赖，macOS / Windows / Linux 通用）
// - 设备端主动出站 HTTPS 长轮询工作台域名，绝不在本地开放公网端口。
// - 支持一次性短效安装令牌（register --install-token）换取 0600 本机凭据、Antigravity 官方 Sidecar + agentapi 可见会话（agy-app）、
//   Git Worktree 并行隔离、以及基于允许列表的本地 Agent / ffmpeg 录屏执行。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_HOME,
  parseCliArgs,
  runDaemon,
  runDoctor,
  runFailJob,
  runRegister,
  runSubmitJob,
} from './bridge/daemon.mjs';
import { runSetupSidecar } from './bridge/sidecar-ui.mjs';

export {
  assertNeonModelAllowed,
  buildAgyAppArgs,
  buildStepPrompt,
  DEFAULT_NEON_MODEL,
  extractAgyConversationId,
  filterSafeAgyModels,
  FORBIDDEN_MODEL_RE,
  isForbiddenModel,
  isSameWorkbenchOrigin,
  parseStructuredResult,
  resolveBridgeDeliveryTarget,
  resolveL3Context,
  SYSTEM_SAFETY_INSTRUCTIONS,
} from './bridge/prompts.mjs';

export {
  detectConfiguredMcpBaseUrl,
  detectConversationIdleState,
  latestTraceProgressText,
  parseTranscriptLines,
  redactSensitiveText,
  resolveTranscriptPath,
} from './bridge/transcript-watcher.mjs';

export {
  buildSpawnSpec,
  classifyAdapterError,
  DEFAULT_TIMEOUT_MS,
  detectAdapters,
  executeAdapterJob,
  extraSearchDirs,
  isExecutableFile,
  MAX_OUTPUT_CHARS,
  MAX_PREVIEW_BYTES,
  parseStdoutOrJsonl,
  prepareWorktree,
  probeAgyModels,
  resolveExecutable,
  runAgyAppSidecar,
  runDeepSeekHttp,
  runScreenRecorder,
  runSubprocess,
} from './bridge/adapters.mjs';

export {
  collectTelemetry,
  formatDaemonStartupLines,
  formatDoctorReport,
  inAntigravitySidecar,
  isDirectory,
  probeUrlOnline,
  readJsonSafe,
  readSidecarPreloadJs,
  renderSidecarWorkbenchHtml,
  resolveWorkbenchTargets,
  runSetupSidecar,
  stageContextImages,
  startSidecarWebUi,
  writeJobContextFile,
  writeSchemaFile,
} from './bridge/sidecar-ui.mjs';

export {
  apiJson,
  DEFAULT_HOME,
  HEARTBEAT_MS,
  loadConnections,
  parseCliArgs,
  POLL_WAIT_SEC,
  postBridgeWithRetry,
  PROGRESS_MS,
  runDaemon,
  runDoctor,
  runFailJob,
  runRegister,
  runSubmitJob,
  sanitizePeerName,
} from './bridge/daemon.mjs';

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
  } else if (cmd === 'submit') {
    await runSubmitJob({
      homeDir,
      jobId: flags['job'] || flags['job-id'] || '',
      filePath: flags['file'] || '',
      targetUrl: flags['url'] || '',
    });
  } else if (cmd === 'fail') {
    await runFailJob({
      homeDir,
      jobId: flags['job'] || flags['job-id'] || '',
      message: flags['message'] || flags['error'] || '',
      targetUrl: flags['url'] || '',
    });
  } else if (cmd === 'setup-sidecar') {
    await runSetupSidecar({
      sidecarId: flags['name'] || 'xiansuo-bridge',
      projectId: flags['project-id'] || '',
      enable: flags['enable'] === 'true',
      homeDir,
      entryScriptPath: fileURLToPath(import.meta.url),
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
